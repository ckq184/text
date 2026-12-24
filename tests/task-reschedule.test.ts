/**
 * ISSUE-61：任务改时间、恢复之后的下次运行时间。真实数据库、网页路由和 Agent 的 IPC 处理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-reschedule-'));
const store = path.join(root, 'db');
fs.mkdirSync(store, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  DATA_DIR: root,
  STORE_DIR: store,
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/web.js', () => ({ getWebDeps: () => null }));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  authMiddleware: async (c: any, next: any) => {
    c.set('user', { id: 'alice', username: 'alice', status: 'active' });
    return next();
  },
}));

const db = await import('../src/db.js');
const tasksRoutes = (await import('../src/routes/tasks.js')).default;
const { processIpcTaskOps } = await import('../src/ipc/task-ops.js');

const JID = 'web:reschedule';
const group = {
  name: 'Reschedule',
  folder: 'reschedule',
  added_at: new Date().toISOString(),
  executionMode: 'container' as const,
  created_by: 'alice',
  is_home: false,
};

beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup(JID, group);
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const HOUR = 3_600_000;

function createTask(
  id: string,
  overrides: Partial<Parameters<typeof db.createTask>[0]>,
): void {
  db.createTask({
    id,
    group_folder: group.folder,
    chat_jid: JID,
    prompt: `prompt for ${id}`,
    schedule_type: 'once',
    schedule_value: at(-HOUR),
    context_mode: 'isolated',
    execution_type: 'agent',
    execution_mode: 'container',
    script_command: null,
    next_run: null,
    status: 'completed',
    created_at: new Date().toISOString(),
    notify_channels: null,
    ...overrides,
  });
}

async function patch(id: string, body: Record<string, unknown>) {
  const res = await tasksRoutes.request(`/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...body,
      expected_revision: db.getTaskById(id)!.revision,
    }),
  });
  return res.status;
}

async function ipc(type: string, id: string, data: Record<string, unknown>) {
  let result: Record<string, unknown> = {};
  await processIpcTaskOps({
    data: {
      type,
      taskId: id,
      requestId: 'r1',
      expectedRevision: db.getTaskById(id)!.revision,
      ...data,
    },
    sourceGroup: group.folder,
    isHome: true,
    tasksDir: root,
    ipcAgentId: null,
    writeTaskResult: (
      _dir: string,
      _type: string,
      _id: unknown,
      payload: any,
    ) => (result = payload),
    getRegisteredGroups: () => ({ [JID]: group }),
    ipcActorCanAccessGroupJid: () => true,
    ipcActorCanManageTask: () => true,
    isAdminHostOnlyPolicyActive: () => false,
    SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]{1,128}$/,
  } as never);
  return result;
}

describe('改一个已完成的一次性任务', () => {
  test('网页改成未来时间后重新启用', async () => {
    createTask('web-revive', {});
    const next = at(HOUR);

    expect(await patch('web-revive', { schedule_value: next })).toBe(200);
    expect(db.getTaskById('web-revive')).toMatchObject({
      status: 'active',
      next_run: next,
    });
  });

  test('网页改成过去时间被拒绝', async () => {
    createTask('web-past', {});

    expect(await patch('web-past', { schedule_value: at(-60_000) })).toBe(400);
    expect(db.getTaskById('web-past')).toMatchObject({
      status: 'completed',
      next_run: null,
    });
  });

  test('网页明确传 paused 时保持暂停', async () => {
    createTask('web-paused', {});

    expect(
      await patch('web-paused', { schedule_value: at(HOUR), status: 'paused' }),
    ).toBe(200);
    expect(db.getTaskById('web-paused')!.status).toBe('paused');
  });

  test('Agent 用旧时间更新被拒绝', async () => {
    const old = at(-HOUR);
    createTask('ipc-old', { schedule_value: old });

    const result = await ipc('update_task', 'ipc-old', {
      prompt: 'new prompt',
      schedule_type: 'once',
      schedule_value: old,
    });
    expect(result.success).toBe(false);
    expect(db.getTaskById('ipc-old')).toMatchObject({
      status: 'completed',
      next_run: null,
    });
  });

  test('Agent 改成未来时间后重新启用', async () => {
    createTask('ipc-revive', {});
    const next = at(HOUR);

    const result = await ipc('update_task', 'ipc-revive', {
      schedule_value: next,
    });
    expect(result.success).toBe(true);
    expect(db.getTaskById('ipc-revive')).toMatchObject({
      status: 'active',
      next_run: next,
    });
  });
});

describe('恢复暂停的重复任务', () => {
  const resumers = {
    网页: (id: string) => patch(id, { status: 'active' }),
    Agent: (id: string) => ipc('resume_task', id, {}),
  };
  for (const [who, resume] of Object.entries(resumers)) {
    const paused = (id: string, next_run: string) =>
      createTask(id, {
        schedule_type: 'interval',
        schedule_value: String(24 * HOUR),
        status: 'paused',
        next_run,
      });

    test(`${who}：下次时间已过就重新计算，不立刻运行`, async () => {
      paused(`stale-${who}`, at(-HOUR));
      await resume(`stale-${who}`);
      const task = db.getTaskById(`stale-${who}`)!;
      expect(task.status).toBe('active');
      expect(Date.parse(task.next_run!)).toBeGreaterThan(Date.now() + HOUR);
    });

    test(`${who}：下次时间还没到就保留`, async () => {
      const soon = at(10 * 60_000);
      paused(`soon-${who}`, soon);
      await resume(`soon-${who}`);
      expect(db.getTaskById(`soon-${who}`)).toMatchObject({
        status: 'active',
        next_run: soon,
      });
    });
  }
});

test('已经卡住的行能走出 duplicate 空转', () => {
  const when = at(-1_000);
  createTask('stuck', {
    schedule_value: when,
    next_run: when,
    status: 'active',
  });
  const occurrence = {
    taskId: 'stuck',
    scheduledFor: when,
    nextRun: null,
    triggerType: 'scheduled' as const,
  };
  db.materializeTaskOccurrence(occurrence);
  // 旧版本的 update_task 会把游标写回已经跑过的时间点。
  db.updateTask('stuck', { status: 'active', next_run: when });

  expect(db.materializeTaskOccurrence(occurrence)?.reason).toBe('duplicate');
  expect(db.getTaskById('stuck')).toMatchObject({
    status: 'completed',
    next_run: null,
  });
  expect(db.getTaskRunsForTask('stuck', 10)).toHaveLength(1);
});
