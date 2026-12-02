/**
 * 任务运行通知领域访问器：通知载荷/收据类型、收据写入、最终化与队列认领。
 *
 * 从 `src/db/tasks.ts` 原样搬出（SLIM-06a / SLIM-06b）。连接由 `src/db.ts` 经
 * `bindDatabase()` 绑定，本模块经 `getDatabase()` 取用；`src/db.ts` 是唯一
 * 对外入口，生产代码不得直接导入本模块。依赖方向只有 tasks.ts → 本模块。
 */
import { getDatabase } from './connection.js';
import {
  TaskRunNotificationStatus,
  TaskRunNotificationSummary,
  TaskRunStatus,
  TaskRunTrigger,
} from '../types.js';

export interface TaskRunRow {
  id: string;
  task_id: string;
  occurrence_key: string;
  trigger_type: TaskRunTrigger;
  idempotency_key: string | null;
  scheduled_for: string;
  definition_revision: number;
  definition_snapshot: string;
  status: TaskRunStatus;
  attempt: number;
  available_at: string;
  lease_owner: string | null;
  lease_token: number;
  lease_expires_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  duration_ms: number;
  result: string | null;
  error: string | null;
  notification_status: TaskRunNotificationStatus;
  notification_error: string | null;
  notification_summary: string | null;
  notification_payload: string | null;
  notification_attempt: number;
  notification_available_at: string | null;
  notification_lease_owner: string | null;
  notification_lease_token: number;
  notification_lease_expires_at: string | null;
  notification_lease_payload: string | null;
  notification_generation: number;
  continuation_count: number;
  continuation_reason: string | null;
  continuation_next_step: string | null;
  continuation_state: string | null;
  continuation_child_run_id: string | null;
}

export function finalizeDeliveredGroupTaskRunInTransaction(
  id: string,
  taskId: string,
  input: {
    status?: 'success' | 'failed' | 'cancelled';
    result?: string | null;
    error?: string | null;
  },
): boolean {
  const db = getDatabase();
  const resultText = input.result?.trim() || null;
  const errorText = input.error?.trim() || null;
  const status = input.status ?? (errorText ? 'failed' : 'success');
  const now = new Date().toISOString();
  const current = db
    .prepare(
      `SELECT task_id, status, result, error, completed_at
         FROM task_runs WHERE id = ?`,
    )
    .get(id) as
    | Pick<
        TaskRunRow,
        'task_id' | 'status' | 'result' | 'error' | 'completed_at'
      >
    | undefined;
  if (!current || current.task_id !== taskId) return false;

  // Duplicate SDK terminal frames and replay-safe Web writes are no-ops.
  if (
    current.status === status &&
    current.result === resultText &&
    current.error === errorText
  ) {
    return true;
  }
  if (current.status !== 'delivered') return false;

  const changed = db
    .prepare(
      `UPDATE task_runs
         SET status = ?, result = ?, error = ?, completed_at = ?,
             duration_ms = CASE
               WHEN started_at IS NULL THEN duration_ms
               ELSE MAX(0, CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER))
             END,
             updated_at = ?
         WHERE id = ? AND task_id = ? AND status = 'delivered'`,
    )
    .run(status, resultText, errorText, now, now, now, id, taskId);
  if (changed.changes !== 1) return false;

  const summary = errorText
    ? `Error: ${errorText}`
    : resultText?.slice(0, 200) || 'Completed';
  // Do not let a late result from an older group occurrence overwrite a
  // newer run's task-list summary.
  db.prepare(
    `UPDATE scheduled_tasks
       SET last_run = ?, last_result = ?, updated_at = ?
       WHERE id = ?
         AND (last_run = ? OR last_run IS NULL)`,
  ).run(now, summary, now, taskId, current.completed_at);
  return true;
}

export interface TaskRunTextNotificationPayload {
  kind: 'store_result_and_notify' | 'send_message' | 'workspace_result';
  chatJid: string;
  text: string;
  /** Optional group-mode terminal transition completed after Web persistence. */
  groupRunId?: string;
  groupTaskId?: string;
  groupStatus?: 'success' | 'failed' | 'cancelled';
  groupResult?: string | null;
  groupError?: string | null;
  options?: {
    ownerId?: string;
    notifyChannels?: string[] | null;
    sourceKind?: string;
    /** Stable id for replay-safe Web workspace projection. */
    messageId?: string;
    skipStore?: boolean;
    workspaceFolder?: string;
    /** The source IM received this exact message through a prior strict ACK. */
    sourceAlreadyDelivered?: boolean;
  };
  sendOptions?: { source?: string };
}

interface TaskRunImMessageNotificationPayload {
  kind: 'im_message';
  targetJid: string;
  text: string;
  localImagePaths: string[];
}

interface TaskRunImImageNotificationPayload {
  kind: 'im_image';
  targetJid: string;
  workspaceFolder: string;
  filePath: string;
  mimeType: string;
  caption?: string;
  fileName?: string;
}

interface TaskRunImFileNotificationPayload {
  kind: 'im_file';
  targetJid: string;
  workspaceFolder: string;
  filePath: string;
  fileName: string;
}

export type TaskRunAtomicNotificationPayload =
  | TaskRunTextNotificationPayload
  | TaskRunImMessageNotificationPayload
  | TaskRunImImageNotificationPayload
  | TaskRunImFileNotificationPayload;

export type TaskRunNotificationPayload =
  | TaskRunAtomicNotificationPayload
  | { kind: 'batch'; items: TaskRunAtomicNotificationPayload[] };

export interface TaskRunNotificationReceipt {
  status: Exclude<TaskRunNotificationStatus, 'pending'>;
  summary: TaskRunNotificationSummary;
  error?: string | null;
}

export interface ClaimedTaskRunNotification {
  runId: string;
  payload: TaskRunNotificationPayload;
  attempt: number;
  owner: string;
  token: number;
  expiresAt: string;
  generation: number;
  notificationStatus: TaskRunNotificationStatus;
  notificationSummary: TaskRunNotificationSummary | null;
  notificationError: string | null;
}

export const MAX_TASK_NOTIFICATION_ATTEMPTS = 5;
const FINAL_NOTIFICATION_UNKNOWN_ERROR =
  'Final notification attempt expired; delivery outcome is unknown';
const PENDING_NOTIFICATION_RETRY_ERROR =
  'Notification retry work remains pending delivery';

export function mergeTaskRunNotificationPayloads(
  current: TaskRunNotificationPayload | null,
  next: TaskRunNotificationPayload | undefined,
): TaskRunNotificationPayload | null {
  if (!next) return current;
  const currentItems = !current
    ? []
    : current.kind === 'batch'
      ? current.items
      : [current];
  const nextItems = next.kind === 'batch' ? next.items : [next];
  const items = [
    ...new Map(
      [...currentItems, ...nextItems].map((item) => [
        JSON.stringify(item),
        item,
      ]),
    ).values(),
  ];
  return items.length === 1 ? items[0] : { kind: 'batch', items };
}

function notificationPayloadAddsNewWork(
  current: TaskRunNotificationPayload | null,
  next: TaskRunNotificationPayload | undefined,
): boolean {
  if (!next) return false;
  const existing = new Set(
    taskRunNotificationPayloadItems(current).map((item) =>
      JSON.stringify(item),
    ),
  );
  return taskRunNotificationPayloadItems(next).some(
    (item) => !existing.has(JSON.stringify(item)),
  );
}

function taskRunNotificationPayloadItems(
  payload: TaskRunNotificationPayload | null | undefined,
): TaskRunAtomicNotificationPayload[] {
  if (!payload) return [];
  return payload.kind === 'batch' ? payload.items : [payload];
}

export function notificationPayloadOwnsCancelledGroupWorkspaceRun(
  payload: TaskRunNotificationPayload | null | undefined,
  runId: string,
): boolean {
  return taskRunNotificationPayloadItems(payload).some(
    (item) =>
      item.kind === 'workspace_result' &&
      item.groupRunId === runId &&
      Boolean(item.groupTaskId) &&
      item.groupStatus === 'cancelled',
  );
}

function cancelledGroupWorkspaceRetryPayload(
  payload: TaskRunNotificationPayload | null | undefined,
  runId: string,
): TaskRunNotificationPayload | null {
  const items = taskRunNotificationPayloadItems(payload).filter(
    (item) =>
      item.kind === 'workspace_result' &&
      item.groupRunId === runId &&
      Boolean(item.groupTaskId) &&
      item.groupStatus === 'cancelled',
  );
  return items.length === 0
    ? null
    : items.length === 1
      ? items[0]
      : { kind: 'batch', items };
}

/**
 * Notification exhaustion must not leave the asynchronous group execution in
 * `delivered` forever. Execution and projection status remain independent:
 * settle the exact business outcome carried by the payload while the
 * notification row keeps its failed/unknown delivery audit.
 */
function settleDiscardedGroupWorkspaceResults(
  runId: string,
  payload: TaskRunNotificationPayload | null | undefined,
): number {
  let settled = 0;
  for (const item of taskRunNotificationPayloadItems(payload)) {
    if (
      item.kind !== 'workspace_result' ||
      item.groupRunId !== runId ||
      !item.groupTaskId
    ) {
      continue;
    }
    if (
      finalizeDeliveredGroupTaskRunInTransaction(runId, item.groupTaskId, {
        status: item.groupStatus,
        result: item.groupResult,
        error: item.groupError,
      })
    ) {
      settled++;
    }
  }
  return settled;
}

/** Remove exactly the atomic work owned by one claim from the latest queue. */
function subtractTaskRunNotificationPayload(
  current: TaskRunNotificationPayload | null,
  claimed: TaskRunNotificationPayload,
): TaskRunNotificationPayload | null {
  const claimedCounts = new Map<string, number>();
  for (const item of taskRunNotificationPayloadItems(claimed)) {
    const key = JSON.stringify(item);
    claimedCounts.set(key, (claimedCounts.get(key) ?? 0) + 1);
  }
  const remaining = taskRunNotificationPayloadItems(current).filter((item) => {
    const key = JSON.stringify(item);
    const count = claimedCounts.get(key) ?? 0;
    if (count <= 0) return true;
    claimedCounts.set(key, count - 1);
    return false;
  });
  return remaining.length === 0
    ? null
    : remaining.length === 1
      ? remaining[0]
      : { kind: 'batch', items: remaining };
}

function notificationPayloadChannels(
  payload: TaskRunNotificationPayload | null,
): string[] {
  return [
    ...new Set(
      taskRunNotificationPayloadItems(payload).map((item) =>
        'targetJid' in item
          ? item.targetJid.split(':', 1)[0] || item.targetJid
          : (item.options?.notifyChannels?.[0] ?? item.chatJid),
      ),
    ),
  ];
}

function subtractNotificationSummary(
  current: TaskRunNotificationSummary | null,
  baseline: TaskRunNotificationSummary | null,
  remainingPayload: TaskRunNotificationPayload | null,
): TaskRunNotificationSummary {
  const attempted = Math.max(
    0,
    (current?.attempted ?? 0) - (baseline?.attempted ?? 0),
  );
  const succeeded = Math.max(
    0,
    (current?.succeeded ?? 0) - (baseline?.succeeded ?? 0),
  );
  const failed = Math.max(0, (current?.failed ?? 0) - (baseline?.failed ?? 0));
  let failedChannels: string[] = [];
  if (failed > 0) {
    const baselineChannels = new Set(baseline?.failed_channels ?? []);
    failedChannels = (current?.failed_channels ?? []).filter(
      (channel) => !baselineChannels.has(channel),
    );
    if (failedChannels.length === 0) {
      failedChannels = notificationPayloadChannels(remainingPayload);
    }
    if (failedChannels.length === 0) {
      failedChannels = [...(current?.failed_channels ?? [])];
    }
  }
  return { attempted, succeeded, failed, failed_channels: failedChannels };
}

function subtractNotificationError(
  current: string | null,
  baseline: string | null,
): string | null {
  if (!current || current === baseline) return null;
  if (baseline && current.startsWith(`${baseline}; `)) {
    return current.slice(baseline.length + 2) || null;
  }
  return current;
}

function removeNotificationError(
  current: string | null,
  removed: string | null | undefined,
): string | null {
  if (!current || !removed) return current;
  if (current === removed) return null;
  if (current.startsWith(`${removed}; `)) {
    return current.slice(removed.length + 2) || null;
  }
  if (current.endsWith(`; ${removed}`)) {
    return current.slice(0, -(removed.length + 2)) || null;
  }
  const marker = `; ${removed}; `;
  const index = current.indexOf(marker);
  if (index >= 0) {
    return `${current.slice(0, index)}; ${current.slice(index + marker.length)}`;
  }
  return current;
}

function notificationStatusForSummary(
  summary: TaskRunNotificationSummary,
): TaskRunNotificationReceipt['status'] {
  return summary.failed === 0
    ? summary.attempted === 0
      ? 'skipped'
      : 'success'
    : summary.succeeded > 0
      ? 'partial_failed'
      : 'failed';
}

function mergeTaskRunNotificationReceipts(
  currentStatus: TaskRunNotificationStatus,
  currentSummary: TaskRunNotificationSummary | null,
  currentError: string | null,
  next: TaskRunNotificationReceipt,
): TaskRunNotificationReceipt {
  if (!currentSummary || currentStatus === 'pending') return next;
  const summary: TaskRunNotificationSummary = {
    attempted: currentSummary.attempted + next.summary.attempted,
    succeeded: currentSummary.succeeded + next.summary.succeeded,
    failed: currentSummary.failed + next.summary.failed,
    failed_channels: [
      ...new Set([
        ...currentSummary.failed_channels,
        ...next.summary.failed_channels,
      ]),
    ],
  };
  return {
    status:
      summary.failed === 0
        ? summary.attempted === 0
          ? 'skipped'
          : 'success'
        : summary.succeeded > 0
          ? 'partial_failed'
          : 'failed',
    summary,
    error: [currentError, next.error].filter(Boolean).join('; ') || null,
  };
}

function keepRetryWorkNonSuccessful(
  receipt: TaskRunNotificationReceipt,
  payload: TaskRunNotificationPayload | null,
): TaskRunNotificationReceipt {
  if (
    !payload ||
    (receipt.status !== 'success' && receipt.status !== 'skipped')
  ) {
    return receipt;
  }
  return {
    ...receipt,
    status: 'failed',
    error: receipt.error || PENDING_NOTIFICATION_RETRY_ERROR,
  };
}

/** Persist an immediate delivery receipt; failures become notification-only retry work. */
export function recordTaskRunNotificationReceipt(
  runId: string,
  receipt: TaskRunNotificationReceipt,
  retryPayload?: TaskRunNotificationPayload,
): boolean {
  const db = getDatabase();
  return db.transaction(() =>
    recordTaskRunNotificationReceiptInTransaction(runId, receipt, retryPayload),
  )();
}

function recordTaskRunNotificationReceiptInTransaction(
  runId: string,
  receipt: TaskRunNotificationReceipt,
  retryPayload?: TaskRunNotificationPayload,
  allowCancelledWorkspaceRun = false,
): boolean {
  const db = getDatabase();
  const now = new Date();
  const row = db
    .prepare(
      `SELECT status, notification_status, notification_error,
                notification_summary, notification_payload,
                notification_available_at,
                notification_lease_owner,
                notification_generation
         FROM task_runs WHERE id = ?`,
    )
    .get(runId) as
    | Pick<
        TaskRunRow,
        | 'status'
        | 'notification_status'
        | 'notification_error'
        | 'notification_summary'
        | 'notification_payload'
        | 'notification_available_at'
        | 'notification_lease_owner'
        | 'notification_generation'
      >
    | undefined;
  // Cancellation/misfire is authoritative. Late IPC files must not notify
  // the user or resurrect notification-only retry work.
  if (
    !row ||
    (row.status === 'cancelled' && !allowCancelledWorkspaceRun) ||
    row.status === 'missed'
  ) {
    return false;
  }
  let currentSummary: TaskRunNotificationSummary | null = null;
  let currentPayload: TaskRunNotificationPayload | null = null;
  try {
    currentSummary = row.notification_summary
      ? (JSON.parse(row.notification_summary) as TaskRunNotificationSummary)
      : null;
    currentPayload = row.notification_payload
      ? (JSON.parse(row.notification_payload) as TaskRunNotificationPayload)
      : null;
  } catch {
    // A new valid receipt repairs malformed legacy/internal JSON.
  }
  let mergedReceipt = mergeTaskRunNotificationReceipts(
    row.notification_status,
    currentSummary,
    row.notification_error,
    receipt,
  );
  const shouldRetry =
    (receipt.status === 'failed' || receipt.status === 'partial_failed') &&
    !!retryPayload;
  const mergedPayload = mergeTaskRunNotificationPayloads(
    currentPayload,
    shouldRetry ? retryPayload : undefined,
  );
  mergedReceipt = keepRetryWorkNonSuccessful(mergedReceipt, mergedPayload);
  const addedNewRetryWork = notificationPayloadAddsNewWork(
    currentPayload,
    shouldRetry ? retryPayload : undefined,
  );
  const retryAt = new Date(now.getTime() + 1_000).toISOString();
  const availableAt = mergedPayload
    ? [
        currentPayload && !row.notification_lease_owner
          ? row.notification_available_at
          : null,
        shouldRetry ? retryAt : null,
      ]
        .filter((value): value is string => !!value)
        .sort()[0] || retryAt
    : null;
  const result = db
    .prepare(
      `UPDATE task_runs
         SET notification_status = ?, notification_error = ?,
             notification_summary = ?, notification_payload = ?,
             notification_attempt = CASE WHEN ? AND notification_lease_owner IS NULL THEN 0
                                         ELSE notification_attempt END,
             notification_available_at = ?,
             notification_generation = notification_generation + 1,
             updated_at = ?
         WHERE id = ?
           AND (
             status NOT IN ('cancelled','missed')
             OR (? = 1 AND status = 'cancelled')
           )`,
    )
    .run(
      mergedReceipt.status,
      mergedReceipt.error ?? null,
      JSON.stringify(mergedReceipt.summary),
      mergedPayload ? JSON.stringify(mergedPayload) : null,
      addedNewRetryWork ? 1 : 0,
      availableAt,
      now.toISOString(),
      runId,
      allowCancelledWorkspaceRun ? 1 : 0,
    );
  return result.changes === 1;
}

/**
 * Atomically persist canonical Web projection repair work and settle the exact
 * group execution outcome. Neither the notification repair nor the business
 * terminal is allowed to become visible alone across a crash.
 */
export function recordGroupWorkspaceProjectionFailureAndFinalize(input: {
  runId: string;
  taskId: string;
  receipt: TaskRunNotificationReceipt;
  payload: TaskRunTextNotificationPayload;
  status?: 'success' | 'failed' | 'cancelled';
  result?: string | null;
  error?: string | null;
}): boolean {
  const db = getDatabase();
  if (
    input.payload.kind !== 'workspace_result' ||
    input.payload.groupRunId !== input.runId ||
    input.payload.groupTaskId !== input.taskId
  ) {
    return false;
  }
  try {
    return db.transaction(() => {
      if (
        !recordTaskRunNotificationReceiptInTransaction(
          input.runId,
          input.receipt,
          input.payload,
          input.status === 'cancelled',
        )
      ) {
        return false;
      }
      if (
        !finalizeDeliveredGroupTaskRunInTransaction(input.runId, input.taskId, {
          status: input.status,
          result: input.result,
          error: input.error,
        })
      ) {
        throw new Error(
          `Group task run ${input.runId} could not atomically settle its workspace projection failure`,
        );
      }
      return true;
    })();
  } catch {
    return false;
  }
}

/**
 * Atomically supersede one provisional failure with its fallback outcome.
 * The exact retry item is consumed, while unrelated IPC/channel failures stay
 * durable. This is used when a strict source send fails but the normal owner
 * notification fallback subsequently succeeds (or yields better retry work).
 */
export function replaceTaskRunNotificationReceipt(
  runId: string,
  previousReceipt: TaskRunNotificationReceipt,
  previousPayload: TaskRunNotificationPayload,
  nextReceipt: TaskRunNotificationReceipt,
  nextRetryPayload?: TaskRunNotificationPayload,
): boolean {
  const db = getDatabase();
  const now = new Date();
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT status, notification_status, notification_error,
                notification_summary, notification_payload,
                notification_attempt, notification_available_at,
                notification_generation
         FROM task_runs WHERE id = ?`,
      )
      .get(runId) as
      | Pick<
          TaskRunRow,
          | 'status'
          | 'notification_status'
          | 'notification_error'
          | 'notification_summary'
          | 'notification_payload'
          | 'notification_attempt'
          | 'notification_available_at'
          | 'notification_generation'
        >
      | undefined;
    if (
      !row ||
      row.status === 'cancelled' ||
      row.status === 'missed' ||
      !row.notification_payload ||
      !row.notification_summary
    ) {
      return false;
    }

    let currentPayload: TaskRunNotificationPayload;
    let currentSummary: TaskRunNotificationSummary;
    try {
      currentPayload = JSON.parse(
        row.notification_payload,
      ) as TaskRunNotificationPayload;
      currentSummary = JSON.parse(
        row.notification_summary,
      ) as TaskRunNotificationSummary;
    } catch {
      return false;
    }
    const previousItems = taskRunNotificationPayloadItems(previousPayload);
    const remainingPayload = subtractTaskRunNotificationPayload(
      currentPayload,
      previousPayload,
    );
    if (
      taskRunNotificationPayloadItems(currentPayload).length -
        taskRunNotificationPayloadItems(remainingPayload).length !==
      previousItems.length
    ) {
      return false;
    }

    const baseSummary: TaskRunNotificationSummary = {
      attempted: Math.max(
        0,
        currentSummary.attempted - previousReceipt.summary.attempted,
      ),
      succeeded: Math.max(
        0,
        currentSummary.succeeded - previousReceipt.summary.succeeded,
      ),
      failed: Math.max(
        0,
        currentSummary.failed - previousReceipt.summary.failed,
      ),
      failed_channels: [],
    };
    if (baseSummary.failed > 0) {
      const removedChannels = new Set(previousReceipt.summary.failed_channels);
      const remainingChannels = notificationPayloadChannels(remainingPayload);
      baseSummary.failed_channels = [
        ...new Set([
          ...currentSummary.failed_channels.filter(
            (channel) => !removedChannels.has(channel),
          ),
          ...remainingChannels,
        ]),
      ];
      if (baseSummary.failed_channels.length === 0) {
        baseSummary.failed_channels = [...currentSummary.failed_channels];
      }
    }
    const baseError = removeNotificationError(
      row.notification_error,
      previousReceipt.error,
    );
    const baseReceipt: TaskRunNotificationReceipt = {
      status: notificationStatusForSummary(baseSummary),
      summary: baseSummary,
      error: baseError,
    };
    let mergedReceipt =
      baseSummary.attempted === 0
        ? nextReceipt
        : mergeTaskRunNotificationReceipts(
            baseReceipt.status,
            baseReceipt.summary,
            baseReceipt.error ?? null,
            nextReceipt,
          );
    const shouldRetryNext =
      (nextReceipt.status === 'failed' ||
        nextReceipt.status === 'partial_failed') &&
      !!nextRetryPayload;
    const mergedPayload = mergeTaskRunNotificationPayloads(
      remainingPayload,
      shouldRetryNext ? nextRetryPayload : undefined,
    );
    mergedReceipt = keepRetryWorkNonSuccessful(mergedReceipt, mergedPayload);
    const addedNewRetryWork = notificationPayloadAddsNewWork(
      remainingPayload,
      shouldRetryNext ? nextRetryPayload : undefined,
    );
    const retryAt = new Date(now.getTime() + 1_000).toISOString();
    const availableCandidates = [
      remainingPayload ? row.notification_available_at : null,
      shouldRetryNext ? retryAt : null,
    ].filter((value): value is string => !!value);
    const result = db
      .prepare(
        `UPDATE task_runs
         SET notification_status = ?, notification_error = ?,
             notification_summary = ?, notification_payload = ?,
             notification_attempt = CASE WHEN ? THEN 0
                                         ELSE notification_attempt END,
             notification_available_at = ?,
             notification_generation = notification_generation + 1,
             updated_at = ?
         WHERE id = ? AND notification_generation = ?
           AND status NOT IN ('cancelled','missed')`,
      )
      .run(
        mergedReceipt.status,
        mergedReceipt.error ?? null,
        JSON.stringify(mergedReceipt.summary),
        mergedPayload ? JSON.stringify(mergedPayload) : null,
        addedNewRetryWork ? 1 : 0,
        mergedPayload ? (availableCandidates.sort()[0] ?? retryAt) : null,
        now.toISOString(),
        runId,
        row.notification_generation,
      );
    return result.changes === 1;
  })();
}

/** Mark a completed isolated run with no outbound IPC as intentionally skipped. */
export function finalizeTaskRunNotificationIfPending(runId: string): boolean {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs
       SET notification_status = 'skipped', notification_error = NULL,
           notification_summary = ?,
           notification_generation = notification_generation + 1,
           updated_at = ?
       WHERE id = ? AND notification_status = 'pending'
         AND notification_payload IS NULL
         AND status NOT IN ('cancelled','missed')`,
    )
    .run(
      JSON.stringify({
        attempted: 0,
        succeeded: 0,
        failed: 0,
        failed_channels: [],
      } satisfies TaskRunNotificationSummary),
      now,
      runId,
    );
  return result.changes === 1;
}

export function claimNextTaskRunNotification(
  owner: string,
  leaseMs: number,
): ClaimedTaskRunNotification | undefined {
  return claimTaskRunNotification(owner, leaseMs);
}

function claimTaskRunNotification(
  owner: string,
  leaseMs: number,
): ClaimedTaskRunNotification | undefined {
  const db = getDatabase();
  finalizeExpiredTaskRunNotificationAttempts();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, status, notification_payload, notification_attempt,
                notification_lease_token, notification_generation,
                notification_status, notification_summary,
                notification_error
         FROM task_runs
         WHERE notification_payload IS NOT NULL
           AND (
             status IN ('success','failed','delivered','needs_human')
             OR (
               status = 'cancelled'
               AND CASE
                 WHEN json_valid(notification_payload) THEN (
                   (
                     json_extract(notification_payload, '$.kind') = 'workspace_result'
                     AND json_extract(notification_payload, '$.groupRunId') = id
                     AND json_extract(notification_payload, '$.groupTaskId') IS NOT NULL
                     AND json_extract(notification_payload, '$.groupStatus') = 'cancelled'
                   )
                   OR (
                     json_extract(notification_payload, '$.kind') = 'batch'
                     AND EXISTS (
                       SELECT 1
                       FROM json_each(notification_payload, '$.items') AS item
                       WHERE json_extract(item.value, '$.kind') = 'workspace_result'
                         AND json_extract(item.value, '$.groupRunId') = id
                         AND json_extract(item.value, '$.groupTaskId') IS NOT NULL
                         AND json_extract(item.value, '$.groupStatus') = 'cancelled'
                     )
                   )
                 )
                 ELSE 0
               END
             )
           )
           AND notification_attempt < ?
           AND (
             (notification_status IN ('failed','partial_failed','pending')
               AND notification_available_at IS NOT NULL
               AND notification_available_at <= ?
               AND notification_lease_owner IS NULL)
             OR (notification_lease_expires_at IS NOT NULL
                 AND notification_lease_expires_at <= ?)
           )
         ORDER BY CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END,
                  notification_available_at, completed_at, created_at
         LIMIT 32`,
      )
      .all(MAX_TASK_NOTIFICATION_ATTEMPTS, nowIso, nowIso) as Array<{
      id: string;
      status: TaskRunStatus;
      notification_payload: string;
      notification_attempt: number;
      notification_lease_token: number;
      notification_generation: number;
      notification_status: TaskRunNotificationStatus;
      notification_summary: string | null;
      notification_error: string | null;
    }>;
    for (const row of rows) {
      let payload: TaskRunNotificationPayload;
      try {
        payload = JSON.parse(
          row.notification_payload,
        ) as TaskRunNotificationPayload;
      } catch {
        db.prepare(
          `UPDATE task_runs SET notification_status='failed',
             notification_error='Invalid persisted notification payload',
             notification_payload=NULL, notification_available_at=NULL,
             notification_lease_owner=NULL,
             notification_lease_expires_at=NULL,
             notification_lease_payload=NULL, updated_at=?
           WHERE id=? AND notification_lease_token=?`,
        ).run(nowIso, row.id, row.notification_lease_token);
        continue;
      }
      if (
        row.status === 'cancelled' &&
        !notificationPayloadOwnsCancelledGroupWorkspaceRun(payload, row.id)
      ) {
        continue;
      }

      const token = row.notification_lease_token + 1;
      const changed = db
        .prepare(
          `UPDATE task_runs
         SET notification_lease_owner = ?, notification_lease_token = ?,
             notification_lease_expires_at = ?,
             notification_lease_payload = notification_payload,
             notification_attempt = notification_attempt + 1,
             updated_at = ?
         WHERE id = ? AND notification_lease_token = ?`,
        )
        .run(
          owner,
          token,
          expiresAt,
          nowIso,
          row.id,
          row.notification_lease_token,
        );
      if (changed.changes !== 1) continue;
      try {
        return {
          runId: row.id,
          payload,
          attempt: row.notification_attempt + 1,
          owner,
          token,
          expiresAt,
          generation: row.notification_generation,
          notificationStatus: row.notification_status,
          notificationSummary: row.notification_summary
            ? (JSON.parse(
                row.notification_summary,
              ) as TaskRunNotificationSummary)
            : null,
          notificationError: row.notification_error,
        };
      } catch {
        db.prepare(
          `UPDATE task_runs SET notification_status='failed',
             notification_error='Invalid persisted notification payload',
             notification_payload=NULL, notification_available_at=NULL,
             notification_lease_owner=NULL,
             notification_lease_expires_at=NULL,
             notification_lease_payload=NULL, updated_at=?
           WHERE id=? AND notification_lease_owner=?
             AND notification_lease_token=?`,
        ).run(nowIso, row.id, owner, token);
      }
    }
    return undefined;
  })();
}

/** A crashed final notification attempt has an unknowable delivery outcome.
 * Fence it terminally instead of replaying (duplicate risk) or busy-looping. */
export function finalizeExpiredTaskRunNotificationAttempts(): number {
  const db = getDatabase();
  const now = new Date().toISOString();
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, status, notification_error, notification_summary,
                notification_payload, notification_attempt,
                notification_available_at, notification_lease_owner,
                notification_lease_token, notification_lease_expires_at,
                notification_lease_payload, notification_generation
         FROM task_runs
         WHERE notification_payload IS NOT NULL
           AND notification_attempt >= ?
           AND notification_lease_owner IS NOT NULL
           AND notification_lease_expires_at IS NOT NULL
           AND notification_lease_expires_at <= ?`,
      )
      .all(MAX_TASK_NOTIFICATION_ATTEMPTS, now) as Array<
      Pick<
        TaskRunRow,
        | 'id'
        | 'status'
        | 'notification_error'
        | 'notification_summary'
        | 'notification_payload'
        | 'notification_attempt'
        | 'notification_available_at'
        | 'notification_lease_owner'
        | 'notification_lease_token'
        | 'notification_lease_expires_at'
        | 'notification_lease_payload'
        | 'notification_generation'
      >
    >;
    let changed = 0;
    for (const row of rows) {
      let currentPayload: TaskRunNotificationPayload;
      let claimedPayload: TaskRunNotificationPayload;
      let currentSummary: TaskRunNotificationSummary | null = null;
      try {
        currentPayload = JSON.parse(
          row.notification_payload!,
        ) as TaskRunNotificationPayload;
      } catch {
        // Invalid work cannot be retried safely. Treat the whole opaque value as
        // the expired claim so this row becomes terminal below.
        currentPayload = { kind: 'batch', items: [] };
      }
      try {
        // A v53 process may have crashed with a lease immediately before the
        // v54 upgrade. With no snapshot, fail closed by treating all current
        // work as the unknown final claim instead of replaying it.
        claimedPayload = JSON.parse(
          row.notification_lease_payload!,
        ) as TaskRunNotificationPayload;
      } catch {
        claimedPayload = currentPayload;
      }
      try {
        currentSummary = row.notification_summary
          ? (JSON.parse(row.notification_summary) as TaskRunNotificationSummary)
          : null;
      } catch {
        currentSummary = null;
      }
      let remainingPayload = subtractTaskRunNotificationPayload(
        currentPayload,
        claimedPayload,
      );
      const ownsCancelledGroupWorkspaceRun =
        row.status === 'cancelled' &&
        notificationPayloadOwnsCancelledGroupWorkspaceRun(
          claimedPayload,
          row.id,
        );
      if (ownsCancelledGroupWorkspaceRun) {
        // Cancellation is authoritative. Late notification-only work appended
        // before the cancellation became visible must not keep a cancelled
        // run reclaimable forever.
        remainingPayload = null;
      }
      const summary: TaskRunNotificationSummary = {
        attempted: (currentSummary?.attempted ?? 0) + 1,
        succeeded: currentSummary?.succeeded ?? 0,
        failed: (currentSummary?.failed ?? 0) + 1,
        failed_channels: [
          ...new Set([
            ...(currentSummary?.failed_channels ?? []),
            ...notificationPayloadChannels(claimedPayload),
          ]),
        ],
      };
      const error = [row.notification_error, FINAL_NOTIFICATION_UNKNOWN_ERROR]
        .filter(Boolean)
        .join('; ');
      const result = db
        .prepare(
          `UPDATE task_runs
           SET notification_status = ?, notification_error = ?,
               notification_summary = ?, notification_payload = ?,
               notification_attempt = ?, notification_available_at = ?,
               notification_lease_owner = NULL,
               notification_lease_expires_at = NULL,
               notification_lease_payload = NULL,
               notification_generation = notification_generation + 1,
               updated_at = ?
           WHERE id = ? AND notification_lease_owner = ?
             AND notification_lease_token = ?
             AND notification_lease_expires_at <= ?
             AND notification_generation = ?
             AND (
               status NOT IN ('cancelled','missed')
               OR (? = 1 AND status = 'cancelled')
             )`,
        )
        .run(
          notificationStatusForSummary(summary),
          error,
          JSON.stringify(summary),
          remainingPayload ? JSON.stringify(remainingPayload) : null,
          remainingPayload ? 0 : row.notification_attempt,
          remainingPayload
            ? (row.notification_available_at ??
                new Date(Date.now() + 1_000).toISOString())
            : null,
          now,
          row.id,
          row.notification_lease_owner,
          row.notification_lease_token,
          now,
          row.notification_generation,
          ownsCancelledGroupWorkspaceRun ? 1 : 0,
        );
      if (result.changes === 1) {
        settleDiscardedGroupWorkspaceResults(row.id, claimedPayload);
      }
      changed += result.changes;
    }
    return changed;
  })();
}

/** Extend one notification delivery lease without changing its fencing token. */
export function renewTaskRunNotificationLease(
  claim: ClaimedTaskRunNotification,
  leaseMs: number,
): boolean {
  const db = getDatabase();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs SET notification_lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND notification_payload IS NOT NULL
         AND notification_lease_owner = ? AND notification_lease_token = ?
         AND notification_lease_expires_at > ?`,
    )
    .run(expiresAt, nowIso, claim.runId, claim.owner, claim.token, nowIso);
  if (result.changes === 1) claim.expiresAt = expiresAt;
  return result.changes === 1;
}

export function completeTaskRunNotificationAttempt(
  claim: ClaimedTaskRunNotification,
  receipt: TaskRunNotificationReceipt,
  retryPayload?: TaskRunNotificationPayload,
): boolean {
  const db = getDatabase();
  const now = new Date();
  const nowIso = now.toISOString();
  const workerRetryable =
    (receipt.status === 'failed' || receipt.status === 'partial_failed') &&
    claim.attempt < MAX_TASK_NOTIFICATION_ATTEMPTS &&
    !!retryPayload;
  const delayMs = Math.min(60_000, 1_000 * 2 ** Math.max(0, claim.attempt - 1));
  const workerAvailableAt = workerRetryable
    ? new Date(now.getTime() + delayMs).toISOString()
    : null;
  const ownsCancelledGroupWorkspaceRun =
    notificationPayloadOwnsCancelledGroupWorkspaceRun(
      claim.payload,
      claim.runId,
    );
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT status, notification_status, notification_error,
                notification_summary, notification_payload,
                notification_attempt, notification_available_at,
                notification_lease_owner, notification_lease_token,
                notification_lease_expires_at, notification_generation
         FROM task_runs WHERE id = ?`,
      )
      .get(claim.runId) as
      | Pick<
          TaskRunRow,
          | 'status'
          | 'notification_status'
          | 'notification_error'
          | 'notification_summary'
          | 'notification_payload'
          | 'notification_attempt'
          | 'notification_available_at'
          | 'notification_lease_owner'
          | 'notification_lease_token'
          | 'notification_lease_expires_at'
          | 'notification_generation'
        >
      | undefined;
    if (
      !row ||
      (row.status === 'cancelled' && !ownsCancelledGroupWorkspaceRun) ||
      row.status === 'missed' ||
      row.notification_lease_owner !== claim.owner ||
      row.notification_lease_token !== claim.token ||
      !row.notification_lease_expires_at ||
      row.notification_lease_expires_at <= nowIso
    ) {
      return false;
    }

    let currentPayload: TaskRunNotificationPayload | null = null;
    let currentSummary: TaskRunNotificationSummary | null = null;
    try {
      currentPayload = row.notification_payload
        ? (JSON.parse(row.notification_payload) as TaskRunNotificationPayload)
        : null;
      currentSummary = row.notification_summary
        ? (JSON.parse(row.notification_summary) as TaskRunNotificationSummary)
        : null;
    } catch {
      return false;
    }

    const concurrentWrite = row.notification_generation !== claim.generation;
    const latePayload = concurrentWrite
      ? subtractTaskRunNotificationPayload(currentPayload, claim.payload)
      : null;
    const cancelledAuthoritative =
      row.status === 'cancelled' && ownsCancelledGroupWorkspaceRun;
    const nextPayload = cancelledAuthoritative
      ? workerRetryable
        ? cancelledGroupWorkspaceRetryPayload(retryPayload, claim.runId)
        : null
      : mergeTaskRunNotificationPayloads(
          latePayload,
          workerRetryable ? retryPayload : undefined,
        );

    // A final-attempt crash is terminal historical evidence: later work may
    // succeed, but it cannot retroactively prove that unknown delivery A did
    // not happen. Preserve that audit receipt while settling fresh batch B.
    const claimedSummaryIsHistoricalSuccess =
      !!claim.notificationSummary &&
      claim.notificationSummary.failed === 0 &&
      (claim.notificationStatus === 'pending' ||
        claim.notificationError === PENDING_NOTIFICATION_RETRY_ERROR);
    let nextReceipt =
      currentSummary &&
      row.notification_error?.includes(FINAL_NOTIFICATION_UNKNOWN_ERROR)
        ? mergeTaskRunNotificationReceipts(
            row.notification_status,
            currentSummary,
            row.notification_error,
            receipt,
          )
        : claimedSummaryIsHistoricalSuccess && claim.notificationSummary
          ? mergeTaskRunNotificationReceipts(
              notificationStatusForSummary(claim.notificationSummary),
              claim.notificationSummary,
              null,
              receipt,
            )
          : receipt;
    if (concurrentWrite) {
      const lateSummary = subtractNotificationSummary(
        currentSummary,
        claim.notificationSummary,
        latePayload,
      );
      if (
        lateSummary.attempted > 0 ||
        lateSummary.succeeded > 0 ||
        lateSummary.failed > 0
      ) {
        nextReceipt = mergeTaskRunNotificationReceipts(
          nextReceipt.status,
          nextReceipt.summary,
          nextReceipt.error ?? null,
          {
            status:
              lateSummary.failed === 0
                ? lateSummary.attempted === 0
                  ? 'skipped'
                  : 'success'
                : lateSummary.succeeded > 0
                  ? 'partial_failed'
                  : 'failed',
            summary: lateSummary,
            error: subtractNotificationError(
              row.notification_error,
              claim.notificationError,
            ),
          },
        );
      }
    }
    nextReceipt = keepRetryWorkNonSuccessful(nextReceipt, nextPayload);

    const availableCandidates = [
      latePayload ? row.notification_available_at : null,
      workerRetryable ? workerAvailableAt : null,
    ].filter((value): value is string => !!value);
    const nextAvailableAt = nextPayload
      ? (availableCandidates.sort()[0] ??
        new Date(now.getTime() + 1_000).toISOString())
      : null;
    // The late payload was appended after this claim began and has not itself
    // consumed an attempt. Reset the shared batch counter so its next claim is
    // attempt 1 (and the merged batch receives a complete retry budget).
    const nextAttempt =
      latePayload && !cancelledAuthoritative ? 0 : row.notification_attempt;
    const result = db
      .prepare(
        `UPDATE task_runs
         SET notification_status = ?, notification_error = ?,
             notification_summary = ?, notification_payload = ?,
             notification_attempt = ?, notification_available_at = ?,
             notification_lease_owner = NULL,
             notification_lease_expires_at = NULL,
             notification_lease_payload = NULL,
             notification_generation = notification_generation + 1,
             updated_at = ?
         WHERE id = ? AND notification_lease_owner = ?
           AND notification_lease_token = ?
           AND notification_lease_expires_at > ?
           AND notification_generation = ?
           AND (
             status NOT IN ('cancelled','missed')
             OR (? = 1 AND status = 'cancelled')
           )`,
      )
      .run(
        nextReceipt.status,
        nextReceipt.error ?? null,
        JSON.stringify(nextReceipt.summary),
        nextPayload ? JSON.stringify(nextPayload) : null,
        nextAttempt,
        nextAvailableAt,
        nowIso,
        claim.runId,
        claim.owner,
        claim.token,
        nowIso,
        row.notification_generation,
        ownsCancelledGroupWorkspaceRun ? 1 : 0,
      );
    const discardedPayload =
      !workerRetryable &&
      (receipt.status === 'failed' || receipt.status === 'partial_failed')
        ? (retryPayload ?? claim.payload)
        : null;
    if (result.changes === 1 && discardedPayload) {
      settleDiscardedGroupWorkspaceResults(claim.runId, discardedPayload);
    }
    return result.changes === 1;
  })();
}
