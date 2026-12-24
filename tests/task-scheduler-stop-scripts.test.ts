/** ISSUE-81：停服时还在运行的脚本任务要被停掉，不能留到重启后跑出第二份。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-stop-scripts-'));
const groups = path.join(root, 'groups');
fs.mkdirSync(path.join(root, 'db'), { recursive: true });

vi.mock(import('../src/config.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: groups,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { startSchedulerLoop, stopSchedulerLoop } =
  await import('../src/task-scheduler.js');

let pid = 0;
afterAll(() => {
  try {
    if (pid) process.kill(-pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('stopping the scheduler', () => {
  test('kills a script still running after the drain wait', async () => {
    db.initDatabase();
    const now = new Date().toISOString();
    db.createInitialAdminUser({
      id: 'owner',
      username: 'owner',
      password_hash: 'x',
      display_name: 'owner',
      role: 'admin',
      status: 'active',
      created_at: now,
      updated_at: now,
    });
    const group = {
      name: 'ws',
      folder: 'ws',
      added_at: now,
      executionMode: 'host' as const,
    };
    db.setRegisteredGroup('web:ws', group);
    db.createTask({
      id: 'long-script',
      group_folder: 'ws',
      chat_jid: 'web:ws',
      prompt: '',
      schedule_type: 'once',
      schedule_value: now,
      context_mode: 'isolated',
      execution_type: 'script',
      execution_mode: 'host',
      script_command: 'echo $$ > pid; sleep 30',
      next_run: new Date(Date.now() - 1_000).toISOString(),
      status: 'active',
      created_at: now,
      notify_channels: null,
    });

    startSchedulerLoop({
      registeredGroups: () => ({ 'web:ws': group }),
      getSessions: () => ({}),
      queue: { isShuttingDown: () => false },
      onProcess: vi.fn(),
      sendMessage: vi.fn(async () => {}),
      assistantName: 'CKQClaw',
    } as never);
    const pidFile = path.join(groups, 'ws', 'pid');
    await vi.waitFor(
      () => {
        pid = Number(fs.readFileSync(pidFile, 'utf8'));
        expect(pid).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );

    await stopSchedulerLoop({ drainMs: 100 });

    expect(() => process.kill(pid, 0)).toThrow();
    expect(db.getTaskRunsForTask('long-script', 1)[0].status).not.toBe(
      'running',
    );
  });
});
