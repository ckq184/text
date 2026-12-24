import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-sleep-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/channel-reliability-store.js');
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { startChannelReliabilityRecoveryLoop } =
  await import('../src/channel-reliability-recovery.js');
const { deliverChannelOutboxItem, DefinitiveChannelDeliveryError } =
  await import('../src/channel-outbox-delivery.js');
const { ChannelPreSendRejection } = await import('../src/channel-errors.js');
const { IMConnectionManager } = await import('../src/im-manager.js');
const { createQQMediaSender } = await import('../src/qq-media.js');
const { createFeishuSender } = await import('../src/feishu-outbound.js');

const route = {
  provider: 'qq',
  accountId: 'a',
  sourceJid: 'qq:group:g1#account:a',
  chatId: 'group:g1',
};
const reconciler = {
  reconcileStreamingCard: async () => ({
    version: 1,
    method: 'cardkit' as const,
  }),
};
let seq = 0;
const startTurn = () =>
  ChannelTurnRuntime.start({ ...route, externalMessageId: `m${seq++}` });
const status = (rt: { runId: string }) =>
  store.getChannelTurnRun(rt.runId)!.status;
/** 睡眠：墙上时钟跳过去，定时器没有走。 */
const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
  db.createChannelAccount({
    id: 'a',
    owner_user_id: 'u1',
    provider: 'qq',
    name: 'bot',
    secret_ref: 's1',
    enabled: true,
  });
  db.setRegisteredGroup(route.sourceJid, {
    name: 'g',
    folder: 'ws',
    added_at: new Date().toISOString(),
    channel_account_id: 'a',
  });
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('computer sleep (ISSUE-66)', () => {
  test('a turn survives sleep even when the reaper ticks before the heartbeat; abandoned turns are still reaped', async () => {
    vi.useFakeTimers();
    const loop = startChannelReliabilityRecoveryLoop(reconciler);
    await vi.advanceTimersByTimeAsync(14_000);
    const live = startTurn();
    const abandoned = startTurn();
    abandoned.dispose();

    sleep(60_000);
    await loop.trigger(); // channel-ready 也会触发一轮
    await vi.advanceTimersByTimeAsync(1_000); // reaper tick, before heartbeat
    expect(status(live)).toBe('running');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status(live)).toBe('running');
    expect(status(abandoned)).toBe('interrupted');
    expect(live.markFinalizing() && live.complete()).toBe(true);
    loop.stop();
  });

  test.each([
    ['a slow upload', undefined, 'delivered'],
    ['a slow refusal', 'refused', 'failed'],
  ])('%s past the outbox lease is still recorded', async (_n, error, want) => {
    vi.useFakeTimers();
    const turn = startTurn();
    const result = await deliverChannelOutboxItem({
      ...route,
      turnRunId: turn.runId,
      ordinal: 0,
      kind: 'file',
      payload: { n: 'a.zip' },
      owner: 'w',
      delivery: {
        mode: 'send',
        send: async () => {
          sleep(62_000);
          if (error) throw new DefinitiveChannelDeliveryError(error);
          return { providerMessageId: 'p1' };
        },
      },
    });
    expect(result.status).toBe(want);
    turn.dispose();
  });
});

describe('brief disconnect (ISSUE-66)', () => {
  let up = false;
  const calls: string[] = [];
  const manager = new IMConnectionManager();

  beforeAll(async () => {
    await manager.connectChannel(
      'qq',
      {
        channelType: 'qq',
        connect: async () => true,
        disconnect: async () => {},
        isConnected: () => up,
        sendMessage: async () => void calls.push('message'),
        sendImage: async () => void calls.push('image'),
        sendFile: async () => void calls.push('file'),
      } as any,
      { onReady() {}, onNewChat() {} },
      'a',
    );
  });

  const sends = {
    message: (jid = route.sourceJid) => manager.sendMessage(jid, 'hi'),
    image: (jid = route.sourceJid) =>
      manager.sendImage(jid, Buffer.from('x'), 'image/png'),
    file: (jid = route.sourceJid) => manager.sendFile(jid, '/x', 'x'),
  };

  test.each(['message', 'image', 'file'] as const)(
    '%s waits for the channel to come back and is sent once, even across a sleep',
    async (kind) => {
      vi.useFakeTimers();
      up = false;
      calls.length = 0;
      const sending = sends[kind]();
      await vi.advanceTimersByTimeAsync(1_000);
      sleep(600_000);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls).toEqual([]);
      up = true;
      await vi.advanceTimersByTimeAsync(1_000);
      await sending;
      expect(calls).toEqual([kind]);
    },
  );

  // 文字回复若记为“没发出”，游标不提交，重启后模型会重跑，所以保持原处理。
  test.each([
    ['message', false],
    ['image', true],
    ['file', true],
  ] as const)(
    '%s on a channel that stays away fails after the wait (pre-send: %s)',
    async (kind, preSend) => {
      vi.useFakeTimers();
      up = false;
      calls.length = 0;
      let error: unknown;
      const sending = sends[kind]().catch((e) => (error = e));
      await vi.advanceTimersByTimeAsync(39_000);
      expect(error).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_000);
      await sending;
      expect(error).toBeInstanceOf(Error);
      expect(error instanceof ChannelPreSendRejection).toBe(preSend);
      // 没有登记过的聊天不会有连接回来，立即拒绝。
      await expect(sends[kind]('qq:group:other#account:a')).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  test('size limits checked locally are reported as not sent', async () => {
    const provider = vi.fn();
    const qq = createQQMediaSender({ apiRequest: provider }, provider);
    const big = path.join(tmp, 'big.bin');
    fs.writeFileSync(big, '');
    fs.truncateSync(big, 31 * 1024 * 1024);
    const feishu = createFeishuSender({
      getClient: () => ({}) as any,
      requireFeishuRouteTarget: () => ({}) as any,
    } as any);
    for (const attempt of [
      () => qq.sendQQFileMessage('group', 'g1', big, 'big.bin'),
      () =>
        qq.sendQQImageMessage('group', 'g1', Buffer.alloc(11 * 1024 * 1024)),
      () => feishu.sendFile('oc_1', big, 'big.bin'),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(ChannelPreSendRejection);
    }
    expect(provider).not.toHaveBeenCalled();
  });
});
