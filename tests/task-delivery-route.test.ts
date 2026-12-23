import { beforeEach, describe, expect, test, vi } from 'vitest';

const createTask = vi.hoisted(() => vi.fn());
const owner = 'feishu:owner-dm#account:bot-a';

vi.mock('../src/db.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  createTask,
  getAllTasks: () => [],
  getActiveAccount: () => ({ id: 'owner' }),
  getSessionChannelOwner: () => owner,
  getHomeGroup: () => undefined,
}));
vi.mock('../src/task-scheduler.js', () => ({
  computeNextRunForSchedule: () => '2030-01-01T00:00:00.000Z',
  computeNextRunForTaskResume: () => '2030-01-01T00:00:00.000Z',
  getRunningTaskIds: () => [],
  notifyTaskSchedulerChanged: vi.fn(),
}));

const { processTaskIpcImpl } = await import('../src/ipc/task-dispatch.js');
const { activeChannelOutboxScopes } = await import('../src/host-state.js');
const { channelTurnScope } = await import('../src/channel-turn-registry.js');

const group = 'feishu:group-a#account:bot-a';
const topic = `${group}#thread:t1#root:r1`;
const row = {
  name: 'main',
  folder: 'main',
  added_at: '',
  executionMode: 'host',
};

async function schedule(targetJid: string, inputTurnId?: string) {
  const results: Array<Record<string, unknown>> = [];
  await processTaskIpcImpl({
    data: {
      requestId: 'r1',
      type: 'schedule_task',
      schedule_type: 'cron',
      schedule_value: '0 9 * * *',
      prompt: 'p',
      targetJid,
      inputTurnId,
    },
    sourceGroup: 'main',
    isHome: true,
    tasksDir: '/unused',
    ipcAgentId: null,
    ipcTaskId: null,
    getRegisteredGroups: () => ({
      'web:main': { ...row, is_home: true },
      [group]: row,
    }),
    writeTaskResult: (_d: string, _t: string, _r: unknown, payload: any) => {
      results.push(payload);
    },
    SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
    isAdminHostOnlyPolicyActive: () => false,
  } as never);
  expect(results[0]).toMatchObject({ success: true });
  return createTask.mock.calls[0][0];
}

beforeEach(() => createTask.mockClear());

describe('ISSUE-48: a task reports to the chat it was created in', () => {
  test('created in a group topic while a private chat owns the session', async () => {
    activeChannelOutboxScopes.bind(channelTurnScope('main'), {
      provider: 'feishu',
      accountId: 'bot-a',
      sourceJid: topic,
      chatId: 'group-a',
      rootId: 'r1',
      threadId: 't1',
      turnRunId: 'run',
      inputTurnId: 'input-topic',
      owner: 'owner',
    });
    expect(await schedule(topic, 'input-topic')).toMatchObject({
      chat_jid: group,
      delivery_route_jid: topic,
    });
  });

  test('created from Web it still reports to the session owner', async () => {
    expect(await schedule('web:main', 'input-web')).toMatchObject({
      chat_jid: 'web:main',
      delivery_route_jid: owner,
    });
  });
});
