import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureIpcDir, isRealIpcDir } from './ipc/safe-ipc-fs.js';

/**
 * A completed isolated run must not be deleted until the host IPC consumer has
 * durably handled every output file.  The marker is written only after the
 * runner exits, so no new send_message/send_image/task request can appear
 * after it.  Both the scheduler and the startup IPC scan may call the cleanup
 * helper; deleting an already-removed directory is intentionally harmless.
 */
export const ISOLATED_TASK_RUN_COMPLETE_MARKER = '.run-complete';

/** The marker lives beside (not inside) the run's own mount. The workspace's
 * main container can still write there, so only its existence is trusted. */
export function getIsolatedTaskRunCompletionMarker(runDir: string): string {
  return path.join(
    path.dirname(runDir),
    `${ISOLATED_TASK_RUN_COMPLETE_MARKER}-${path.basename(runDir)}.json`,
  );
}

interface IsolatedTaskRunCompletion {
  taskId: string;
  taskRunId: string;
  /** Durable task_runs.id; taskRunId is only the filesystem namespace. */
  durableRunId?: string;
  workspaceFolder: string;
  virtualChatJid: string;
  sessionAgentId: string;
  completedAt: string;
}

const DURABLE_RUN_NAMESPACE_RE =
  /^task-run-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})-attempt-\d+$/i;

/** Recover the durable occurrence id before the completion marker exists. */
export function extractDurableTaskRunIdFromNamespace(
  namespace: string | null | undefined,
): string | null {
  if (!namespace) return null;
  // Lower-cased: on a case-insensitive disk an upper-cased directory name is
  // the same run.
  return namespace.match(DURABLE_RUN_NAMESPACE_RE)?.[1].toLowerCase() ?? null;
}

/** New IPC requests are disposable only after their result ACK is durable.
 * Legacy requests without requestId keep the historical fire-and-forget path. */
export function canDeleteAcknowledgedIpcSource(
  requestId: string | undefined,
  resultWritten: boolean,
): boolean {
  return !requestId || resultWritten;
}

export function markIsolatedTaskRunIpcComplete(
  runDir: string,
  completion: Omit<IsolatedTaskRunCompletion, 'completedAt'>,
): void {
  // Base is the workspace IPC root, which the container cannot replace.
  ensureIpcDir(runDir, path.dirname(path.dirname(runDir)));
  const markerPath = getIsolatedTaskRunCompletionMarker(runDir);
  const tempPath = `${markerPath}.${randomUUID()}.tmp`;
  fs.writeFileSync(
    tempPath,
    JSON.stringify({
      ...completion,
      completedAt: new Date().toISOString(),
    } satisfies IsolatedTaskRunCompletion),
    { flag: 'wx' },
  );
  fs.renameSync(tempPath, markerPath);
}

/** `tasks-run` sits in a container-writable root and may be a link. */
function isRealTasksRunDir(runDir: string): boolean {
  const tasksRun = path.dirname(runDir);
  return isRealIpcDir(tasksRun, path.dirname(tasksRun));
}

function hasPendingJsonFiles(dir: string): boolean {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .some((entry) => entry.isFile() && entry.name.endsWith('.json'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** Namespaces are directory names a container can create. */
const SAFE_NAMESPACE_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Remove a completed run only after its outbound message and task queues are
 * empty.  The host watcher unlinks/archives each source file only after the
 * corresponding side effect finishes, so "empty" is the durable ACK.  If the
 * process crashes before that point, the marker and files survive and the
 * startup scan resumes delivery before calling this helper again.
 *
 * The marker only signals "producer finished": its content is container
 * writable and is never read. `beforeRemove` must derive its own targets and
 * throws to keep the namespace.
 */
export function tryCleanupCompletedIsolatedTaskRunIpc(
  runDir: string,
  beforeRemove?: () => void,
): boolean {
  const markerPath = getIsolatedTaskRunCompletionMarker(runDir);
  if (
    !SAFE_NAMESPACE_RE.test(path.basename(runDir)) ||
    !isRealTasksRunDir(runDir) ||
    !fs.existsSync(markerPath)
  ) {
    return false;
  }
  if (
    hasPendingJsonFiles(path.join(runDir, 'messages')) ||
    hasPendingJsonFiles(path.join(runDir, 'tasks'))
  ) {
    return false;
  }
  beforeRemove?.();
  fs.rmSync(runDir, { recursive: true, force: true });
  fs.rmSync(markerPath, { force: true });
  return true;
}
