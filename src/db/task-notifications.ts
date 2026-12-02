/**
 * 任务运行通知领域访问器：通知载荷/收据类型、收据写入与最终化。
 *
 * 从 `src/db/tasks.ts` 原样搬出（SLIM-06a）。连接由 `src/db.ts` 经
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
export const FINAL_NOTIFICATION_UNKNOWN_ERROR =
  'Final notification attempt expired; delivery outcome is unknown';
export const PENDING_NOTIFICATION_RETRY_ERROR =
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

export function cancelledGroupWorkspaceRetryPayload(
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
export function settleDiscardedGroupWorkspaceResults(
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
export function subtractTaskRunNotificationPayload(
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

export function notificationPayloadChannels(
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

export function subtractNotificationSummary(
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

export function subtractNotificationError(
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

export function notificationStatusForSummary(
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

export function mergeTaskRunNotificationReceipts(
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

export function keepRetryWorkNonSuccessful(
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
