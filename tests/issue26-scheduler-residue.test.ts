/**
 * ISSUE-26：调度器旧收尾残留删除后的契约与行为锚点。
 *
 * 1. 源码契约：V2 下恒早退的 `finalizeRecurringRun` / `safeComputeNextRun` /
 *    `preserveDefinitionCursor` / `activeDurableTaskIds` / `pendingManualTaskIds` /
 *    `isTaskReserved` 不再出现；`updateTaskAfterRun` / `pauseTaskAfterRun` 一并删除。
 * 2. 保留行为：损坏 schedule 到期的周期任务由 `materializeDueOccurrences` 记为
 *    `missed` 并置 `paused`（不会静默完成）；`completeTaskRun` 仍写
 *    `last_run` / `last_result` 并把 `once + next_run IS NULL` 置 `completed`。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue26-scheduler-'));
const storeDir = path.join(tmpDir, 'db');

vi.mock(import('../src/config.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  DATA_DIR: tmpDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmpDir, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { startSchedulerLoop, stopSchedulerLoop } =
  await import('../src/task-scheduler.js');

beforeAll(() => db.initDatabase());
afterAll(async () => {
  await stopSchedulerLoop();
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createTask(id: string, overrides: Record<string, unknown> = {}) {
  db.createTask({
    id,
    group_folder: 'workspace',
    chat_jid: 'web:workspace',
    prompt: 'status',
    schedule_type: 'cron',
    schedule_value: '0 * * * *',
    context_mode: 'isolated',
    execution_type: 'agent',
    execution_mode: 'container',
    script_command: null,
    next_run: new Date(Date.now() + 3_600_000).toISOString(),
    status: 'active',
    created_at: new Date().toISOString(),
    notify_channels: null,
    ...overrides,
  } as Parameters<typeof db.createTask>[0]);
  return db.getTaskById(id)!;
}

describe('ISSUE-26 删除契约', () => {
  test('调度器不再包含旧 finalize 链与无写入方的预留集合', () => {
    const source = read('src/task-scheduler.ts');
    for (const symbol of [
      'finalizeRecurringRun',
      'safeComputeNextRun',
      'preserveDefinitionCursor',
      'activeDurableTaskIds',
      'pendingManualTaskIds',
      'isTaskReserved',
    ]) {
      expect(source, symbol).not.toContain(symbol);
    }
  });

  test('db.ts/tasks.ts 删除 updateTaskAfterRun / pauseTaskAfterRun，任务入口保留', () => {
    const source = read('src/db.ts');
    // THESIS-32 把任务域搬到 src/db/tasks.ts，源码断言随之覆盖两份实现文件。
    const taskSource = read('src/db/tasks.ts');
    for (const symbol of ['updateTaskAfterRun', 'pauseTaskAfterRun']) {
      expect(source, symbol).not.toContain(symbol);
      expect(taskSource, symbol).not.toContain(symbol);
    }
    expect(taskSource).toContain('export function createTask(');
    expect(taskSource).toContain('export function completeTaskRun(');
  });
});

describe('ISSUE-26 保留的 V2 行为', () => {
  test('completeTaskRun 写 last_run/last_result 并把 once 任务置 completed', () => {
    const id = 'once-completion';
    createTask(id, {
      schedule_type: 'once',
      schedule_value: '2020-01-01T00:00:00',
      next_run: null,
    });
    const task = db.getTaskById(id)!;
    const created = db.createTaskRun({ task, triggerType: 'manual' });
    expect(created.created).toBe(true);
    const claim = db.claimNextTaskRun('issue26-worker', 60_000);
    expect(claim?.id).toBe(created.run.id);
    expect(
      db.markTaskRunExecutionStarted(
        claim!.id,
        claim!.lease_owner,
        claim!.lease_token,
      ),
    ).toBe(true);
    expect(
      db.completeTaskRun(claim!.id, claim!.lease_owner, claim!.lease_token, {
        status: 'success',
        result: 'ran ok',
      }),
    ).toBe(true);

    const after = db.getTaskById(id)!;
    expect(after.status).toBe('completed');
    expect(after.last_run).toBeTruthy();
    expect(after.last_result).toBe('ran ok');
  });

  test('损坏 schedule 到期的周期任务记为 missed 并暂停，不会静默完成', () => {
    const overdue = new Date(Date.now() - 60_000).toISOString();
    createTask('corrupt-schedule', {
      schedule_type: 'cron',
      schedule_value: 'not a cron expression',
      next_run: overdue,
    });

    startSchedulerLoop({
      registeredGroups: () => ({}),
      getSessions: () => ({}),
      queue: { isShuttingDown: () => false },
      onProcess: vi.fn(),
      sendMessage: vi.fn(),
      assistantName: 'CKQClaw',
    } as never);

    const task = db.getTaskById('corrupt-schedule')!;
    expect(task.status).toBe('paused');
    expect(task.next_run).toBeNull();

    const runs = db.getTaskRunsForTask('corrupt-schedule', 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: 'missed',
      trigger_type: 'backfill',
      scheduled_for: overdue,
    });
    expect(runs[0].error).toContain('Invalid schedule');
  });
});
