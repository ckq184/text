/**
 * Mutation-gate and IPC-delivery support for GroupQueue.
 * Moved verbatim from group-queue.ts; see docs/SLIM-08-plan.md.
 */
import fs from 'fs';
import path from 'path';
import { isRealIpcDir, writeIpcSentinel } from './ipc/safe-ipc-fs.js';

import { DATA_DIR } from './config.js';
import { logger } from './logger.js';
import type {
  ActiveGroupState,
  GroupState,
  IpcDeliveryReceipt,
  IpcMessageCursor,
} from './group-queue.js';

export interface MutationPauseToken {
  readonly id: number;
}

export function compareIpcMessageCursors(
  a: IpcMessageCursor,
  b: IpcMessageCursor,
): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export abstract class GroupQueueSupport {
  protected groups = new Map<string, GroupState>();
  protected waitingGroups = new Set<string>();
  private mutationPauseCounts = new Map<string, number>();
  /** Persistent fail-closed gates used when a security-sensitive mutation was
   * committed but the old runtime could not be confirmed stopped. Each
   * mutation source independently owns its gate so one subsystem cannot
   * release another subsystem's fail-closed state. */
  private runtimeSafetyBlocks = new Map<string, Map<string, string>>();
  private mutationPauseTokens = new Map<number, string[]>();
  protected terminalDiscardMutationKeys = new Set<string>();
  private mutationBaseKeyAliases = new Map<string, string>();
  private nextMutationPauseTokenId = 1;
  protected mutationPreserveStopJids = new Set<string>();
  protected mutationStoppedFolders = new Set<string>();
  // 记录最近一次 stopGroup 的时间戳（毫秒）。runForGroup finally 块会用它来
  // 决定是否跳过自动 drainGroup —— stopGroup 中清空 pendingMessages 之后，
  // hasIpcInjectedMessages 重新置 pendingMessages=true，会让用户的 'stop' 之后
  // 容器立即又被拉起来。同时让主消息循环在 OOM 计数前看一眼这个标志，避免
  // 把 user-stopped (SIGKILL → 137) 误判为真实 OOM 触发会话重置。
  protected recentlyStoppedFolders = new Map<string, number>();
  private onUnconsumedAgentIpcFn:
    | ((groupJid: string, agentId: string) => void)
    | null = null;
  private onUnacknowledgedIpcDeliveriesFn:
    | ((groupJid: string, receipts: IpcDeliveryReceipt[]) => void)
    | null = null;
  private onAbandonedIpcDeliveriesFn:
    | ((groupJid: string, receipts: IpcDeliveryReceipt[]) => void)
    | null = null;
  protected isIpcDeliveryCommitEligibleFn:
    | ((receipt: IpcDeliveryReceipt) => boolean)
    | null = null;

  protected abstract getGroup(groupJid: string): GroupState;
  protected abstract getSerializationKey(groupJid: string): string;
  protected abstract clearRetryTimer(state: GroupState): void;
  protected abstract cancelRetryTimer(state: GroupState): void;
  protected abstract drainWaiting(): void;
  protected abstract isVirtualJid(jid: string): boolean;
  protected abstract resolveActiveState(
    groupJid: string,
  ): ActiveGroupState | null;
  protected abstract isRecentlyStopped(folder: string): boolean;

  private getMutationBaseJid(groupJid: string): string {
    const taskSep = groupJid.indexOf('#task:');
    const agentSep = groupJid.indexOf('#agent:');
    const separators = [taskSep, agentSep].filter((index) => index >= 0);
    return separators.length > 0
      ? groupJid.slice(0, Math.min(...separators))
      : groupJid;
  }

  protected getMutationPauseKey(groupJid: string): string {
    const stamped = this.groups.get(groupJid)?.mutationKey;
    if (stamped) return stamped;
    const baseJid = this.getMutationBaseJid(groupJid);
    return (
      this.mutationBaseKeyAliases.get(baseJid) ??
      this.getSerializationKey(baseJid)
    );
  }

  private clearMutationAliasesForKeys(keys: Set<string>): void {
    for (const [baseJid, key] of this.mutationBaseKeyAliases) {
      if (keys.has(key)) this.mutationBaseKeyAliases.delete(baseJid);
    }
  }

  protected isMutationPaused(groupJid: string): boolean {
    const key = this.getMutationPauseKey(groupJid);
    const paused =
      (this.mutationPauseCounts.get(key) ?? 0) > 0 ||
      this.runtimeSafetyBlocks.has(key);
    if (paused) {
      const state = this.groups.get(groupJid);
      if (state) state.mutationKey = key;
    }
    return paused;
  }

  /**
   * Report whether a workspace serialization family is behind a mutation gate.
   * Detached schedulers must consult this before starting work because script
   * executions do not pass through enqueueTask().
   */
  isGroupMutationPaused(groupJid: string): boolean {
    return this.isMutationPaused(groupJid);
  }

  blockGroupsForRuntimeSafety(
    groupJids: string[],
    reason: string,
    source = 'default',
  ): void {
    for (const jid of groupJids) {
      const key = this.getMutationPauseKey(jid);
      this.getGroup(jid).mutationKey = key;
      this.mutationBaseKeyAliases.set(this.getMutationBaseJid(jid), key);
      let sourceBlocks = this.runtimeSafetyBlocks.get(key);
      if (!sourceBlocks) {
        sourceBlocks = new Map<string, string>();
        this.runtimeSafetyBlocks.set(key, sourceBlocks);
      }
      // Re-blocking the same source is idempotent (for example repeated deps
      // injection during startup); only the latest diagnostic reason changes.
      sourceBlocks.set(source, reason);
    }
  }

  unblockGroupsForRuntimeSafety(groupJids: string[], source = 'default'): void {
    const released = new Set<string>();
    for (const jid of groupJids) {
      const key = this.getMutationPauseKey(jid);
      const sourceBlocks = this.runtimeSafetyBlocks.get(key);
      if (!sourceBlocks?.delete(source)) continue;
      if (sourceBlocks.size === 0) {
        this.runtimeSafetyBlocks.delete(key);
        released.add(key);
      }
    }
    if (released.size === 0) return;
    for (const [jid, state] of this.groups) {
      if (!released.has(this.getMutationPauseKey(jid))) continue;
      if (state.pendingMessages || state.pendingTasks.length > 0) {
        this.waitingGroups.add(jid);
      }
      state.mutationKey = null;
    }
    this.clearMutationAliasesForKeys(released);
    this.drainWaiting();
  }

  isGroupRuntimeSafetyBlocked(groupJid: string): boolean {
    return this.runtimeSafetyBlocks.has(this.getMutationPauseKey(groupJid));
  }

  protected isTerminalMutationDiscarded(groupJid: string): boolean {
    return this.terminalDiscardMutationKeys.has(
      this.getMutationPauseKey(groupJid),
    );
  }

  /**
   * Atomically pause every workspace serialization family before a mutation's
   * first await. New sibling/descendant work remains queued until the returned
   * token is released.
   */
  pauseGroupsForMutation(groupJids: string[]): MutationPauseToken {
    const keys = Array.from(
      new Set(
        groupJids.map((jid) => {
          const key = this.getMutationPauseKey(jid);
          this.getGroup(jid).mutationKey = key;
          this.mutationBaseKeyAliases.set(this.getMutationBaseJid(jid), key);
          return key;
        }),
      ),
    );
    for (const key of keys) {
      this.mutationPauseCounts.set(
        key,
        (this.mutationPauseCounts.get(key) ?? 0) + 1,
      );
    }
    const token = { id: this.nextMutationPauseTokenId++ };
    this.mutationPauseTokens.set(token.id, keys);
    return token;
  }

  /** Release one mutation pause and drain work whose final pause was removed. */
  resumeGroupsAfterMutation(token: MutationPauseToken): void {
    const keys = this.mutationPauseTokens.get(token.id);
    if (!keys) return;
    this.mutationPauseTokens.delete(token.id);

    const releasedKeys = new Set<string>();
    for (const key of keys) {
      const nextCount = (this.mutationPauseCounts.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        this.mutationPauseCounts.delete(key);
        releasedKeys.add(key);
      } else {
        this.mutationPauseCounts.set(key, nextCount);
      }
    }
    if (releasedKeys.size === 0) return;

    const terminalReleasedKeys = new Set<string>();
    for (const key of releasedKeys) {
      if (this.terminalDiscardMutationKeys.has(key)) {
        terminalReleasedKeys.add(key);
      }
    }
    this.clearMutationAliasesForKeys(
      new Set(
        [...releasedKeys].filter((key) => !terminalReleasedKeys.has(key)),
      ),
    );

    // Mutation stop markers are only needed while the gate is held (OOM/user-
    // stop classification during forced quiesce). Clear them before draining
    // the replacement runner; otherwise its normal exit within 30s would be
    // mistaken for the old mutation stop and skip IPC recovery/auto-drain.
    for (const key of releasedKeys) {
      if (!this.mutationStoppedFolders.delete(key)) continue;
      this.recentlyStoppedFolders.delete(key);
    }

    for (const [jid, state] of this.groups) {
      if (!releasedKeys.has(this.getMutationPauseKey(jid))) continue;
      if (terminalReleasedKeys.has(this.getMutationPauseKey(jid))) {
        state.pendingMessages = false;
        this.discardPendingTasks(state, jid);
        this.clearRetryTimer(state);
        this.waitingGroups.delete(jid);
        continue;
      }
      if (state.pendingMessages || state.pendingTasks.length > 0) {
        this.waitingGroups.add(jid);
      }
      state.mutationKey = null;
    }
    if (releasedKeys.size > terminalReleasedKeys.size) this.drainWaiting();
  }

  /** Consume a mutation token after a terminal delete and permanently discard
   * work parked under that token's serialization families. Other overlapping
   * pause tokens retain their refcounts, but the process-lifetime tombstone
   * rejects stale work both before and after their final release. */
  discardGroupsAfterMutation(token: MutationPauseToken): void {
    const keys = this.mutationPauseTokens.get(token.id);
    if (!keys) return;
    this.mutationPauseTokens.delete(token.id);
    const keySet = new Set(keys);
    for (const key of keys) this.terminalDiscardMutationKeys.add(key);
    const releasedKeys = new Set<string>();
    for (const key of keys) {
      const nextCount = (this.mutationPauseCounts.get(key) ?? 1) - 1;
      if (nextCount <= 0) {
        this.mutationPauseCounts.delete(key);
        releasedKeys.add(key);
      } else {
        this.mutationPauseCounts.set(key, nextCount);
      }
    }

    for (const [jid, state] of this.groups) {
      if (!keySet.has(this.getMutationPauseKey(jid))) continue;
      if (state.active) {
        logger.warn(
          { jid },
          'discardGroupsAfterMutation found an active runner; caller should stop the family first',
        );
      }
      state.pendingMessages = false;
      this.discardPendingTasks(state, jid);
      this.clearRetryTimer(state);
      this.waitingGroups.delete(jid);
      this.mutationPreserveStopJids.delete(jid);
    }

    for (const key of releasedKeys) {
      if (this.mutationStoppedFolders.delete(key)) {
        this.recentlyStoppedFolders.delete(key);
      }
    }
    // Terminal tombstones and base aliases intentionally survive final token
    // release for this process lifetime. Late scheduler callbacks that passed
    // old DB checks must still be rejected after the workspace row is gone.
  }

  protected discardPendingTasks(state: GroupState, groupJid: string): void {
    const pendingTasks = state.pendingTasks;
    state.pendingTasks = [];
    for (const task of pendingTasks) {
      try {
        task.onDropped?.();
      } catch (err) {
        logger.warn(
          { groupJid, taskId: task.id, err },
          'Queued task drop callback failed',
        );
      }
    }
  }

  /**
   * Called when an agent runner exits with unconsumed IPC message files.
   * The callback should re-enqueue processAgentConversation for the agent.
   * See GitHub issue #240.
   */
  setOnUnconsumedAgentIpc(
    fn: (groupJid: string, agentId: string) => void,
  ): void {
    this.onUnconsumedAgentIpcFn = fn;
  }

  setOnUnacknowledgedIpcDeliveries(
    fn: (groupJid: string, receipts: IpcDeliveryReceipt[]) => void,
  ): void {
    this.onUnacknowledgedIpcDeliveriesFn = fn;
  }

  /** Explicit user cancellation/deletion abandons accepted deliveries instead
   * of replaying them on runner exit. The host advances/tombstones their DB
   * cursors in this callback. Mutation restarts never use this path. */
  setOnAbandonedIpcDeliveries(
    fn: (groupJid: string, receipts: IpcDeliveryReceipt[]) => void,
  ): void {
    this.onAbandonedIpcDeliveriesFn = fn;
  }

  setIpcDeliveryCommitEligibilityChecker(
    fn: (receipt: IpcDeliveryReceipt) => boolean,
  ): void {
    this.isIpcDeliveryCommitEligibleFn = fn;
  }

  /** Preserve the exact task lane across a policy mutation stop. Returning
   * true tells stopGroup not to synthesize pendingMessages for this state. */
  protected parkTaskForMutation(state: GroupState, groupJid: string): boolean {
    const retryTask = state.retryTask;
    const task = state.activeTask ?? retryTask;
    const isVirtualTaskLane =
      this.isVirtualJid(groupJid) &&
      !state.active &&
      state.pendingTasks.length > 0;
    if (!task && !isVirtualTaskLane) return false;

    if (
      task &&
      !state.pendingTasks.some((candidate) => candidate.id === task.id)
    ) {
      state.pendingTasks.unshift(task);
    }
    if (retryTask) this.cancelRetryTimer(state);
    this.waitingGroups.add(groupJid);
    return true;
  }

  /**
   * Mark that a message was IPC-injected into the running agent.
   * The caller (web.ts) has already advanced the per-group cursor for this
   * message.  If the agent crashes without processing it, the close handler
   * uses this flag to force pendingMessages so drainGroup re-reads from DB.
   */
  markIpcInjectedMessage(groupJid: string): void {
    const state = this.resolveActiveState(groupJid);
    if (!state?.active) return;
    state.hasIpcInjectedMessages = true;
    // Restart the idle window at the user's latest message: stuck detection
    // must measure silence *after* the inject, not since the previous turn's
    // last output — otherwise a follow-up injected into a long-idle warm
    // runner would look instantly stuck (#618).
    const injectedAt = Date.now();
    state.lastActivityAt = injectedAt;
    state.ipcOwedSinceAt ??= injectedAt;
  }

  acknowledgeIpcDeliveries(
    groupJid: string,
    receipts: IpcDeliveryReceipt[],
    commit: (confirmed: IpcDeliveryReceipt[]) => void,
  ): void {
    const state = this.resolveActiveState(groupJid);
    if (!state?.active || receipts.length === 0) return;
    state.pendingIpcDeliveries ??= new Map();
    state.acknowledgedIpcDeliveryIds ??= new Set();
    const confirmed = receipts.filter((receipt) => {
      const pending = state.pendingIpcDeliveries.get(receipt.deliveryId);
      return (
        pending?.chatJid === receipt.chatJid &&
        pending.cursor.timestamp === receipt.cursor.timestamp &&
        pending.cursor.id === receipt.cursor.id
      );
    });
    if (confirmed.length === 0) return;

    for (const receipt of confirmed) {
      state.acknowledgedIpcDeliveryIds.add(receipt.deliveryId);
    }
    this.flushAcknowledgedIpcDeliveries(groupJid, commit);
  }

  /** Re-evaluate already-acknowledged deliveries after any cursor chokepoint
   * advances durable state (receipt, cold turn, or out-of-band completion).
   * Ordering is by DB cursor, never request/Map registration order. */
  flushAcknowledgedIpcDeliveries(
    groupJid: string,
    commit: (confirmed: IpcDeliveryReceipt[]) => void,
  ): IpcDeliveryReceipt[] {
    const state = this.resolveActiveState(groupJid);
    if (!state?.active || !state.pendingIpcDeliveries) return [];
    state.acknowledgedIpcDeliveryIds ??= new Set();
    const committed: IpcDeliveryReceipt[] = [];
    const chatJids = new Set(
      [...state.pendingIpcDeliveries.values()].map(
        (receipt) => receipt.chatJid,
      ),
    );
    for (const chatJid of chatJids) {
      while (true) {
        const first = [...state.pendingIpcDeliveries.values()]
          .filter((receipt) => receipt.chatJid === chatJid)
          .sort((a, b) => {
            const cursorOrder = compareIpcMessageCursors(a.cursor, b.cursor);
            if (cursorOrder !== 0) return cursorOrder;
            return a.deliveryId.localeCompare(b.deliveryId);
          })[0];
        if (!first) break;
        if (!state.acknowledgedIpcDeliveryIds.has(first.deliveryId)) break;
        // Fail closed when the host has not installed its DB-backed checker.
        if (!this.isIpcDeliveryCommitEligibleFn?.(first)) break;

        // Commit first. If persistence throws, keep the delivery pending so
        // exit/startup recovery replays it rather than silently losing it.
        commit([first]);
        state.pendingIpcDeliveries.delete(first.deliveryId);
        state.acknowledgedIpcDeliveryIds.delete(first.deliveryId);
        committed.push(first);
      }
    }
    return committed;
  }

  /**
   * Resolve IPC input directory for a group state.
   * Sub-agents use a nested path: data/ipc/{folder}/agents/{agentId}/input/
   */
  protected resolveIpcInputDir(state: ActiveGroupState): string {
    if (state.taskRunId) {
      return path.join(
        DATA_DIR,
        'ipc',
        state.groupFolder,
        'tasks-run',
        state.taskRunId,
        'input',
      );
    }
    if (state.agentId) {
      return path.join(
        DATA_DIR,
        'ipc',
        state.groupFolder,
        'agents',
        state.agentId,
        'input',
      );
    }
    return path.join(DATA_DIR, 'ipc', state.groupFolder, 'input');
  }

  /**
   * Remove leftover _drain and _close sentinel files from the IPC input
   * directory.  Called in finally blocks after a runner exits so that a
   * subsequent runner for the same folder does not immediately see stale
   * sentinels and exit prematurely.
   */
  protected cleanupIpcSentinels(
    groupFolder: string,
    agentId?: string | null,
    taskRunId?: string | null,
  ): void {
    const inputDir = taskRunId
      ? path.join(DATA_DIR, 'ipc', groupFolder, 'tasks-run', taskRunId, 'input')
      : agentId
        ? path.join(DATA_DIR, 'ipc', groupFolder, 'agents', agentId, 'input')
        : path.join(DATA_DIR, 'ipc', groupFolder, 'input');
    if (!isRealIpcDir(inputDir)) return;
    for (const name of ['_drain', '_close', '_interrupt']) {
      try {
        fs.unlinkSync(path.join(inputDir, name));
      } catch {
        // file may not exist – that's fine
      }
    }
  }

  /**
   * Check if there are unconsumed IPC message files (.json) in the input directory.
   * Called after process exit to detect messages written via sendMessage() that were
   * never consumed due to a race condition (process exiting before reading IPC).
   * See GitHub issue #240.
   */
  /**
   * Check for unconsumed IPC messages after agent/task exit and recover.
   * Handles the race where sendMessage() wrote a file but the process
   * exited before reading it (issue #240).
   */
  protected recoverUnconsumedIpc(
    groupJid: string,
    state: GroupState,
    context: string,
  ): void {
    if (!state.groupFolder) return;
    // 与 runForGroup finally 的逻辑保持一致：刚被 stopGroup 标记的 folder 不
    // 应该在这里重新点亮 pendingMessages，否则 stopGroup 之后的 drainGroup 路径
    // 会拉起一个新 runner。
    if (
      this.isRecentlyStopped(state.groupFolder) &&
      !this.mutationPreserveStopJids.has(groupJid)
    ) {
      return;
    }
    try {
      if (
        !this.hasRemainingIpcMessages(
          state.groupFolder,
          state.agentId,
          state.taskRunId,
        )
      )
        return;

      if (state.agentId && this.onUnconsumedAgentIpcFn) {
        logger.warn(
          { groupJid, agentId: state.agentId },
          `Unconsumed IPC messages found after ${context}, re-enqueuing`,
        );
        this.onUnconsumedAgentIpcFn(groupJid, state.agentId);
      } else if (!state.taskRunId) {
        state.pendingMessages = true;
        logger.warn(
          { groupJid },
          `Unconsumed IPC messages found after ${context}, marking pending`,
        );
      }
    } catch (err) {
      logger.warn({ groupJid, err }, 'Failed to check remaining IPC messages');
    }
  }

  protected recoverUnacknowledgedIpcDeliveries(
    groupJid: string,
    state: GroupState,
  ): void {
    if (!state.pendingIpcDeliveries || state.pendingIpcDeliveries.size === 0)
      return;
    state.acknowledgedIpcDeliveryIds ??= new Set();
    const receipts = [...state.pendingIpcDeliveries.values()];
    try {
      // Once the host rewinds to the durable DB cursor, DB is the sole replay
      // source. Remove any still-on-disk copies first so the next runner cannot
      // receive both a stale IPC file and the DB replay.
      this.discardDeliveryIpcFiles(
        state,
        new Set(receipts.map((r) => r.deliveryId)),
      );
      if (!this.onUnacknowledgedIpcDeliveriesFn) {
        throw new Error(
          'unacknowledged IPC delivery recovery callback is not configured',
        );
      }
      this.onUnacknowledgedIpcDeliveriesFn(groupJid, receipts);
      state.pendingIpcDeliveries.clear();
      state.acknowledgedIpcDeliveryIds.clear();
    } catch (err) {
      logger.error(
        { groupJid, receipts, err },
        'Failed to recover unacknowledged IPC deliveries',
      );
    }
  }

  private discardDeliveryIpcFiles(
    state: GroupState,
    deliveryIds: Set<string>,
  ): void {
    if (!state.groupFolder || deliveryIds.size === 0) return;
    const inputDir = this.resolveIpcInputDir(state as ActiveGroupState);
    let filenames: string[];
    try {
      filenames = fs
        .readdirSync(inputDir)
        .filter((name) => name.endsWith('.json'));
    } catch {
      return;
    }
    for (const filename of filenames) {
      const filepath = path.join(inputDir, filename);
      try {
        const payload = JSON.parse(fs.readFileSync(filepath, 'utf8')) as {
          receipt?: { deliveryId?: unknown };
        };
        const deliveryId = payload.receipt?.deliveryId;
        if (typeof deliveryId === 'string' && deliveryIds.has(deliveryId)) {
          fs.unlinkSync(filepath);
        }
      } catch (err) {
        logger.warn(
          { filepath, err },
          'Failed to inspect/discard unacknowledged IPC delivery file',
        );
      }
    }
  }

  protected abandonUnacknowledgedIpcDeliveries(
    groupJid: string,
    state: GroupState,
  ): void {
    if (!state.pendingIpcDeliveries || state.pendingIpcDeliveries.size === 0)
      return;
    state.acknowledgedIpcDeliveryIds ??= new Set();
    const receipts = [...state.pendingIpcDeliveries.values()];
    this.discardDeliveryIpcFiles(
      state,
      new Set(receipts.map((r) => r.deliveryId)),
    );
    if (!this.onAbandonedIpcDeliveriesFn) {
      logger.error(
        { groupJid, receipts },
        'Cannot abandon IPC deliveries: callback is not configured',
      );
      return;
    }
    // Callback commits/tombstones first. On failure leave the ledger intact so
    // the exit path falls back to replay rather than silently dropping work.
    this.onAbandonedIpcDeliveriesFn(groupJid, receipts);
    state.pendingIpcDeliveries.clear();
    state.acknowledgedIpcDeliveryIds.clear();
  }

  private hasRemainingIpcMessages(
    groupFolder: string,
    agentId?: string | null,
    taskRunId?: string | null,
  ): boolean {
    const inputDir = taskRunId
      ? path.join(DATA_DIR, 'ipc', groupFolder, 'tasks-run', taskRunId, 'input')
      : agentId
        ? path.join(DATA_DIR, 'ipc', groupFolder, 'agents', agentId, 'input')
        : path.join(DATA_DIR, 'ipc', groupFolder, 'input');
    try {
      const files = fs.readdirSync(inputDir);
      return files.some((f) => f.endsWith('.json'));
    } catch {
      return false;
    }
  }

  /**
   * Signal the active container to finish the current query and then exit.
   * Unlike _close which exits immediately from waitForIpcMessage, _drain
   * is only checked after the current query completes, ensuring one-question-
   * one-answer semantics.
   */
  protected writeDrainSentinel(state: ActiveGroupState): boolean {
    const inputDir = this.resolveIpcInputDir(state);
    try {
      writeIpcSentinel(inputDir, '_drain');
      return true;
    } catch {
      return false;
    }
  }
}
