/**
 * ISSUE-62：电脑睡眠后调度器先于心跳醒来，不能把本进程仍在跑的运行判为失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-sleep-lease-'));
const store = path.join(root, 'db');
fs.mkdirSync(store, { recursive: true });

vi.mock(import('../src/config.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  DATA_DIR: root,
  STORE_DIR: store,
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const script = vi.hoisted(() => ({
  finish: undefined as ((result: unknown) => void) | undefined,
}));
vi.mock('../src/script-runner.js', () => ({
  runScript: () => new Promise((resolve) => (script.finish = resolve)),
}));

const db = await import('../src/db.js');
const { startSchedulerLoop, stopSchedulerLoop, notifyTaskSchedulerChanged } =
  await import('../src/task-scheduler.js');

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'owner',
    username: 'owner',
    password_hash: 'x',
    display_name: 'owner',
    role: 'admin',
    status: 'active',
    created_at: now,
    updated_at: now,
  });
});
afterAll(async () => {
  await stopSchedulerLoop({ drainMs: 100 });
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

function createScriptTask(id: string, next_run: string | null) {
  db.createTask({
    id,
    group_folder: 'workspace',
    chat_jid: 'web:workspace',
    prompt: '',
    schedule_type: 'cron',
    schedule_value: '0 * * * *',
    context_mode: 'isolated',
    execution_type: 'script',
    execution_mode: 'host',
    script_command: 'echo ok',
    next_run,
    status: 'active',
    created_at: new Date().toISOString(),
    notify_channels: null,
  });
  return db.getTaskById(id)!;
}

test('醒来后自己的运行续期并正常结束，别的进程留下的过期运行照旧判失败', async () => {
  // 上一个进程崩溃时留下的运行。
  const orphan = createScriptTask('orphan', null);
  db.createTaskRun({ task: orphan, triggerType: 'manual' });
  const dead = db.claimNextTaskRun('previous-process', 60_000)!;
  db.markTaskRunExecutionStarted(dead.id, 'previous-process', dead.lease_token);
  db.renewTaskRunLease(dead.id, 'previous-process', dead.lease_token, -1_000);

  db.createTaskRun({
    task: createScriptTask('mine', null),
    triggerType: 'manual',
  });
  startSchedulerLoop({
    registeredGroups: () => ({
      'web:workspace': {
        name: 'Workspace',
        folder: 'workspace',
        added_at: new Date().toISOString(),
        executionMode: 'host',
      },
    }),
    getSessions: () => ({}),
    queue: { isShuttingDown: () => false },
    onProcess: vi.fn(),
    sendMessage: vi.fn(async () => undefined),
    assistantName: 'CKQClaw',
  } as never);
  expect(db.getTaskRunById(dead.id)!.status).toBe('failed');
  const run = db.getTaskRunsForTask('mine', 1)[0];
  expect(run.status).toBe('running');

  // 睡眠期间租约过期，唤醒后调度器先跑，心跳定时器还没轮到。
  db.renewTaskRunLease(run.id, run.lease_owner!, run.lease_token, -1_000);
  notifyTaskSchedulerChanged();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(db.getTaskRunById(run.id)!.status).toBe('running');

  script.finish!({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 1 });
  await vi.waitFor(() =>
    expect(db.getTaskRunById(run.id)!.status).toBe('success'),
  );
});
