/**
 * ISSUE-28：非 Home 来源不能经 IPC 让任务在其他 host 工作区执行。
 * 走 processTaskIpcImpl 全链路（真实 ACL 装配），只替换 db 与调度器。
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const db = vi.hoisted(() => ({
  createTask: vi.fn(),
  getAllTasks: vi.fn(() => []),
  getDeletedTasks: vi.fn(() => []),
  getRegisteredGroup: vi.fn(),
  getTaskById: vi.fn(),
  getTaskRunById: vi.fn(),
  getSessionChannelOwner: vi.fn(),
  getActiveTaskRunForTask: vi.fn(),
  getActiveAccount: vi.fn(() => ({ id: 'owner' })),
  restoreTaskWithRevision: vi.fn(),
  softDeleteTaskWithRevision: vi.fn(),
  updateTask: vi.fn(),
  updateTaskWithRevision: vi.fn(),
  getHomeGroup: vi.fn(() => undefined),
}));
const trigger = vi.hoisted(() => vi.fn(() => ({ success: true })));

vi.mock('../src/db.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  ...db,
}));
vi.mock('../src/task-scheduler.js', () => ({
  computeNextRunForSchedule: () => '2030-01-01T00:00:00.000Z',
  computeNextRunForTaskResume: () => '2030-01-01T00:00:00.000Z',
  getRunningTaskIds: () => [],
  notifyTaskSchedulerChanged: vi.fn(),
}));
vi.mock('../src/web-context.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getWebDeps: () => ({ triggerTaskRun: trigger }),
}));

const skills = vi.hoisted(() => ({
  installSkillForUser: vi.fn(),
  deleteSkillForUser: vi.fn(),
}));
vi.mock('../src/routes/skills.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  ...skills,
}));

vi.mock('../src/ipc/safe-ipc-fs.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  writeIpcResultFile: vi.fn(),
}));

const { processTaskIpcImpl } = await import('../src/ipc/task-dispatch.js');

const row = (folder: string, executionMode: 'host' | 'container') => ({
  name: folder,
  folder,
  added_at: new Date(0).toISOString(),
  executionMode,
});
const groups = {
  'web:main': { ...row('main', 'host'), is_home: true },
  // 同一 host folder 下的 IM 行不带 executionMode（默认值是 container）。
  'feishu:main-chat': row('main', 'container'),
  'web:host-ws': row('host-ws', 'host'),
  'web:box': row('box', 'container'),
  'web:other-box': row('other-box', 'container'),
};

const task = (folder: string) => ({
  id: 't1',
  group_folder: folder,
  chat_jid: `web:${folder}`,
  prompt: 'p',
  schedule_type: 'cron',
  schedule_value: '0 9 * * *',
  status: 'paused',
  execution_type: 'agent',
  execution_mode:
    folder === 'box' || folder === 'other-box' ? 'container' : 'host',
  context_mode: 'isolated',
  revision: 1,
  next_run: null,
  deleted_at: null as string | null,
});

async function run(
  data: Record<string, unknown>,
  source: { sourceGroup: string; isHome: boolean },
) {
  const results: Array<Record<string, unknown>> = [];
  await processTaskIpcImpl({
    data: { requestId: 'r1', ...data },
    ...source,
    tasksDir: '/unused',
    ipcAgentId: null,
    ipcTaskId: null,
    getRegisteredGroups: () => groups,
    writeTaskResult: (_d: string, _t: string, _r: unknown, payload: any) => {
      results.push(payload);
    },
    SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
    isAdminHostOnlyPolicyActive: () => false,
    ipcSkillRegistryDeps: { SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/ },
  } as never);
  return results[0];
}

const container = { sourceGroup: 'box', isHome: false };
const home = { sourceGroup: 'main', isHome: true };
const schedule = (targetJid: string) => ({
  type: 'schedule_task',
  schedule_type: 'cron',
  schedule_value: '0 9 * * *',
  prompt: 'p',
  targetJid,
});

beforeEach(() => {
  vi.clearAllMocks();
  db.updateTaskWithRevision.mockReturnValue({
    status: 'updated',
    task: { revision: 2 },
  });
  db.restoreTaskWithRevision.mockReturnValue({
    status: 'updated',
    task: { revision: 2 },
  });
});

describe('non-Home source and host workspaces', () => {
  test.each(['web:host-ws', 'web:main', 'feishu:main-chat'])(
    'cannot schedule into %s',
    async (jid) => {
      const result = await run(schedule(jid), container);
      expect(result.success).toBe(false);
      expect(db.createTask).not.toHaveBeenCalled();
    },
  );

  test.each(['update_task', 'resume_task', 'run_task_now', 'restore_task'])(
    'cannot %s a task of another host workspace',
    async (type) => {
      db.getTaskById.mockReturnValue({
        ...task('host-ws'),
        deleted_at: type === 'restore_task' ? 'x' : null,
      });
      const result = await run(
        { type, taskId: 't1', expectedRevision: 1, prompt: 'changed' },
        container,
      );
      expect(result.success).toBe(false);
      expect(db.updateTaskWithRevision).not.toHaveBeenCalled();
      expect(db.restoreTaskWithRevision).not.toHaveBeenCalled();
      expect(trigger).not.toHaveBeenCalled();
    },
  );

  test('can still manage its own and other container workspaces', async () => {
    for (const jid of ['web:box', 'web:other-box']) {
      expect((await run(schedule(jid), container)).success).toBe(true);
    }
    db.getTaskById.mockReturnValue(task('box'));
    expect(
      (await run({ type: 'run_task_now', taskId: 't1' }, container)).success,
    ).toBe(true);
  });

  test('a host workspace keeps managing its own tasks', async () => {
    const own = { sourceGroup: 'host-ws', isHome: false };
    expect((await run(schedule('web:host-ws'), own)).success).toBe(true);
  });

  test('Home can still target any host workspace', async () => {
    expect((await run(schedule('web:host-ws'), home)).success).toBe(true);
  });
});

describe('skills are account-wide: only Home may change them (ISSUE-59)', () => {
  test.each([
    { type: 'install_skill', package: 'owner/pkg' },
    { type: 'uninstall_skill', skillId: 'mine' },
  ])('$type from a non-Home source is refused with a reply', async (data) => {
    expect(await run(data, container)).toMatchObject({ success: false });
    expect(skills.installSkillForUser).not.toHaveBeenCalled();
    expect(skills.deleteSkillForUser).not.toHaveBeenCalled();
  });
});
