import fs from 'fs';
import path from 'path';
import { logger } from '../logger.js';
import { DATA_DIR } from '../config.js';
import type { RegisteredGroup } from '../types.js';
import {
  deleteMessagesForChatJid,
  deleteSession,
  finalizeTaskRunNotificationIfPending,
  getHomeGroup,
  getTaskRunById,
} from '../db.js';
import { resolveBroadcastFolder } from '../task-routing.js';
import {
  canDeleteAcknowledgedIpcSource,
  extractDurableTaskRunIdFromNamespace,
  tryCleanupCompletedIsolatedTaskRunIpc,
} from '../isolated-task-ipc.js';
import { cleanupContainerTaskRuntimeEnvDirs } from '../container-runner.js';
import { type IpcDeliveryDeps } from './delivery-deps.js';
import { processIpcSendMessage } from './message-delivery.js';
import { processIpcSendImage } from './image-delivery.js';
import { isRealIpcDir } from './safe-ipc-fs.js';

// IPC 目录监听：目录扫描、身份解析、命名空间善后，事件驱动加 5s 兜底轮询。
// index.ts 的依赖经 deps 注入，避免成环。registeredGroups 会被整体替换，
// 必须经 getter 现读。

// ── IPC Watcher Manager (event-driven fs.watch + fallback polling) ──

class IpcWatcherManager {
  private watchers = new Map<
    string,
    { watchers: Map<string, fs.FSWatcher>; refCount: number }
  >();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private processingFolders = new Set<string>();
  private pendingReprocess = new Set<string>();
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private processGroupFn: ((folder: string) => Promise<void>) | null = null;
  private processFullFn: (() => Promise<void>) | null = null;

  private isShuttingDown: () => boolean;

  constructor(isShuttingDown: () => boolean) {
    this.isShuttingDown = isShuttingDown;
  }

  /** Bind the per-group and full-scan processing functions (set once from startIpcWatcher). */
  bind(
    processGroup: (folder: string) => Promise<void>,
    processFull: () => Promise<void>,
  ): void {
    this.processGroupFn = processGroup;
    this.processFullFn = processFull;
  }

  /** Start watching a group's IPC directories. Called when a container/process starts. */
  watchGroup(folder: string): void {
    const existing = this.watchers.get(folder);
    if (existing) {
      existing.refCount++;
      return;
    }

    const groupIpcRoot = path.join(DATA_DIR, 'ipc', folder);
    const agentsDir = path.join(groupIpcRoot, 'agents');
    const watchers = new Map<string, fs.FSWatcher>();
    this.watchers.set(folder, { watchers, refCount: 1 });
    this.watchDir(watchers, path.join(groupIpcRoot, 'messages'), () =>
      this.debouncedProcess(folder),
    );
    this.watchDir(watchers, path.join(groupIpcRoot, 'tasks'), () =>
      this.debouncedProcess(folder),
    );
    this.watchDir(watchers, agentsDir, () => {
      this.watchSessions(folder, watchers);
      this.debouncedProcess(folder);
    });
    this.watchSessions(folder, watchers);
  }

  private watchDir(
    watchers: Map<string, fs.FSWatcher>,
    dir: string,
    onEvent: () => void,
  ): void {
    if (watchers.has(dir)) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // Listen to all event types — 'rename' covers atomic writes on Linux,
      // but Docker bind mounts (macOS virtiofs) may emit 'change' instead.
      const w = fs.watch(dir, onEvent);
      w.on('error', () => {
        // Watcher error — fallback polling will handle it
      });
      watchers.set(dir, w);
    } catch {
      // Watch failed — fallback polling will handle it
    }
  }

  /**
   * 会话各有自己的请求目录（agents/<id>/…），随会话目录的增删建立和释放监听。
   * 不用递归监听：Linux 上它会遍历 Agent 可写的整棵目录树。
   */
  private watchSessions(
    folder: string,
    watchers: Map<string, fs.FSWatcher>,
  ): void {
    const agentsDir = path.join(DATA_DIR, 'ipc', folder, 'agents');
    const wanted = new Set<string>();
    try {
      if (isRealIpcDir(agentsDir)) {
        for (const entry of fs.readdirSync(agentsDir, {
          withFileTypes: true,
        })) {
          if (!entry.isDirectory()) continue;
          for (const sub of ['messages', 'tasks']) {
            const dir = path.join(agentsDir, entry.name, sub);
            // 容器能写这里：链接不监听。
            if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
              continue;
            wanted.add(dir);
          }
        }
      }
    } catch {
      // 目录正在被删除：兜底扫描仍会处理。
    }
    for (const dir of wanted) {
      this.watchDir(watchers, dir, () => this.debouncedProcess(folder));
    }
    for (const [dir, w] of watchers) {
      if (dir.startsWith(agentsDir + path.sep) && !wanted.has(dir)) {
        w.close();
        watchers.delete(dir);
      }
    }
  }

  /** Stop watching a group's IPC directories. Called when a container/process stops. */
  unwatchGroup(folder: string): void {
    const entry = this.watchers.get(folder);
    if (!entry) return;
    entry.refCount--;
    if (entry.refCount > 0) return;

    for (const w of entry.watchers.values()) {
      try {
        w.close();
      } catch {}
    }
    this.watchers.delete(folder);
    const timer = this.debounceTimers.get(folder);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(folder);
    }
  }

  private debouncedProcess(folder: string): void {
    const existing = this.debounceTimers.get(folder);
    if (existing) clearTimeout(existing);
    this.debounceTimers.set(
      folder,
      setTimeout(() => {
        this.debounceTimers.delete(folder);
        // Skip if a previous processGroupIpc call for this folder is still running;
        // the pending flag ensures we re-process after the current run finishes.
        if (this.processingFolders.has(folder)) {
          this.pendingReprocess.add(folder);
          return;
        }
        this.processingFolders.add(folder);
        this.processGroupFn?.(folder)
          .catch((err) => {
            logger.error({ err, folder }, 'Error processing IPC for group');
          })
          .finally(() => {
            this.processingFolders.delete(folder);
            // Files may have arrived during processing — run once more
            if (
              this.pendingReprocess.delete(folder) &&
              this.watchers.has(folder)
            ) {
              this.debouncedProcess(folder);
            }
          });
      }, 100),
    );
  }

  /** Trigger processing for a folder through the concurrency guard. */
  triggerProcess(folder: string): void {
    this.debouncedProcess(folder);
  }

  /** Start fallback polling (every 5s) as safety net for inotify failures. */
  startFallback(): void {
    this.fallbackTimer = setInterval(() => {
      if (this.isShuttingDown()) return;
      this.processFullFn?.().catch((err) => {
        logger.error({ err }, 'Error in IPC fallback scan');
      });
    }, 5000);
    this.fallbackTimer.unref(); // Don't prevent process from naturally exiting
  }

  /** Close all watchers and timers. */
  closeAll(): void {
    for (const [, entry] of this.watchers) {
      for (const w of entry.watchers.values()) {
        try {
          w.close();
        } catch {}
      }
    }
    this.watchers.clear();
    for (const [, timer] of this.debounceTimers) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }
}

let ipcWatcherManager: IpcWatcherManager | null = null;

// 启动去重。
let ipcWatcherRunning = false;

/** 监听一个群聊的 IPC 目录。 */
export function watchIpcGroup(folder: string): void {
  ipcWatcherManager?.watchGroup(folder);
}

/** 停止监听一个群聊的 IPC 目录。 */
export function unwatchIpcGroup(folder: string): void {
  ipcWatcherManager?.unwatchGroup(folder);
}

/** 关停时关闭全部监听。 */
export function closeIpcWatchers(): void {
  ipcWatcherManager?.closeAll();
}

export interface IpcWatcherDeps extends IpcDeliveryDeps {
  isShuttingDown: () => boolean;
  getRegisteredGroups: () => Record<string, RegisteredGroup>;
  cleanupStaleIpcMessageResults: (resultsDir: string) => Promise<void>;
  processTaskIpc: (
    data: any,
    sourceGroup: string,
    isHome: boolean,
    sourceGroupEntry: RegisteredGroup | undefined,
    tasksDir: string,
    ipcAgentId: string | null,
    ipcTaskId: string | null,
  ) => Promise<void>;
  writeTaskResult: (
    tasksDir: string,
    type: string,
    requestId: string | undefined,
    payload: Record<string, unknown>,
  ) => void;
}

export function runIpcWatcher(deps: IpcWatcherDeps): void {
  const {
    isShuttingDown,
    getRegisteredGroups,
    cleanupStaleIpcMessageResults,
    processTaskIpc,
    writeTaskResult,
    writeIpcMessageResult,
  } = deps;
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  const fsp = fs.promises;

  const cleanupTaskRun = (sourceGroup: string, namespace: string): void => {
    const runId = extractDurableTaskRunIdFromNamespace(namespace);
    const run = runId ? getTaskRunById(runId) : undefined;
    // The scheduler runs in the task folder, or the bound chat's folder when
    // the task folder has no chat to run under.
    const snapshot = run?.definition_snapshot;
    if (
      snapshot &&
      snapshot.group_folder !== sourceGroup &&
      getRegisteredGroups()[snapshot.chat_jid]?.folder !== sourceGroup
    ) {
      throw new Error('Task run belongs to another workspace');
    }
    const active =
      !!run && ['queued', 'running', 'retry_wait'].includes(run.status);
    if (
      run?.status === 'running' &&
      namespace.toLowerCase().endsWith(`-attempt-${run.attempt}`)
    ) {
      throw new Error('Task run attempt is still running');
    }
    if (runId && !active) finalizeTaskRunNotificationIfPending(runId);
    const sessionAgentId = `task-${namespace}`;
    deleteSession(sourceGroup, sessionAgentId);
    for (const [jid, group] of Object.entries(getRegisteredGroups())) {
      if (group.folder === sourceGroup) {
        deleteMessagesForChatJid(`${jid}#task:${namespace}`);
      }
    }
    fs.rmSync(
      path.join(DATA_DIR, 'sessions', sourceGroup, 'agents', sessionAgentId),
      { recursive: true, force: true },
    );
    cleanupContainerTaskRuntimeEnvDirs(sourceGroup, namespace);
  };

  const processGroupIpc = async (sourceGroup: string) => {
    if (isShuttingDown()) return;
    // Determine if this IPC directory belongs to a Home workspace
    const sourceFolderEntries = Object.values(getRegisteredGroups()).filter(
      (group) => group.folder === sourceGroup,
    );
    // A home runtime can serve sibling channel JIDs that share its folder.
    // Prefer the home record so folder-level IPC gets the identity of the
    // process that actually owns it, independent of object insertion order.
    const sourceGroupEntry =
      sourceFolderEntries.find((group) => group.is_home) ??
      sourceFolderEntries[0];
    const isHome = !!sourceGroupEntry?.is_home;

    // Collect all IPC roots: main group dir + agents/*/ + tasks-run/*/
    // Tag agent roots with their agentId so we can route messages to virtual JIDs.
    const groupIpcRoot = path.join(ipcBaseDir, sourceGroup);
    if (!isRealIpcDir(groupIpcRoot)) return;
    const ipcRoots: Array<{
      path: string;
      agentId: string | null;
      taskId: string | null;
    }> = [{ path: groupIpcRoot, agentId: null, taskId: null }];
    try {
      const agentsDir = path.join(groupIpcRoot, 'agents');
      const agentEntries = isRealIpcDir(agentsDir)
        ? await fsp.readdir(agentsDir, { withFileTypes: true })
        : [];
      for (const entry of agentEntries) {
        if (entry.isDirectory()) {
          ipcRoots.push({
            path: path.join(agentsDir, entry.name),
            agentId: entry.name,
            taskId: null,
          });
        }
      }
    } catch {
      /* agents dir may not exist */
    }
    try {
      const tasksRunDir = path.join(groupIpcRoot, 'tasks-run');
      const taskRunEntries = isRealIpcDir(tasksRunDir)
        ? await fsp.readdir(tasksRunDir, { withFileTypes: true })
        : [];
      for (const entry of taskRunEntries) {
        if (entry.isDirectory()) {
          ipcRoots.push({
            path: path.join(tasksRunDir, entry.name),
            agentId: null,
            taskId: entry.name,
          });
        }
      }
    } catch {
      /* tasks-run dir may not exist */
    }

    // Broadcast folder: the workspace folder whose IPC message we are
    // processing. Fix F: use sourceGroup (the emitting workspace's folder),
    // NOT the owner's home folder — non-home workspaces bind to their own
    // IM groups and must route replies to those bindings.
    //
    // Go through resolveBroadcastFolder so the choice between sourceGroup
    // and ownerHome is locked by a unit test. Reverting this line to
    // `ownerHome?.folder || sourceGroup` (the pre-fix F behavior) must
    // break the helper's test, not silently pass CI.
    const ownerHomeFolderCandidate = getHomeGroup()?.folder ?? null;
    const broadcastFolder = resolveBroadcastFolder(
      sourceGroup,
      ownerHomeFolderCandidate,
    );

    for (const {
      path: ipcRoot,
      agentId: ipcAgentId,
      taskId: ipcTaskId,
    } of ipcRoots) {
      const durableTaskRunId = extractDurableTaskRunIdFromNamespace(ipcTaskId);
      const messagesDir = path.join(ipcRoot, 'messages');
      const messageResultsDir = path.join(ipcRoot, 'message-results');
      const tasksDir = path.join(ipcRoot, 'tasks');

      await cleanupStaleIpcMessageResults(messageResultsDir);

      // Process messages from this group's IPC directory
      try {
        const messageEntries = isRealIpcDir(messagesDir)
          ? await fsp.readdir(messagesDir, { withFileTypes: true })
          : [];
        const messageFiles = messageEntries
          .filter((entry) => {
            if (!entry.name.endsWith('.json')) return false;
            if (entry.isFile()) return true;
            logger.warn(
              { sourceGroup, file: entry.name },
              'Skipped non-regular IPC message file',
            );
            return false;
          })
          .map((entry) => entry.name);
        for (const file of messageFiles) {
          const filePath = path.join(messagesDir, file);
          let messageRequestId: string | undefined;
          let messageResultWritten = false;
          try {
            const raw = await fsp.readFile(filePath, 'utf-8');
            const data = JSON.parse(raw);
            messageRequestId =
              typeof data.requestId === 'string' ? data.requestId : undefined;
            if (
              data.type === 'message' &&
              (typeof data.chatJid !== 'string' ||
                !data.chatJid ||
                typeof data.text !== 'string' ||
                !data.text)
            ) {
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                { success: false, error: 'Invalid message request.' },
              );
              await fsp.unlink(filePath);
              continue;
            }
            if (
              data.type === 'image' &&
              (typeof data.chatJid !== 'string' ||
                !data.chatJid ||
                typeof data.imageBase64 !== 'string' ||
                !data.imageBase64)
            ) {
              messageResultWritten = writeIpcMessageResult(
                messageResultsDir,
                messageRequestId,
                { success: false, error: 'Invalid image request.' },
              );
              if (
                !canDeleteAcknowledgedIpcSource(
                  messageRequestId,
                  messageResultWritten,
                )
              ) {
                throw new Error('Failed to acknowledge invalid image request');
              }
              await fsp.unlink(filePath);
              continue;
            }
            const sendInput = {
              data,
              file,
              filePath,
              messageRequestId,
              messageResultsDir,
              sourceGroup,
              sourceGroupEntry,
              ipcAgentId,
              ipcTaskId,
              durableTaskRunId,
              isHome,
              broadcastFolder,
              ...deps,
            };
            if (data.type === 'message' && data.chatJid && data.text) {
              const sendOutcome = await processIpcSendMessage(sendInput);
              if (sendOutcome.skippedFile) continue;
              messageResultWritten = sendOutcome.messageResultWritten;
            } else if (
              data.type === 'image' &&
              data.chatJid &&
              data.imageBase64
            ) {
              const imageOutcome = await processIpcSendImage(sendInput);
              if (imageOutcome.skippedFile) continue;
              messageResultWritten = imageOutcome.messageResultWritten;
            }
            if (
              !canDeleteAcknowledgedIpcSource(
                messageRequestId,
                messageResultWritten,
              )
            ) {
              throw new Error('Failed to acknowledge IPC delivery result');
            }
            await fsp.unlink(filePath);
          } catch (err) {
            if (!messageResultWritten) {
              writeIpcMessageResult(messageResultsDir, messageRequestId, {
                success: false,
                error: 'Internal error while delivering message.',
              });
            }
            logger.error(
              { file, sourceGroup, err },
              'Error processing IPC message',
            );
            const errorDir = path.join(ipcBaseDir, 'errors');
            await fsp.mkdir(errorDir, { recursive: true });
            try {
              await fsp.rename(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            } catch (renameErr) {
              logger.error(
                { file, sourceGroup, renameErr },
                'Failed to move IPC message to error directory; retaining source for retry',
              );
            }
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          logger.error(
            { err, sourceGroup },
            'Error reading IPC messages directory',
          );
        }
      }

      // Process tasks from this group's IPC directory
      try {
        const allEntries = isRealIpcDir(tasksDir)
          ? await fsp.readdir(tasksDir, { withFileTypes: true })
          : [];

        // 清理孤儿结果文件（容器崩溃或超时后残留，超过 10 分钟自动删除）。
        // 名单必须覆盖 writeTaskResult 的全部写入 type（文件名 = `${type}_result_`
        // _${requestId}.json），漏一项就会让该类回执落进 !isResultFile 分支被当作
        // 任务请求处理、引发伪任务告警——由
        // tests/result-file-prefixes-consistency.test.ts 源码一致性测试锁定。
        const RESULT_FILE_PREFIXES = [
          'install_skill_result_',
          'uninstall_skill_result_',
          'list_tasks_result_',
          'schedule_task_result_',
          'cancel_task_result_',
          'pause_task_result_',
          'resume_task_result_',
          'update_task_result_',
          'run_task_now_result_',
          'stop_task_run_result_',
          'restore_task_result_',
          'list_task_runs_result_',
          'send_file_result_',
          'agent_profile_list_result_',
          'agent_profile_get_result_',
          'agent_profile_draft_get_result_',
          'agent_capability_catalog_result_',
          'agent_profile_prepare_result_',
          'agent_profile_publish_result_',
          'agent_profile_discard_result_',
          'workspace_memory_result_',
          'ckqclaw_owner_profile_result_',
          'feishu_capability_result_',
        ];
        const isResultFile = (name: string) =>
          RESULT_FILE_PREFIXES.some((p) => name.startsWith(p));

        for (const entry of allEntries) {
          if (
            entry.isFile() &&
            entry.name.endsWith('.json') &&
            isResultFile(entry.name)
          ) {
            try {
              const filePath = path.join(tasksDir, entry.name);
              const stat = await fsp.stat(filePath);
              if (Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
                await fsp.unlink(filePath);
                logger.debug(
                  { sourceGroup, file: entry.name },
                  'Cleaned up stale result file',
                );
              }
            } catch {
              /* ignore */
            }
          }
        }

        const taskFiles = allEntries
          .filter(
            (entry) =>
              entry.isFile() &&
              entry.name.endsWith('.json') &&
              !isResultFile(entry.name),
          )
          .map((entry) => entry.name);
        for (const file of taskFiles) {
          const filePath = path.join(tasksDir, file);
          let parsedData: { type?: string; requestId?: string } | undefined;
          try {
            const raw = await fsp.readFile(filePath, 'utf-8');
            const data = JSON.parse(raw);
            parsedData = data;
            // Pass source group identity to processTaskIpc for authorization.
            // tasksDir 是请求文件被读出的那个 ipcRoot/tasks，回执必须写回同一目录。
            await processTaskIpc(
              data,
              sourceGroup,
              isHome,
              sourceGroupEntry,
              tasksDir,
              ipcAgentId,
              ipcTaskId,
            );
            await fsp.unlink(filePath);
          } catch (err) {
            logger.error(
              { file, sourceGroup, err },
              'Error processing IPC task',
            );
            // 兜底：带 requestId 的任务请求若在处理中抛异常（如 DB 锁/损坏），也写一条
            // 失败回执，避免容器侧 pollIpcResult 空等满 30s 超时。
            if (
              parsedData?.requestId &&
              typeof parsedData.type === 'string' &&
              parsedData.type.endsWith('_task')
            ) {
              writeTaskResult(tasksDir, parsedData.type, parsedData.requestId, {
                success: false,
                error: 'Internal error while processing task request.',
              });
            }
            const errorDir = path.join(ipcBaseDir, 'errors');
            await fsp.mkdir(errorDir, { recursive: true });
            try {
              await fsp.rename(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            } catch (renameErr) {
              logger.error(
                { file, sourceGroup, renameErr },
                'Failed to move IPC task to error directory, deleting',
              );
              try {
                await fsp.unlink(filePath);
              } catch {
                /* ignore */
              }
            }
          }
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          logger.error(
            { err, sourceGroup },
            'Error reading IPC tasks directory',
          );
        }
      }

      // The scheduler only marks isolated IPC namespaces complete.  Output
      // files remain authoritative until this watcher has finished their side
      // effects and unlinked/archived them.  Cleaning here also recovers runs
      // left behind by a process crash: the startup full scan drains the files
      // first, then removes the completed namespace.
      if (ipcTaskId) {
        try {
          if (
            tryCleanupCompletedIsolatedTaskRunIpc(ipcRoot, () => {
              // Every target comes from the namespace, the workspace folder
              // and the database, never from the marker (ISSUE-39).
              cleanupTaskRun(sourceGroup, ipcTaskId);
            })
          ) {
            logger.debug(
              { sourceGroup, taskRunId: ipcTaskId },
              'Cleaned completed isolated task IPC namespace after drain',
            );
          }
        } catch (err) {
          logger.warn(
            { sourceGroup, taskRunId: ipcTaskId, err },
            'Failed to clean completed isolated task IPC namespace',
          );
        }
      }
    } // end for (const ipcRoot of ipcRoots)
  };

  const processIpcFilesFull = async () => {
    if (isShuttingDown()) return;
    let groupFolders: string[];
    try {
      const entries = await fsp.readdir(ipcBaseDir, { withFileTypes: true });
      groupFolders = entries
        .filter((e) => e.isDirectory() && e.name !== 'errors')
        .map((e) => e.name);
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      return;
    }

    for (const sourceGroup of groupFolders) {
      // Route through the concurrency guard to prevent racing with event-driven triggers
      ipcWatcherManager!.triggerProcess(sourceGroup);
    }
  };

  // Initialize the event-driven IPC watcher manager
  ipcWatcherManager = new IpcWatcherManager(isShuttingDown);
  ipcWatcherManager.bind(processGroupIpc, processIpcFilesFull);

  // Initial full scan
  processIpcFilesFull().catch((err) => {
    logger.error({ err }, 'Error in initial IPC scan');
  });

  // Start fallback polling (5s instead of 1s)
  ipcWatcherManager.startFallback();

  logger.info('IPC watcher started (event-driven + 5s fallback)');
}
