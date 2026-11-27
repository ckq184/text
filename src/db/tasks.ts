/**
 * 定时任务领域访问器：任务定义 / 任务运行 / 运行通知 / 运行日志。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-32）。本模块不打开连接：`initDatabase()`
 * 在任务相关 schema 迁移完成后调用 `bindTasksDatabase()` 注入连接与
 * messages 域依赖，`closeDatabase()` 用 `null` 解绑。`src/db.ts` 是唯一对外
 * 入口，生产代码不得直接导入本模块。
 */
import crypto from 'crypto';

import Database from '../sqlite-compat.js';
import {
  ClaimedTaskRun,
  MessageFinalizationReason,
  MessageSourceKind,
  ScheduledTask,
  TaskRun,
  TaskRunDefinitionSnapshot,
  TaskRunLog,
  TaskRunNotificationStatus,
  TaskRunNotificationSummary,
  TaskRunStatus,
  TaskRunTrigger,
} from '../types.js';
import { toUtf8String, toUtf8StringOrNull } from './shared.js';

type DbHandle = InstanceType<typeof Database>;

let db: DbHandle;
let helpers: TaskStoreDependencies;

/**
 * messages 域依赖（THESIS-32 D3）。任务域需要写 canonical 消息，但反向
 * `import` `src/db.js` 会形成运行时环，也会被测试里的
 * `vi.mock('../src/db.js')` 连同任务访问器一起替换；改由 `initDatabase()`
 * 注入真实实现。
 */
export interface TaskStoreDependencies {
  ensureChatExists(chatJid: string): void;
  storeMessageDirect: typeof import('../db.js').storeMessageDirect;
}

/**
 * Bind the live connection for the task domain. `initDatabase()` calls this
 * once the task schema is at head; `closeDatabase()` unbinds with `null`.
 */
export function bindTasksDatabase(
  database: DbHandle | null,
  dependencies?: TaskStoreDependencies,
): void {
  db = database as DbHandle;
  helpers = dependencies as TaskStoreDependencies;
}

type CreateTaskInput = Omit<
  ScheduledTask,
  'last_run' | 'last_result' | 'revision' | 'updated_at' | 'deleted_at'
> &
  Partial<Pick<ScheduledTask, 'revision' | 'updated_at' | 'deleted_at'>>;

export function createTask(task: CreateTaskInput): void {
  const updatedAt = task.updated_at ?? task.created_at;
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, execution_type, script_command, execution_mode, next_run, status, created_at, created_by, notify_channels, revision, updated_at, deleted_at, delivery_route_jid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    task.group_folder,
    task.chat_jid,
    toUtf8String(task.prompt, 'scheduled_tasks.prompt'),
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.execution_type || 'agent',
    task.script_command == null
      ? null
      : toUtf8String(task.script_command, 'scheduled_tasks.script_command'),
    task.execution_mode ?? null,
    task.next_run,
    task.status,
    task.created_at,
    task.created_by ?? null,
    task.notify_channels != null ? JSON.stringify(task.notify_channels) : null,
    task.revision ?? 1,
    updatedAt,
    task.deleted_at ?? null,
    // Fall back to chat_jid so a caller that has no concrete route still records
    // an explicit binding rather than leaving execution to re-derive one.
    task.delivery_route_jid ?? task.chat_jid,
  );
}

/** Parse notify_channels from JSON string stored in DB and normalize new fields */
function mapTaskRow(row: unknown): ScheduledTask {
  const r = row as any;
  if (typeof r.notify_channels === 'string') {
    try {
      r.notify_channels = JSON.parse(r.notify_channels);
    } catch {
      r.notify_channels = null;
    }
  } else if (r.notify_channels === undefined) {
    r.notify_channels = null;
  }
  // Normalize new nullable fields
  if (r.execution_mode === undefined) r.execution_mode = null;
  if (r.workspace_jid === undefined) r.workspace_jid = null;
  if (r.workspace_folder === undefined) r.workspace_folder = null;
  if (!Number.isInteger(r.revision) || r.revision < 1) r.revision = 1;
  if (!r.updated_at) r.updated_at = r.created_at;
  if (r.deleted_at === undefined) r.deleted_at = null;
  // Rows written before the column existed behave as if bound to chat_jid,
  // which is the route they actually used.
  if (r.delivery_route_jid === undefined || r.delivery_route_jid === null) {
    r.delivery_route_jid = r.chat_jid ?? null;
  }
  // Defensive: legacy BLOB cells in TEXT-affinity columns come back as Buffer.
  r.prompt = toUtf8String(r.prompt);
  if (r.script_command !== undefined)
    r.script_command = toUtf8StringOrNull(r.script_command);
  return r as ScheduledTask;
}

export function getTaskById(id: string): ScheduledTask | undefined {
  const row = db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id);
  return row ? mapTaskRow(row) : undefined;
}

export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare(
      'SELECT * FROM scheduled_tasks WHERE deleted_at IS NULL ORDER BY created_at DESC',
    )
    .all()
    .map(mapTaskRow);
}

export function getDeletedTasks(): ScheduledTask[] {
  return db
    .prepare(
      'SELECT * FROM scheduled_tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC',
    )
    .all()
    .map(mapTaskRow);
}

interface WorkspaceTaskRebuildPause {
  groupFolder: string;
  tasks: Array<{
    id: string;
    originalStatus: ScheduledTask['status'];
    originalNextRun: string | null;
    preparedRevision: number;
  }>;
  activeRunIds: string[];
}

/**
 * Freeze every runnable task definition before workspace rebuild performs its
 * first await. Completed tasks cannot run, and genuinely parsing tasks must
 * keep their revision so an in-flight parser is not orphaned if rebuild later
 * rolls back. Failure recovery restores changed rows with CAS.
 */
export function pauseWorkspaceTasksForRebuild(
  groupFolder: string,
): WorkspaceTaskRebuildPause {
  return db
    .transaction((): WorkspaceTaskRebuildPause => {
      const tasks = db
        .prepare(
          `SELECT * FROM scheduled_tasks
           WHERE group_folder = ? AND deleted_at IS NULL
           ORDER BY id`,
        )
        .all(groupFolder)
        .map(mapTaskRow);
      const now = new Date().toISOString();
      const pause = db.prepare(
        `UPDATE scheduled_tasks
         SET status = 'parsing', next_run = NULL,
             revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
      );
      const snapshots: WorkspaceTaskRebuildPause['tasks'] = [];
      for (const task of tasks) {
        if (task.status === 'completed' || task.status === 'parsing') continue;
        const result = pause.run(now, task.id, task.revision);
        if (result.changes !== 1) {
          throw new Error(
            `Scheduled task changed while preparing workspace rebuild: ${task.id}`,
          );
        }
        snapshots.push({
          id: task.id,
          originalStatus: task.status,
          originalNextRun: task.next_run,
          preparedRevision: task.revision + 1,
        });
      }
      const activeRunIds = (
        db
          .prepare(
            `SELECT tr.id
             FROM task_runs tr
             JOIN scheduled_tasks st ON st.id = tr.task_id
             WHERE st.group_folder = ?
               AND (
                 tr.status IN ('queued','running','retry_wait')
                 OR (
                   tr.status = 'delivered'
                   AND json_valid(tr.definition_snapshot)
                   AND json_extract(
                     tr.definition_snapshot,
                     '$.context_mode'
                   ) = 'group'
                 )
               )
             ORDER BY tr.created_at, tr.id`,
          )
          .all(groupFolder) as Array<{ id: string }>
      ).map((row) => row.id);
      return { groupFolder, tasks: snapshots, activeRunIds };
    })
    .immediate();
}

/**
 * Best-effort CAS rollback for the preparatory task pause. A concurrent task
 * edit wins rather than being overwritten by rebuild failure recovery.
 */
export function restoreWorkspaceTasksAfterFailedRebuild(
  pause: WorkspaceTaskRebuildPause,
): { restored: string[]; conflicts: string[] } {
  return db
    .transaction(() => {
      const restored: string[] = [];
      const conflicts: string[] = [];
      const now = new Date().toISOString();
      const restore = db.prepare(
        `UPDATE scheduled_tasks
         SET status = ?, next_run = ?, revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
      );
      for (const task of pause.tasks) {
        const result = restore.run(
          task.originalStatus,
          task.originalNextRun,
          now,
          task.id,
          task.preparedRevision,
        );
        if (result.changes === 1) restored.push(task.id);
        else conflicts.push(task.id);
      }
      return { restored, conflicts };
    })
    .immediate();
}

export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      | 'prompt'
      | 'schedule_type'
      | 'schedule_value'
      | 'context_mode'
      | 'execution_type'
      | 'execution_mode'
      | 'script_command'
      | 'next_run'
      | 'status'
      | 'notify_channels'
      | 'chat_jid'
      | 'delivery_route_jid'
      | 'group_folder'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(toUtf8String(updates.prompt, 'scheduled_tasks.prompt'));
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.context_mode !== undefined) {
    fields.push('context_mode = ?');
    values.push(updates.context_mode);
  }
  if (updates.execution_type !== undefined) {
    fields.push('execution_type = ?');
    values.push(updates.execution_type);
  }
  if (updates.execution_mode !== undefined) {
    fields.push('execution_mode = ?');
    values.push(updates.execution_mode);
  }
  if (updates.script_command !== undefined) {
    fields.push('script_command = ?');
    values.push(
      updates.script_command == null
        ? null
        : toUtf8String(
            updates.script_command,
            'scheduled_tasks.script_command',
          ),
    );
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.notify_channels !== undefined) {
    fields.push('notify_channels = ?');
    values.push(
      updates.notify_channels != null
        ? JSON.stringify(updates.notify_channels)
        : null,
    );
  }
  if (updates.chat_jid !== undefined) {
    fields.push('chat_jid = ?');
    values.push(updates.chat_jid);
  }
  if (updates.delivery_route_jid !== undefined) {
    fields.push('delivery_route_jid = ?');
    values.push(updates.delivery_route_jid);
  }
  if (updates.group_folder !== undefined) {
    fields.push('group_folder = ?');
    values.push(updates.group_folder);
  }

  if (fields.length === 0) return;

  fields.push('revision = revision + 1');
  fields.push('updated_at = ?');
  values.push(new Date().toISOString());

  values.push(id);
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ? AND deleted_at IS NULL`,
  ).run(...values);
}

type TaskRevisionMutationResult =
  | { status: 'updated'; task: ScheduledTask }
  | { status: 'conflict'; task: ScheduledTask }
  | { status: 'not_found' };

type TaskSoftDeleteMutationResult =
  | TaskRevisionMutationResult
  | { status: 'active_run'; task: ScheduledTask; run: TaskRun };

type TaskPermanentDeleteMutationResult =
  | { status: 'deleted'; task_ids: string[] }
  | { status: 'conflict'; task: ScheduledTask }
  | { status: 'not_deleted'; task: ScheduledTask }
  | { status: 'active_run'; task: ScheduledTask; run: TaskRun }
  | { status: 'not_found'; task_id: string };

/**
 * Optimistic mutation used by V2 REST/MCP callers. Legacy updateTask remains
 * available while all in-process clients migrate to this contract.
 */
export function updateTaskWithRevision(
  id: string,
  expectedRevision: number,
  updates: Parameters<typeof updateTask>[1],
): TaskRevisionMutationResult {
  const current = getTaskById(id);
  if (!current || current.deleted_at) return { status: 'not_found' };
  if (current.revision !== expectedRevision) {
    return { status: 'conflict', task: current };
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  const pushText = (field: string, value: unknown) => {
    fields.push(`${field} = ?`);
    values.push(value);
  };
  if (updates.prompt !== undefined)
    pushText('prompt', toUtf8String(updates.prompt, 'scheduled_tasks.prompt'));
  if (updates.schedule_type !== undefined)
    pushText('schedule_type', updates.schedule_type);
  if (updates.schedule_value !== undefined)
    pushText('schedule_value', updates.schedule_value);
  if (updates.context_mode !== undefined)
    pushText('context_mode', updates.context_mode);
  if (updates.execution_type !== undefined)
    pushText('execution_type', updates.execution_type);
  if (updates.execution_mode !== undefined)
    pushText('execution_mode', updates.execution_mode);
  if (updates.script_command !== undefined) {
    pushText(
      'script_command',
      updates.script_command == null
        ? null
        : toUtf8String(
            updates.script_command,
            'scheduled_tasks.script_command',
          ),
    );
  }
  if (updates.next_run !== undefined) pushText('next_run', updates.next_run);
  if (updates.status !== undefined) pushText('status', updates.status);
  if (updates.notify_channels !== undefined) {
    pushText(
      'notify_channels',
      updates.notify_channels == null
        ? null
        : JSON.stringify(updates.notify_channels),
    );
  }
  if (updates.chat_jid !== undefined) pushText('chat_jid', updates.chat_jid);
  if (updates.delivery_route_jid !== undefined)
    pushText('delivery_route_jid', updates.delivery_route_jid);
  if (updates.group_folder !== undefined)
    pushText('group_folder', updates.group_folder);

  if (fields.length === 0) return { status: 'updated', task: current };
  fields.push('revision = revision + 1', 'updated_at = ?');
  values.push(new Date().toISOString(), id, expectedRevision);
  const result = db
    .prepare(
      `UPDATE scheduled_tasks SET ${fields.join(', ')}
       WHERE id = ? AND revision = ? AND deleted_at IS NULL`,
    )
    .run(...values);
  const latest = getTaskById(id);
  if (result.changes === 1 && latest)
    return { status: 'updated', task: latest };
  if (!latest || latest.deleted_at) return { status: 'not_found' };
  return { status: 'conflict', task: latest };
}

export function softDeleteTaskWithRevision(
  id: string,
  expectedRevision: number,
): TaskSoftDeleteMutationResult {
  return db
    .transaction((): TaskSoftDeleteMutationResult => {
      const current = getTaskById(id);
      if (!current || current.deleted_at) return { status: 'not_found' };
      if (current.revision !== expectedRevision) {
        return { status: 'conflict', task: current };
      }
      const activeRun = getActiveTaskRunForTask(id);
      if (activeRun) {
        return { status: 'active_run', task: current, run: activeRun };
      }
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `UPDATE scheduled_tasks
           SET deleted_at = ?, status = 'paused', next_run = NULL,
               revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ? AND deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM task_runs
               WHERE task_id = scheduled_tasks.id
                 AND status IN ('queued','running','retry_wait')
             )`,
        )
        .run(now, now, id, expectedRevision);
      const latest = getTaskById(id);
      if (result.changes === 1 && latest) {
        return { status: 'updated', task: latest };
      }
      if (!latest || latest.deleted_at) return { status: 'not_found' };
      const racedRun = getActiveTaskRunForTask(id);
      if (racedRun) {
        return { status: 'active_run', task: latest, run: racedRun };
      }
      return { status: 'conflict', task: latest };
    })
    .immediate();
}

/** Restore only the definition/history; the user must explicitly resume it. */
export function restoreTaskWithRevision(
  id: string,
  expectedRevision: number,
): TaskRevisionMutationResult {
  return db
    .transaction((): TaskRevisionMutationResult => {
      const current = getTaskById(id);
      if (!current) return { status: 'not_found' };
      if (current.revision !== expectedRevision) {
        return { status: 'conflict', task: current };
      }
      if (!current.deleted_at) return { status: 'updated', task: current };
      const now = new Date().toISOString();
      const result = db
        .prepare(
          `UPDATE scheduled_tasks
           SET deleted_at = NULL, status = 'paused', next_run = NULL,
               revision = revision + 1, updated_at = ?
           WHERE id = ? AND revision = ? AND deleted_at IS NOT NULL`,
        )
        .run(now, id, expectedRevision);
      const latest = getTaskById(id);
      if (result.changes === 1 && latest)
        return { status: 'updated', task: latest };
      if (!latest) return { status: 'not_found' };
      return { status: 'conflict', task: latest };
    })
    .immediate();
}

/**
 * Permanently remove soft-deleted task definitions and their run history.
 * The whole batch is atomic: a stale revision, restored task, or active run
 * aborts the operation so "empty recycle bin" cannot silently skip records.
 */
export function permanentlyDeleteTasksWithRevisions(
  tasks: Array<{ id: string; expectedRevision: number }>,
): TaskPermanentDeleteMutationResult {
  return db
    .transaction((): TaskPermanentDeleteMutationResult => {
      const currentTasks: ScheduledTask[] = [];
      for (const requested of tasks) {
        const current = getTaskById(requested.id);
        if (!current) {
          return { status: 'not_found', task_id: requested.id };
        }
        if (current.revision !== requested.expectedRevision) {
          return { status: 'conflict', task: current };
        }
        if (!current.deleted_at) {
          return { status: 'not_deleted', task: current };
        }
        const activeRun = getActiveTaskRunForTask(requested.id);
        if (activeRun) {
          return { status: 'active_run', task: current, run: activeRun };
        }
        currentTasks.push(current);
      }

      const deleteRunLogs = db.prepare(
        'DELETE FROM task_run_logs WHERE task_id = ?',
      );
      const deleteRuns = db.prepare('DELETE FROM task_runs WHERE task_id = ?');
      const deleteDefinition = db.prepare(
        `DELETE FROM scheduled_tasks
         WHERE id = ? AND revision = ? AND deleted_at IS NOT NULL`,
      );
      for (const task of currentTasks) {
        deleteRunLogs.run(task.id);
        deleteRuns.run(task.id);
        const result = deleteDefinition.run(task.id, task.revision);
        if (result.changes !== 1) {
          throw new Error(
            `Failed to permanently delete task ${task.id} after validation`,
          );
        }
      }

      return {
        status: 'deleted',
        task_ids: currentTasks.map((task) => task.id),
      };
    })
    .immediate();
}

/** V2 ignores the legacy definition-level lease; ownership lives on task_runs. */
export function getDueTaskDefinitionsV2(limit = 100): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `SELECT * FROM scheduled_tasks
       WHERE status = 'active' AND deleted_at IS NULL
         AND next_run IS NOT NULL AND next_run <= ?
       ORDER BY next_run LIMIT ?`,
    )
    .all(now, limit)
    .map(mapTaskRow);
}

interface TaskRunRow {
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

function taskDefinitionSnapshot(
  task: ScheduledTask,
): TaskRunDefinitionSnapshot {
  return {
    prompt: task.prompt,
    group_folder: task.group_folder,
    chat_jid: task.chat_jid,
    delivery_route_jid: task.delivery_route_jid ?? task.chat_jid,
    context_mode: task.context_mode,
    execution_type: task.execution_type,
    execution_mode: task.execution_mode ?? null,
    script_command: task.script_command,
    notify_channels: task.notify_channels ?? null,
  };
}

function mapTaskRunRow(row: TaskRunRow): TaskRun {
  let snapshot: TaskRunDefinitionSnapshot;
  try {
    snapshot = JSON.parse(row.definition_snapshot) as TaskRunDefinitionSnapshot;
    if (snapshot.delivery_route_jid === undefined) {
      snapshot.delivery_route_jid = snapshot.chat_jid || null;
    }
  } catch {
    snapshot = {
      prompt: '',
      group_folder: '',
      chat_jid: '',
      delivery_route_jid: null,
      context_mode: 'isolated',
      execution_type: 'agent',
      execution_mode: null,
      script_command: null,
      notify_channels: null,
    };
  }
  let notificationSummary: TaskRunNotificationSummary | null = null;
  if (row.notification_summary) {
    try {
      notificationSummary = JSON.parse(
        row.notification_summary,
      ) as TaskRunNotificationSummary;
    } catch {
      notificationSummary = null;
    }
  }
  return {
    ...row,
    definition_snapshot: snapshot,
    notification_summary: notificationSummary,
  };
}

function insertTaskRunRow(
  task: ScheduledTask,
  input: {
    id: string;
    occurrenceKey: string;
    triggerType: TaskRunTrigger;
    idempotencyKey: string | null;
    scheduledFor: string;
    status: 'queued' | 'missed';
    availableAt: string;
    result?: string | null;
    error?: string | null;
  },
): void {
  const now = new Date().toISOString();
  const terminal = input.status === 'missed' ? now : null;
  db.prepare(
    `INSERT INTO task_runs (
       id, task_id, occurrence_key, trigger_type, idempotency_key,
       scheduled_for, definition_revision, definition_snapshot, status,
       attempt, available_at, lease_owner, lease_token, lease_expires_at,
       started_at, completed_at, created_at, updated_at, duration_ms,
       result, error, notification_status, notification_error,
       notification_summary, notification_payload, notification_attempt,
       notification_available_at, notification_lease_owner,
       notification_lease_token, notification_lease_expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, 0, NULL,
               NULL, ?, ?, ?, 0, ?, ?, ?, NULL,
               NULL, NULL, 0, NULL, NULL, 0, NULL)`,
  ).run(
    input.id,
    task.id,
    input.occurrenceKey,
    input.triggerType,
    input.idempotencyKey,
    input.scheduledFor,
    task.revision,
    JSON.stringify(taskDefinitionSnapshot(task)),
    input.status,
    input.availableAt,
    terminal,
    now,
    now,
    input.result ?? null,
    input.error ?? null,
    input.status === 'missed' ? 'skipped' : 'pending',
  );
}

interface CreateTaskRunInput {
  task: ScheduledTask;
  triggerType: TaskRunTrigger;
  scheduledFor?: string;
  idempotencyKey?: string | null;
  availableAt?: string;
}

interface CreateTaskRunResult {
  created: boolean;
  reason?: 'duplicate' | 'active_conflict';
  run: TaskRun;
}

/**
 * Create a manual occurrence. Scheduled/backfill occurrences should normally
 * use materializeTaskOccurrence so cursor advancement is atomic with creation.
 */
export function createTaskRun(input: CreateTaskRunInput): CreateTaskRunResult {
  const task = input.task;
  if (task.deleted_at)
    throw new Error('Cannot create a run for a deleted task');
  const scheduledFor = input.scheduledFor ?? new Date().toISOString();
  const idempotencyKey = input.idempotencyKey?.trim() || null;
  const id = crypto.randomUUID();
  const occurrenceKey =
    input.triggerType === 'manual'
      ? `${task.id}:manual:${idempotencyKey ?? id}`
      : `${task.id}:${scheduledFor}`;
  const availableAt = input.availableAt ?? new Date().toISOString();

  return db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM task_runs WHERE occurrence_key = ?')
      .get(occurrenceKey) as TaskRunRow | undefined;
    if (existing) {
      return {
        created: false,
        reason: 'duplicate' as const,
        run: mapTaskRunRow(existing),
      };
    }
    if (idempotencyKey) {
      const idempotent = db
        .prepare(
          'SELECT * FROM task_runs WHERE task_id = ? AND idempotency_key = ?',
        )
        .get(task.id, idempotencyKey) as TaskRunRow | undefined;
      if (idempotent) {
        return {
          created: false,
          reason: 'duplicate' as const,
          run: mapTaskRunRow(idempotent),
        };
      }
    }
    const active = db
      .prepare(
        `SELECT * FROM task_runs
         WHERE task_id = ? AND status IN ('queued','running','retry_wait')
         ORDER BY created_at LIMIT 1`,
      )
      .get(task.id) as TaskRunRow | undefined;
    if (active) {
      return {
        created: false,
        reason: 'active_conflict' as const,
        run: mapTaskRunRow(active),
      };
    }
    insertTaskRunRow(task, {
      id,
      occurrenceKey,
      triggerType: input.triggerType,
      idempotencyKey,
      scheduledFor,
      status: 'queued',
      availableAt,
    });
    return {
      created: true,
      run: getTaskRunById(id)!,
    };
  })();
}

interface MaterializeTaskOccurrenceInput {
  taskId: string;
  scheduledFor: string;
  nextRun: string | null;
  triggerType: 'scheduled' | 'backfill';
  /** Intentionally skipped occurrences are persisted as terminal missed rows. */
  missedReason?: string;
}

/**
 * Atomically materialize one due occurrence and advance its definition cursor.
 * A still-active previous occurrence never overlaps: this occurrence is
 * recorded as missed and the schedule continues.
 */
export function materializeTaskOccurrence(
  input: MaterializeTaskOccurrenceInput,
): CreateTaskRunResult | undefined {
  return db.transaction(() => {
    const row = db
      .prepare(
        `SELECT * FROM scheduled_tasks
         WHERE id = ? AND deleted_at IS NULL AND status = 'active'
           AND next_run = ?`,
      )
      .get(input.taskId, input.scheduledFor);
    if (!row) return undefined;
    const task = mapTaskRow(row);
    const occurrenceKey = `${task.id}:${input.scheduledFor}`;
    const existing = db
      .prepare('SELECT * FROM task_runs WHERE occurrence_key = ?')
      .get(occurrenceKey) as TaskRunRow | undefined;
    if (existing) {
      return {
        created: false,
        reason: 'duplicate' as const,
        run: mapTaskRunRow(existing),
      };
    }
    const active = db
      .prepare(
        `SELECT * FROM task_runs
         WHERE task_id = ? AND status IN ('queued','running','retry_wait')
         ORDER BY created_at LIMIT 1`,
      )
      .get(task.id) as TaskRunRow | undefined;
    const missedReason =
      input.missedReason ??
      (active
        ? `Skipped: previous occurrence ${active.id} is still active`
        : null);
    const status = missedReason ? 'missed' : 'queued';
    const runId = crypto.randomUUID();
    insertTaskRunRow(task, {
      id: runId,
      occurrenceKey,
      triggerType: input.triggerType,
      idempotencyKey: null,
      scheduledFor: input.scheduledFor,
      status,
      availableAt: new Date().toISOString(),
      error: missedReason,
    });
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE scheduled_tasks
       SET next_run = ?, updated_at = ?
       WHERE id = ? AND next_run = ? AND deleted_at IS NULL`,
    ).run(input.nextRun, now, task.id, input.scheduledFor);
    if (
      status === 'missed' &&
      task.schedule_type === 'once' &&
      input.nextRun === null
    ) {
      db.prepare(
        `UPDATE scheduled_tasks SET status = 'completed', updated_at = ?
         WHERE id = ? AND status = 'active' AND next_run IS NULL`,
      ).run(now, task.id);
    }
    return { created: true, run: getTaskRunById(runId)! };
  })();
}

/** Stamp an Agent-declared continuation request; the first request wins. */
export function recordTaskRunContinuationRequest(
  id: string,
  reason: string,
  nextStep: string | null,
): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs
       SET continuation_state = 'requested', continuation_reason = ?,
           continuation_next_step = ?, updated_at = ?
       WHERE id = ? AND continuation_state IS NULL`,
    )
    .run(reason, nextStep, now, id);
  return result.changes === 1;
}

export function getTaskRunsPendingContinuation(): TaskRun[] {
  return (
    db
      .prepare(
        `SELECT * FROM task_runs WHERE continuation_state = 'requested'
         ORDER BY created_at LIMIT 50`,
      )
      .all() as TaskRunRow[]
  ).map(mapTaskRunRow);
}

interface CreateContinuationTaskRunInput {
  parentRun: TaskRun;
  task: ScheduledTask;
  reason: string;
  nextStep: string | null;
  count: number;
  availableAt: string;
}

interface CreateContinuationTaskRunResult {
  created: boolean;
  reason?: 'duplicate' | 'active_conflict';
  run?: TaskRun;
}

/**
 * Atomically spawn the follow-up run for one requested continuation and
 * settle the parent to `continued`. Continuation occurrences never advance
 * the task definition cursor, so missed/backfill semantics stay untouched.
 */
export function createContinuationTaskRun(
  input: CreateContinuationTaskRunInput,
): CreateContinuationTaskRunResult {
  const now = new Date().toISOString();
  const occurrenceKey = `${input.task.id}:continuation:${input.parentRun.id}`;
  return db.transaction(() => {
    const current = db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(input.parentRun.id) as TaskRunRow | undefined;
    if (
      !current ||
      current.continuation_state !== 'requested' ||
      current.status !== 'success'
    ) {
      return { created: false, reason: 'duplicate' as const };
    }
    const existing = db
      .prepare('SELECT * FROM task_runs WHERE occurrence_key = ?')
      .get(occurrenceKey) as TaskRunRow | undefined;
    if (existing) {
      // Crash replay: the child already exists; finish settling the parent.
      db.prepare(
        `UPDATE task_runs SET continuation_state = 'continued',
             continuation_child_run_id = ?, updated_at = ?
         WHERE id = ? AND continuation_state = 'requested'`,
      ).run(existing.id, now, input.parentRun.id);
      return {
        created: false,
        reason: 'duplicate' as const,
        run: mapTaskRunRow(existing),
      };
    }
    // A live run for the same task supersedes the whole chain; the sweep
    // then abandons the request instead of racing the occurrence fence.
    const active = db
      .prepare(
        `SELECT id FROM task_runs
         WHERE task_id = ? AND status IN ('queued','running','retry_wait')
           AND id != ?
         LIMIT 1`,
      )
      .get(input.task.id, input.parentRun.id) as TaskRunRow | undefined;
    if (active) {
      return { created: false, reason: 'active_conflict' as const };
    }
    const runId = crypto.randomUUID();
    insertTaskRunRow(input.task, {
      id: runId,
      occurrenceKey,
      triggerType: 'continuation',
      idempotencyKey: null,
      scheduledFor: now,
      status: 'queued',
      availableAt: input.availableAt,
    });
    db.prepare(
      `UPDATE task_runs
       SET continuation_count = ?, continuation_reason = ?,
           continuation_next_step = ?, trigger_type = 'continuation'
       WHERE id = ?`,
    ).run(input.count, input.reason, input.nextStep, runId);
    db.prepare(
      `UPDATE task_runs SET continuation_state = 'continued',
           continuation_child_run_id = ?, updated_at = ?
       WHERE id = ? AND continuation_state = 'requested'`,
    ).run(runId, now, input.parentRun.id);
    // A once task is 'completed' by the time this runs (completeTaskRun
    // flips it when the parent finishes), but markTaskRunExecutionStarted's
    // fence only admits active/paused tasks — revive it for the child run.
    // The chain end re-completes it through the same flip.
    db.prepare(
      `UPDATE scheduled_tasks SET status = 'active', updated_at = ?
       WHERE id = ? AND status = 'completed'`,
    ).run(now, input.task.id);
    return { created: true, run: getTaskRunById(runId)! };
  })();
}

/**
 * Escalate a budget-exhausted request to `needs_human`. Only a settled
 * (`requested`) successful run may flip, so the decision is exactly-once.
 */
export function settleTaskRunNeedsHuman(id: string): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs
       SET status = 'needs_human', continuation_state = 'needs_human',
           updated_at = ?
       WHERE id = ? AND continuation_state = 'requested'
         AND status = 'success'`,
    )
    .run(now, id);
  return result.changes === 1;
}

/** Close a request the sweep cannot honor (failed run, dead task, superseded). */
export function settleTaskRunContinuationAbandoned(id: string): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs SET continuation_state = 'abandoned', updated_at = ?
       WHERE id = ? AND continuation_state = 'requested'`,
    )
    .run(now, id);
  return result.changes === 1;
}

export function getTaskRunById(id: string): TaskRun | undefined {
  const row = db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id) as
    | TaskRunRow
    | undefined;
  return row ? mapTaskRunRow(row) : undefined;
}

export function getActiveTaskRunForTask(taskId: string): TaskRun | undefined {
  const row = db
    .prepare(
      `SELECT * FROM task_runs
       WHERE task_id = ?
         AND (
           status IN ('queued','running','retry_wait')
           OR (
             status = 'delivered'
             AND json_valid(definition_snapshot)
             AND json_extract(definition_snapshot, '$.context_mode') = 'group'
           )
         )
       ORDER BY
         CASE WHEN status IN ('queued','running','retry_wait') THEN 0 ELSE 1 END,
         created_at
       LIMIT 1`,
    )
    .get(taskId) as TaskRunRow | undefined;
  return row ? mapTaskRunRow(row) : undefined;
}

export function getTaskRunsForTask(taskId: string, limit = 20): TaskRun[] {
  return (
    db
      .prepare(
        `SELECT * FROM task_runs WHERE task_id = ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(taskId, limit) as TaskRunRow[]
  ).map(mapTaskRunRow);
}

export function getTaskRunsByStatus(
  statuses: TaskRunStatus[],
  limit = 100,
): TaskRun[] {
  if (statuses.length === 0) return [];
  const placeholders = statuses.map(() => '?').join(',');
  return (
    db
      .prepare(
        `SELECT * FROM task_runs WHERE status IN (${placeholders})
         ORDER BY available_at, created_at LIMIT ?`,
      )
      .all(...statuses, limit) as TaskRunRow[]
  ).map(mapTaskRunRow);
}

export function claimNextTaskRun(
  owner: string,
  leaseMs: number,
): ClaimedTaskRun | undefined {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  return db.transaction(() => {
    const candidate = db
      .prepare(
        `SELECT * FROM task_runs
         WHERE (
           status IN ('queued','retry_wait') AND available_at <= ?
         ) OR (
           status = 'running' AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= ? AND started_at IS NULL
         )
         ORDER BY available_at, scheduled_for, created_at LIMIT 1`,
      )
      .get(nowIso, nowIso) as TaskRunRow | undefined;
    if (!candidate) return undefined;
    const nextToken = candidate.lease_token + 1;
    const result = db
      .prepare(
        `UPDATE task_runs
         SET status = 'running', lease_owner = ?, lease_token = ?,
             lease_expires_at = ?, attempt = attempt + 1,
             updated_at = ?
         WHERE id = ? AND (
           (status IN ('queued','retry_wait') AND available_at <= ?)
           OR (status = 'running' AND lease_expires_at IS NOT NULL
               AND lease_expires_at <= ? AND started_at IS NULL)
         )`,
      )
      .run(owner, nextToken, expiresAt, nowIso, candidate.id, nowIso, nowIso);
    if (result.changes !== 1) return undefined;
    return getTaskRunById(candidate.id) as ClaimedTaskRun;
  })();
}

/** Mark the irreversible execution boundary before invoking Agent/script/group. */
export function markTaskRunExecutionStarted(
  id: string,
  owner: string,
  token: number,
): boolean {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs SET started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE id = ? AND status = 'running' AND lease_owner = ?
         AND lease_token = ? AND lease_expires_at > ?
         AND EXISTS (
           SELECT 1 FROM scheduled_tasks
           WHERE scheduled_tasks.id = task_runs.task_id
             AND scheduled_tasks.deleted_at IS NULL
             AND scheduled_tasks.status IN ('active','paused')
         )`,
    )
    .run(now, now, id, owner, token, now);
  return result.changes === 1;
}

/**
 * A process crash after execution started is not known-safe to replay. Record
 * it as interrupted instead of blindly repeating possible external effects.
 */
export function failExpiredStartedTaskRuns(): number {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const expired = db
      .prepare(
        `SELECT id, task_id FROM task_runs
         WHERE status = 'running' AND started_at IS NOT NULL
           AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
      )
      .all(now) as Array<{ id: string; task_id: string }>;
    if (expired.length === 0) return 0;
    const failOne = db.prepare(
      `UPDATE task_runs
       SET status = 'failed', completed_at = ?, updated_at = ?,
           error = COALESCE(error, 'Process stopped after execution began; not retried to avoid duplicate side effects'),
           notification_status = CASE
             WHEN notification_status = 'pending'
                  AND notification_payload IS NULL THEN 'skipped'
             ELSE notification_status
           END,
           notification_lease_owner = NULL,
           notification_lease_expires_at = NULL,
           notification_lease_payload = NULL,
           lease_owner = NULL, lease_expires_at = NULL,
           lease_token = lease_token + 1
       WHERE id = ? AND status = 'running' AND started_at IS NOT NULL
         AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?`,
    );
    let changed = 0;
    const taskIdSet = new Set<string>();
    for (const run of expired) {
      const result = failOne.run(now, now, run.id, now);
      if (result.changes === 1) {
        changed++;
        taskIdSet.add(run.task_id);
      }
    }
    const taskIds = [...taskIdSet];
    if (taskIds.length === 0) return 0;
    const taskPlaceholders = taskIds.map(() => '?').join(',');
    db.prepare(
      `UPDATE scheduled_tasks SET status = 'completed', updated_at = ?
       WHERE id IN (${taskPlaceholders}) AND schedule_type = 'once'
         AND next_run IS NULL AND status IN ('active','paused')`,
    ).run(now, ...taskIds);
    return changed;
  })();
}

/**
 * Lease expiry decides who may *take over*, never who may *commit*.
 *
 * `renew`/`release`/`complete` fence on `lease_owner` + `lease_token` only. A
 * worker whose lease lapsed while nobody claimed it still owns its result and
 * can settle it; the moment another owner claims the row the token advances and
 * every write from the old worker is rejected. Gating these writes on
 * `lease_expires_at > now` as well produced the opposite failure: a run that had
 * actually finished — possibly after already sending its output to the user —
 * could not be committed, stayed `running`, and was later marked `failed` by
 * `failExpiredStartedTaskRuns`. Because started runs are deliberately
 * at-most-once, that lost the execution outright and raised a false failure
 * alert.
 *
 * Every takeover path (`claimNextTaskRun`, `cancelTaskRun`,
 * `failExpiredStartedTaskRuns`) increments `lease_token`, so dropping the time
 * condition does not open a double-write window.
 */
export function renewTaskRunLease(
  id: string,
  owner: string,
  token: number,
  leaseMs: number,
): boolean {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
  const result = db
    .prepare(
      `UPDATE task_runs SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running' AND lease_owner = ?
         AND lease_token = ?`,
    )
    .run(expiresAt, nowIso, id, owner, token);
  return result.changes === 1;
}

/**
 * `attempt` is incremented by `claimNextTaskRun`, so it counts claims. A
 * release that is not the run's own fault must give that budget back, otherwise
 * process shutdown burns the pre-execution retry allowance: five ordinary
 * restarts would permanently fail an occurrence that never executed once.
 * Mirrors the reference runtime's `incrementFailure=false` release.
 */
export function releaseTaskRunForRetry(
  id: string,
  owner: string,
  token: number,
  availableAt: string,
  error: string,
  options: { countsAsAttempt?: boolean } = {},
): boolean {
  const now = new Date().toISOString();
  const attemptExpr =
    options.countsAsAttempt === false ? 'MAX(0, attempt - 1)' : 'attempt';
  const result = db
    .prepare(
      `UPDATE task_runs
       SET status = 'retry_wait', available_at = ?, error = ?,
           attempt = ${attemptExpr},
           lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ? AND status = 'running' AND lease_owner = ?
         AND lease_token = ?`,
    )
    .run(availableAt, error, now, id, owner, token);
  return result.changes === 1;
}

interface CompleteTaskRunInput {
  status: Extract<
    TaskRunStatus,
    'success' | 'failed' | 'cancelled' | 'delivered'
  >;
  result?: string | null;
  error?: string | null;
  notificationStatus?: TaskRunNotificationStatus;
  notificationError?: string | null;
}

export function completeTaskRun(
  id: string,
  owner: string,
  token: number,
  input: CompleteTaskRunInput,
): boolean {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const current = db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(id) as TaskRunRow | undefined;
    // Fencing is owner+token only; see renewTaskRunLease for why an expired
    // but unclaimed lease must still be able to settle its own result.
    if (
      !current ||
      current.status !== 'running' ||
      current.lease_owner !== owner ||
      current.lease_token !== token
    ) {
      return false;
    }
    const startedAt = current.started_at
      ? new Date(current.started_at).getTime()
      : new Date(current.created_at).getTime();
    const durationMs = Math.max(0, Date.now() - startedAt);
    // IPC delivery can finish before the Agent process exits. Do not replace a
    // real receipt with the isolated-run fallback `pending` value.
    const requestedNotificationStatus =
      input.notificationStatus ?? current.notification_status;
    const effectiveNotificationStatus = current.notification_payload
      ? requestedNotificationStatus === 'success' ||
        requestedNotificationStatus === 'skipped'
        ? current.notification_status === 'pending'
          ? 'failed'
          : current.notification_status
        : requestedNotificationStatus === 'pending' &&
            current.notification_status !== 'pending'
          ? current.notification_status
          : requestedNotificationStatus
      : requestedNotificationStatus === 'pending' &&
          current.notification_status !== 'pending'
        ? current.notification_status
        : requestedNotificationStatus;
    const effectiveNotificationError =
      effectiveNotificationStatus === current.notification_status &&
      current.notification_status !== 'pending'
        ? current.notification_error
        : (input.notificationError ?? null);
    const changed = db
      .prepare(
        `UPDATE task_runs
         SET status = ?, result = ?, error = ?, notification_status = ?,
             notification_error = ?, duration_ms = ?, completed_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?
           AND lease_token = ?`,
      )
      .run(
        input.status,
        input.result ?? null,
        input.error ?? null,
        effectiveNotificationStatus,
        effectiveNotificationError,
        durationMs,
        now,
        now,
        id,
        owner,
        token,
      );
    if (changed.changes !== 1) return false;
    const summary = input.error
      ? `Error: ${input.error}`
      : input.result?.slice(0, 200) ||
        (input.status === 'delivered' ? 'Delivered' : 'Completed');
    db.prepare(
      `UPDATE scheduled_tasks
       SET last_run = ?, last_result = ?,
           status = CASE
             WHEN schedule_type = 'once' AND next_run IS NULL THEN 'completed'
             ELSE status
           END,
           updated_at = ?
       WHERE id = ?`,
    ).run(now, summary, now, current.task_id);
    return true;
  })();
}

/**
 * Atomically terminalize one fenced isolated execution and enqueue its
 * canonical Web workspace result.
 *
 * The Agent may already have performed arbitrary tool side effects by this
 * point, so persisting the execution terminal separately from the Web repair
 * intent would create an avoidable replay window. The notification worker
 * performs only the idempotent workspace projection; it never reruns Agent
 * work or interprets Agent-owned tools such as feishu-cli.
 */
export function completeIsolatedTaskRunWithWorkspaceResultIntent(input: {
  runId: string;
  taskId: string;
  leaseOwner: string;
  leaseToken: number;
  status: 'success' | 'failed';
  result?: string | null;
  error?: string | null;
  payload: TaskRunTextNotificationPayload;
}): boolean {
  if (
    input.payload.kind !== 'workspace_result' ||
    input.payload.groupRunId ||
    input.payload.groupTaskId ||
    input.payload.options?.sourceKind !== 'scheduled_task_result' ||
    input.payload.options.messageId !== `scheduled-task-result:${input.runId}`
  ) {
    return false;
  }

  const now = new Date();
  const nowIso = now.toISOString();
  return db.transaction(() => {
    const current = db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(input.runId) as TaskRunRow | undefined;
    if (
      !current ||
      current.task_id !== input.taskId ||
      current.status !== 'running' ||
      current.lease_owner !== input.leaseOwner ||
      current.lease_token !== input.leaseToken
    ) {
      return false;
    }

    let currentPayload: TaskRunNotificationPayload | null = null;
    let currentSummary: TaskRunNotificationSummary = {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      failed_channels: [],
    };
    try {
      currentPayload = current.notification_payload
        ? (JSON.parse(
            current.notification_payload,
          ) as TaskRunNotificationPayload)
        : null;
      currentSummary = current.notification_summary
        ? (JSON.parse(
            current.notification_summary,
          ) as TaskRunNotificationSummary)
        : currentSummary;
    } catch {
      return false;
    }

    const mergedPayload = mergeTaskRunNotificationPayloads(
      currentPayload,
      input.payload,
    );
    if (!mergedPayload) return false;
    const notificationStatus: TaskRunNotificationStatus =
      current.notification_status === 'failed' ||
      current.notification_status === 'partial_failed'
        ? current.notification_status
        : 'pending';
    const startedAt = current.started_at
      ? new Date(current.started_at).getTime()
      : new Date(current.created_at).getTime();
    const durationMs = Math.max(0, now.getTime() - startedAt);
    const availableAt =
      current.notification_available_at &&
      current.notification_available_at < nowIso
        ? current.notification_available_at
        : nowIso;
    const changed = db
      .prepare(
        `UPDATE task_runs
         SET status = ?, result = ?, error = ?,
             notification_status = ?, notification_error = ?,
             notification_summary = ?, notification_payload = ?,
             notification_attempt = CASE
               WHEN notification_lease_owner IS NULL THEN 0
               ELSE notification_attempt
             END,
             notification_available_at = ?,
             notification_generation = notification_generation + 1,
             duration_ms = ?, completed_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND task_id = ? AND status = 'running'
           AND lease_owner = ? AND lease_token = ?`,
      )
      .run(
        input.status,
        input.result ?? null,
        input.error ?? null,
        notificationStatus,
        current.notification_error,
        JSON.stringify(currentSummary),
        JSON.stringify(mergedPayload),
        availableAt,
        durationMs,
        nowIso,
        nowIso,
        input.runId,
        input.taskId,
        input.leaseOwner,
        input.leaseToken,
      );
    if (changed.changes !== 1) return false;

    const summary = input.error
      ? `Error: ${input.error}`
      : input.result?.slice(0, 200) || 'Completed';
    db.prepare(
      `UPDATE scheduled_tasks
       SET last_run = ?, last_result = ?,
           status = CASE
             WHEN schedule_type = 'once' AND next_run IS NULL THEN 'completed'
             ELSE status
           END,
           updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, summary, nowIso, input.taskId);
    return true;
  })();
}

interface StoreScheduledGroupPromptInput {
  runId: string;
  taskId: string;
  leaseOwner: string;
  leaseToken: number;
  messageId: string;
  chatJid: string;
  senderId: string;
  senderName: string;
  text: string;
  queuedResult: string;
}

/**
 * Atomically cross the group-mode execution boundary.
 *
 * Persisting the prompt and releasing the run lease in separate transactions
 * leaves a crash window where the workspace later executes the prompt while
 * lease recovery marks its run failed. Keeping both writes under one SQLite
 * transaction makes either the prompt+delivered hand-off visible together or
 * neither visible.
 */
export function storeScheduledGroupPromptAndCompleteRun(
  input: StoreScheduledGroupPromptInput,
): string {
  return db.transaction(() => {
    const run = db
      .prepare(
        `SELECT task_id, status, lease_owner, lease_token, started_at, created_at
         FROM task_runs WHERE id = ?`,
      )
      .get(input.runId) as
      | Pick<
          TaskRunRow,
          | 'task_id'
          | 'status'
          | 'lease_owner'
          | 'lease_token'
          | 'started_at'
          | 'created_at'
        >
      | undefined;
    if (!run || run.task_id !== input.taskId) {
      throw new Error(
        `Group task run ${input.runId} does not belong to task ${input.taskId}`,
      );
    }

    helpers.ensureChatExists(input.chatJid);
    const messageId = helpers.storeMessageDirect(
      input.messageId,
      input.chatJid,
      input.senderId,
      input.senderName,
      input.text,
      new Date().toISOString(),
      false,
      {
        meta: {
          sourceKind: 'scheduled_task_prompt',
          taskId: input.taskId,
        },
      },
    );

    const now = new Date().toISOString();
    const startedAt = run.started_at
      ? new Date(run.started_at).getTime()
      : new Date(run.created_at).getTime();
    const durationMs = Math.max(0, Date.now() - startedAt);
    const changed = db
      .prepare(
        `UPDATE task_runs
         SET status = 'delivered', result = ?, error = NULL,
             notification_status = 'skipped', notification_error = NULL,
             duration_ms = ?, completed_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND task_id = ? AND status = 'running'
           AND lease_owner = ? AND lease_token = ?`,
      )
      .run(
        input.queuedResult,
        durationMs,
        now,
        now,
        input.runId,
        input.taskId,
        input.leaseOwner,
        input.leaseToken,
      );
    if (changed.changes !== 1) {
      throw new Error(
        `Group task run ${input.runId} lost its execution fence during prompt delivery`,
      );
    }
    db.prepare(
      `UPDATE scheduled_tasks
       SET last_run = ?, last_result = ?,
           status = CASE
             WHEN schedule_type = 'once' AND next_run IS NULL THEN 'completed'
             ELSE status
           END,
           updated_at = ?
       WHERE id = ?`,
    ).run(now, input.queuedResult.slice(0, 200), now, input.taskId);
    return messageId;
  })();
}

/**
 * Replace a group-mode run's queue acknowledgement with the exact Assistant
 * outcome produced by that scheduler-owned prompt.
 *
 * Group execution crosses an asynchronous workspace queue boundary, so its
 * lease is intentionally released as `delivered` after prompt injection. The
 * stable prompt message id later identifies this exact run. Only that terminal
 * hand-off state may be upgraded; ordinary conversations and another
 * occurrence of the same task cannot overwrite it.
 */
export function finalizeDeliveredGroupTaskRun(
  id: string,
  taskId: string,
  input: {
    status?: 'success' | 'failed' | 'cancelled';
    result?: string | null;
    error?: string | null;
  },
): boolean {
  return db.transaction(() =>
    finalizeDeliveredGroupTaskRunInTransaction(id, taskId, input),
  )();
}

function finalizeDeliveredGroupTaskRunInTransaction(
  id: string,
  taskId: string,
  input: {
    status?: 'success' | 'failed' | 'cancelled';
    result?: string | null;
    error?: string | null;
  },
): boolean {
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

interface ScheduledGroupWorkspaceFinalization {
  runId: string;
  taskId: string;
  status?: 'success' | 'failed' | 'cancelled';
  result?: string | null;
  error?: string | null;
}

interface StoreScheduledGroupWorkspaceResultInput {
  messageId: string;
  chatJid: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: string;
  messageMeta?: {
    turnId?: string;
    sessionId?: string;
    sourceKind?: MessageSourceKind;
    finalizationReason?: MessageFinalizationReason;
  };
  finalizations: ScheduledGroupWorkspaceFinalization[];
}

/**
 * Atomically persist one canonical group result and terminalize every exact
 * scheduler occurrence represented by that result.
 *
 * The WebSocket broadcast deliberately happens at the caller after this
 * transaction commits. A crash before commit leaves both message and runs
 * untouched; a crash after commit leaves a durable message that polling can
 * recover while the stable scheduler prompts are already terminal.
 */
export function storeScheduledGroupWorkspaceResultAndFinalize(
  input: StoreScheduledGroupWorkspaceResultInput,
): string {
  if (input.finalizations.length === 0) {
    throw new Error('Scheduled group workspace result has no run finalization');
  }
  return db.transaction(() => {
    helpers.ensureChatExists(input.chatJid);
    const messageId = helpers.storeMessageDirect(
      input.messageId,
      input.chatJid,
      input.senderId,
      input.senderName,
      input.text,
      input.timestamp,
      true,
      { meta: input.messageMeta },
    );
    for (const finalization of input.finalizations) {
      if (
        !finalizeDeliveredGroupTaskRunInTransaction(
          finalization.runId,
          finalization.taskId,
          {
            status: finalization.status,
            result: finalization.result,
            error: finalization.error,
          },
        )
      ) {
        throw new Error(
          `Group task run ${finalization.runId} could not atomically accept its workspace result`,
        );
      }
    }
    return messageId;
  })();
}

/** Cancellation increments the fencing token so a late worker cannot commit. */
export function cancelTaskRun(
  id: string,
  reason = 'Cancelled by user',
): boolean {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const current = db
      .prepare(
        `SELECT task_id FROM task_runs
         WHERE id = ? AND status IN ('queued','running','retry_wait')`,
      )
      .get(id) as { task_id: string } | undefined;
    if (!current) return false;
    const result = db
      .prepare(
        `UPDATE task_runs
         SET status = 'cancelled', error = ?, completed_at = ?, updated_at = ?,
             notification_status = 'skipped', notification_error = NULL,
             notification_payload = NULL, notification_available_at = NULL,
             notification_lease_owner = NULL,
             notification_lease_expires_at = NULL,
             notification_lease_payload = NULL,
             lease_owner = NULL, lease_expires_at = NULL,
             lease_token = lease_token + 1
         WHERE id = ? AND status IN ('queued','running','retry_wait')`,
      )
      .run(reason, now, now, id);
    if (result.changes !== 1) return false;
    db.prepare(
      `UPDATE scheduled_tasks SET status = 'completed', updated_at = ?
       WHERE id = ? AND schedule_type = 'once' AND next_run IS NULL
         AND status IN ('active','paused')`,
    ).run(now, current.task_id);
    return true;
  })();
}

/**
 * Cancel a group occurrence after its prompt crossed the workspace queue
 * boundary. `delivered` is terminal only for the scheduler worker; the Agent
 * still owes a business result, so user cancellation must remain available.
 *
 * The cancelled business terminal and its canonical Web projection intent are
 * committed together. The notification worker may then idempotently store and
 * broadcast the cancellation result without replaying Agent work.
 */
export function cancelDeliveredGroupTaskRunWithWorkspaceIntent(input: {
  runId: string;
  taskId: string;
  reason: string;
  payload: TaskRunTextNotificationPayload;
}): boolean {
  if (
    input.payload.kind !== 'workspace_result' ||
    input.payload.groupRunId !== input.runId ||
    input.payload.groupTaskId !== input.taskId ||
    input.payload.groupStatus !== 'cancelled' ||
    input.payload.groupResult !== null ||
    input.payload.groupError !== input.reason ||
    input.payload.options?.sourceKind !== 'scheduled_task_result' ||
    input.payload.options.messageId !==
      `scheduled-group-terminal:${input.runId}`
  ) {
    return false;
  }
  const payloadOptions = input.payload.options;

  const now = new Date().toISOString();
  return db.transaction(() => {
    const current = db
      .prepare(
        `SELECT task_id, definition_snapshot
           FROM task_runs
          WHERE id = ? AND task_id = ? AND status = 'delivered'`,
      )
      .get(input.runId, input.taskId) as
      | Pick<TaskRunRow, 'task_id' | 'definition_snapshot'>
      | undefined;
    if (!current) return false;

    let snapshot: TaskRunDefinitionSnapshot;
    try {
      snapshot = JSON.parse(
        current.definition_snapshot,
      ) as TaskRunDefinitionSnapshot;
    } catch {
      return false;
    }
    const deliveryRouteJid = snapshot.delivery_route_jid || snapshot.chat_jid;
    if (
      snapshot.context_mode !== 'group' ||
      input.payload.chatJid !== deliveryRouteJid ||
      payloadOptions.workspaceFolder !== snapshot.group_folder
    ) {
      return false;
    }

    const summary: TaskRunNotificationSummary = {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      failed_channels: [],
    };
    const changed = db
      .prepare(
        `UPDATE task_runs
            SET status = 'cancelled', result = NULL, error = ?,
                completed_at = ?, updated_at = ?,
                duration_ms = CASE
                  WHEN started_at IS NULL THEN duration_ms
                  ELSE MAX(0, CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER))
                END,
                notification_status = 'pending',
                notification_error = NULL,
                notification_summary = ?,
                notification_payload = ?,
                notification_attempt = 0,
                notification_available_at = ?,
                notification_lease_owner = NULL,
                notification_lease_expires_at = NULL,
                notification_lease_payload = NULL,
                notification_generation = notification_generation + 1,
                lease_owner = NULL, lease_expires_at = NULL,
                lease_token = lease_token + 1
          WHERE id = ? AND task_id = ? AND status = 'delivered'`,
      )
      .run(
        input.reason,
        now,
        now,
        now,
        JSON.stringify(summary),
        JSON.stringify(input.payload),
        now,
        input.runId,
        input.taskId,
      );
    if (changed.changes !== 1) return false;

    db.prepare(
      `UPDATE scheduled_tasks SET status = 'completed', updated_at = ?
       WHERE id = ? AND schedule_type = 'once' AND next_run IS NULL
         AND status IN ('active','paused')`,
    ).run(now, input.taskId);
    return true;
  })();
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

const MAX_TASK_NOTIFICATION_ATTEMPTS = 5;
const FINAL_NOTIFICATION_UNKNOWN_ERROR =
  'Final notification attempt expired; delivery outcome is unknown';
const PENDING_NOTIFICATION_RETRY_ERROR =
  'Notification retry work remains pending delivery';

function mergeTaskRunNotificationPayloads(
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

function notificationPayloadOwnsCancelledGroupWorkspaceRun(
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

/** Earliest retry/queued admission or expired running lease. */
export function getNextTaskRunWakeAt(): string | null {
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT MIN(wake_at) AS wake_at FROM (
         SELECT available_at AS wake_at FROM task_runs
           WHERE status IN ('queued','retry_wait')
         UNION ALL
         SELECT lease_expires_at AS wake_at FROM task_runs
           WHERE status = 'running' AND lease_expires_at IS NOT NULL
         UNION ALL
         SELECT notification_available_at AS wake_at FROM task_runs
           WHERE notification_payload IS NOT NULL
             AND notification_attempt < 5
             AND notification_available_at IS NOT NULL
             AND notification_lease_owner IS NULL
             AND status IN ('success','failed','delivered','needs_human')
             AND notification_status IN ('failed','partial_failed','pending')
         UNION ALL
         SELECT notification_lease_expires_at AS wake_at FROM task_runs
           WHERE notification_lease_owner IS NOT NULL
             AND notification_lease_expires_at IS NOT NULL
             AND (notification_attempt < 5 OR notification_lease_expires_at > ?)
       )`,
    )
    .get(now) as { wake_at: string | null };
  const cancelledWorkspaceRows = db
    .prepare(
      `SELECT id, notification_payload, notification_available_at
       FROM task_runs
       WHERE status = 'cancelled'
         AND notification_payload IS NOT NULL
         AND notification_attempt < ?
         AND notification_available_at IS NOT NULL
         AND notification_lease_owner IS NULL
         AND notification_status IN ('failed','partial_failed','pending')`,
    )
    .all(MAX_TASK_NOTIFICATION_ATTEMPTS) as Array<{
    id: string;
    notification_payload: string;
    notification_available_at: string;
  }>;
  let cancelledWakeAt: string | null = null;
  for (const candidate of cancelledWorkspaceRows) {
    try {
      const payload = JSON.parse(
        candidate.notification_payload,
      ) as TaskRunNotificationPayload;
      if (
        !notificationPayloadOwnsCancelledGroupWorkspaceRun(
          payload,
          candidate.id,
        )
      ) {
        continue;
      }
      if (
        !cancelledWakeAt ||
        candidate.notification_available_at < cancelledWakeAt
      ) {
        cancelledWakeAt = candidate.notification_available_at;
      }
    } catch {
      // Invalid cancelled payloads are not scheduler-owned repair work.
    }
  }
  return (
    [row.wake_at, cancelledWakeAt]
      .filter((value): value is string => !!value)
      .sort()[0] ?? null
  );
}

export function getNextScheduledTaskWakeAt(): string | null {
  const row = db
    .prepare(
      `SELECT MIN(next_run) AS wake_at FROM scheduled_tasks
       WHERE status = 'active' AND deleted_at IS NULL AND next_run IS NOT NULL`,
    )
    .get() as { wake_at: string | null };
  return row.wake_at ?? null;
}

export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

export function logTaskRunStart(taskId: string): number {
  const result = db
    .prepare(
      `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, 0, 'running', NULL, NULL)
  `,
    )
    .run(taskId, new Date().toISOString());
  return Number(result.lastInsertRowid);
}

export function updateTaskRunLog(
  id: number,
  updates: {
    duration_ms: number;
    status: 'success' | 'error';
    result: string | null;
    error: string | null;
  },
): void {
  db.prepare(
    `
    UPDATE task_run_logs SET duration_ms = ?, status = ?, result = ?, error = ?
    WHERE id = ?
  `,
  ).run(updates.duration_ms, updates.status, updates.result, updates.error, id);
}

export function cleanupStaleRunningLogs(): number {
  const result = db
    .prepare(
      `
    UPDATE task_run_logs SET status = 'error', error = 'Process crashed before completion'
    WHERE status = 'running'
  `,
    )
    .run();
  return result.changes;
}

export function cleanupOldTaskRunLogs(retentionDays = 30): number {
  const cutoff = new Date(
    Date.now() - retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const result = db
    .prepare(`DELETE FROM task_run_logs WHERE run_at < ?`)
    .run(cutoff);
  const durable = db
    .prepare(
      `DELETE FROM task_runs
       WHERE completed_at IS NOT NULL AND completed_at < ?
         AND status IN ('success','failed','cancelled','missed')`,
    )
    .run(cutoff);
  return result.changes + durable.changes;
}

/**
 * Get task run logs for a specific task, ordered by most recent first.
 */
export function getTaskRunLogs(taskId: string, limit = 20): TaskRunLog[] {
  return db
    .prepare(
      `
    SELECT id, task_id, run_at, duration_ms, status, result, error
    FROM task_run_logs
    WHERE task_id = ?
    ORDER BY run_at DESC
    LIMIT ?
  `,
    )
    .all(taskId, limit) as TaskRunLog[];
}
