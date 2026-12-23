import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

// ISSUE-42：飞书 Inbox 重试不得改写已记录的追问投递状态，也不得重复投递。
// 走真实的飞书入库管道、真实 DB 与真实的 handleIncomingFollowUp。

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-retry-followup-'));

const controls = vi.hoisted(() => ({
  dispatchers: [] as Array<Record<string, (data: any) => Promise<unknown>>>,
  send: vi.fn(),
  react: vi.fn(),
}));

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  STORE_DIR: path.join(tmpDir, 'db'),
  GROUPS_DIR: path.join(tmpDir, 'groups'),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  AppType: { SelfBuild: 'SelfBuild' },
  LoggerLevel: { info: 'info' },
  Client: class {
    request = vi.fn().mockResolvedValue({ bot: { open_id: 'ou_bot' } });
    im = {
      v1: {
        chat: {
          list: vi.fn().mockResolvedValue({ data: { items: [] } }),
        },
        message: {
          list: vi.fn().mockResolvedValue({ data: { items: [] } }),
          get: vi.fn().mockResolvedValue({ data: { items: [] } }),
          create: controls.send,
          reply: controls.send,
        },
        messageReaction: {
          create: controls.react,
          delete: vi.fn().mockResolvedValue({ code: 0 }),
        },
      },
    };
  },
  EventDispatcher: class {
    private readonly handlers: Record<string, (data: any) => Promise<unknown>> =
      {};
    constructor() {
      controls.dispatchers.push(this.handlers);
    }
    register(input: Record<string, (data: any) => Promise<unknown>>) {
      Object.assign(this.handlers, input);
      return this;
    }
  },
  WSClient: class {
    async start() {}
    async close() {}
  },
}));

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'groups'), { recursive: true });

const db = await import('../src/db.js');
const { createFeishuConnection } = await import('../src/feishu.js');
const { setImCallbacksHost } = await import('../src/im-callbacks/host.js');
const { handleIncomingFollowUp } = await import('../src/im-callbacks/gates.js');

const { recordChannelInbox } =
  await import('../src/channel-reliability-store.js');

const TARGET = 'web:retry-followup';
let activeRun: string | null;
const promote = vi.fn(() => ({ ok: true }));
const connections: Array<{ stop(): Promise<void> }> = [];

beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup(TARGET, {
    name: 'Retry Follow-up',
    folder: 'retry-followup',
    added_at: new Date().toISOString(),
  });
  setImCallbacksHost({
    queue: { getActiveQueryId: () => activeRun },
    promoteFollowUp: promote,
  } as any);
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  activeRun = 'run-1';
  promote.mockClear();
  controls.dispatchers.length = 0;
  controls.react.mockReset().mockResolvedValue({
    code: 0,
    data: { reaction_id: 'reaction_1' },
  });
  controls.send.mockReset().mockResolvedValue({
    code: 0,
    data: { message_id: 'om_card' },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(connections.splice(0).map((c) => c.stop()));
});

async function deliver(
  messageId: string,
  text: string,
  onFollowUpMessage = handleIncomingFollowUp,
) {
  const notified = vi.fn();
  const connection = createFeishuConnection({
    appId: 'app_retry',
    appSecret: 'secret',
    channelAccountId: `account-${messageId}`,
  });
  await connection.connect({
    onReady: vi.fn(),
    resolveEffectiveChatJid: (jid) => ({
      effectiveJid: TARGET,
      agentId: 'agent-1',
      sourceJid: jid,
    }),
    onAgentMessage: notified,
    onFollowUpMessage,
  });
  connections.push(connection);
  vi.useFakeTimers();
  await controls.dispatchers[0]!['im.message.receive_v1']!({
    message: {
      chat_id: 'ou_user',
      message_id: messageId,
      create_time: String(Date.now()),
      message_type: 'text',
      content: JSON.stringify({ text }),
      chat_type: 'p2p',
    },
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
  });
  return {
    notified,
    clearAck: () => connection.clearAckReaction('ou_user', messageId),
    retry: async () => {
      await vi.advanceTimersByTimeAsync(5_100);
      expect(
        recordChannelInbox({
          provider: 'feishu',
          accountId: `account-${messageId}`,
          externalMessageId: messageId,
          sourceJid: 'feishu:ou_user',
          chatId: 'ou_user',
          status: 'queued',
        }).item,
      ).toMatchObject({ status: 'processed', attempt: 2 });
    },
  };
}

const status = (id: string) => db.getFollowUpDeliveryStatus(TARGET, id);
const cardSends = () =>
  controls.send.mock.calls.filter(
    ([request]) => request.data.msg_type === 'interactive',
  ).length;
const failCardOnce = () =>
  controls.send.mockRejectedValueOnce(new Error('card send failed'));

/** 记录追问状态之后才抛错，模拟后续步骤失败。 */
function failAfterRecordingOnce() {
  return vi.fn(handleIncomingFollowUp).mockImplementationOnce((input) => {
    handleIncomingFollowUp(input);
    throw new Error('later step failed');
  });
}

describe('Feishu intake retry keeps follow-up delivery state', () => {
  test('still queued: keeps run id and edit, and resends the failed card', async () => {
    failCardOnce();
    const { retry } = await deliver('om_queued', 'original');
    db.updateQueuedFollowUpContent(TARGET, 'om_queued', 'edited');
    activeRun = 'run-2';

    await retry();

    expect(db.getQueuedFollowUp(TARGET, 'om_queued')).toMatchObject({
      content: 'edited',
      delivery_mode: 'queue',
      delivery_run_id: 'run-1',
    });
    expect(cardSends()).toBe(2);
    expect(controls.send.mock.calls.at(-1)![0].data.content).toContain(
      'edited',
    );
  });

  test('already delivered: stays released and gets no new card', async () => {
    failCardOnce();
    const { retry, notified, clearAck } = await deliver(
      'om_released',
      'follow up',
    );
    await clearAck();
    const reactions = controls.react.mock.calls.length;
    db.releaseQueuedFollowUp(TARGET, 'om_released', 'run-1');
    activeRun = 'run-2';
    const before = cardSends();

    await retry();

    expect(status('om_released')).toBe('released');
    expect(cardSends()).toBe(before);
    expect(notified).not.toHaveBeenCalled();
    expect(controls.react).toHaveBeenCalledTimes(reactions);
  });

  test('cancelled: stays cancelled after the run has ended', async () => {
    failCardOnce();
    const { retry, notified } = await deliver('om_cancelled', 'never mind');
    db.cancelQueuedFollowUp(TARGET, 'om_cancelled');
    activeRun = null;

    await retry();

    expect(status('om_cancelled')).toBe('cancelled');
    expect(notified).not.toHaveBeenCalled();
  });

  test('steer: delivered message is not steered or dispatched again', async () => {
    const onFollowUp = failAfterRecordingOnce();
    const { retry, notified } = await deliver(
      'om_steer',
      '/steer change course',
      onFollowUp,
    );
    expect(promote).toHaveBeenCalledTimes(1);
    db.releaseQueuedFollowUp(TARGET, 'om_steer', 'run-1');

    await retry();

    expect(status('om_steer')).toBe('released');
    expect(promote).toHaveBeenCalledTimes(1);
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    expect(notified).not.toHaveBeenCalled();
  });

  test('failure before any state was recorded is processed normally on retry', async () => {
    const onFollowUp = vi
      .fn(handleIncomingFollowUp)
      .mockImplementationOnce(() => {
        throw new Error('failed before recording');
      });
    const { retry } = await deliver('om_first', 'hello', onFollowUp);
    expect(status('om_first')).toBeNull();

    await retry();

    expect(status('om_first')).toBe('queued');
    expect(cardSends()).toBe(1);
  });
});
