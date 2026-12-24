import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-long-'));
const create = vi.hoisted(() => vi.fn());

vi.mock('@larksuiteoapi/node-sdk', () => ({
  AppType: { SelfBuild: 'SelfBuild' },
  LoggerLevel: { info: 'info' },
  Client: class {
    request = vi.fn().mockResolvedValue({ bot: { open_id: 'ou_bot' } });
    im = { v1: { message: { create }, chat: { list: vi.fn() } } };
  },
  EventDispatcher: class {
    register() {
      return this;
    }
  },
  WSClient: class {
    async start() {}
    async close() {}
  },
}));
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
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { deliverChannelOutboxItem } =
  await import('../src/channel-outbox-delivery.js');
const { createFeishuConnection } = await import('../src/feishu.js');
const { imManager } = await import('../src/im-manager.js');
const { sendImWithRetry } = await import('../src/im-delivery/send.js');

const route = {
  provider: 'feishu',
  accountId: 'a',
  sourceJid: 'feishu:oc_1#account:a',
  chatId: 'oc_1',
};
const feishu = createFeishuConnection({ appId: 'app', appSecret: 'secret' });
const ok = { code: 0, data: { message_id: 'om_1' } };
const sent = () =>
  create.mock.calls.map(([call]) => ({
    type: call.data.msg_type as string,
    content: call.data.content as string,
  }));
/** Paragraphs ending in THE-END. */
const report = (sentence: string, length: number) =>
  `${`${sentence.repeat(10)}\n\n`.repeat(length / (sentence.length * 10))}THE-END`;
const lost = () =>
  Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  db.initDatabase();
  db.createChannelAccount({
    id: 'a',
    owner_user_id: 'u1',
    provider: 'feishu',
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
  await feishu.connect({ onReady() {}, onNewChat() {} });
});
// Braces: vitest would run a returned mock as the teardown.
beforeEach(() => {
  create.mockReset().mockResolvedValue(ok);
});
afterAll(async () => {
  await feishu.stop();
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('plain Feishu messages (ISSUE-78)', () => {
  test.each([
    ['English', 'The quick brown fox jumps over the dog. ', 20_000],
    ['Chinese', '这是报告正文的一个段落。', 24_000],
  ])('a long %s report arrives whole', async (_name, sentence, length) => {
    const text = report(sentence, length);
    await feishu.sendMessage('oc_1', text);

    const cards = sent();
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) {
      expect(card.type).toBe('interactive');
      expect(Buffer.byteLength(card.content)).toBeLessThan(30 * 1024);
    }
    const whole = cards.map((c) => c.content).join('');
    expect(whole).toContain('THE-END');
    expect(whole.split(sentence.trim()).length).toBe(
      text.split(sentence.trim()).length,
    );
  });

  test('a card Feishu refuses is still sent as a post', async () => {
    create.mockResolvedValueOnce({ code: 230099, msg: 'bad card' });
    await feishu.sendMessage('oc_1', 'deploy finished');
    expect(sent().map((m) => m.type)).toEqual(['interactive', 'post']);
  });

  test.each([
    ['the only card', 'deploy finished', 1],
    ['part 2 of 3', report('word ', 18_000), 2],
  ])(
    'a lost answer to %s ends as uncertain and nothing is sent again',
    async (name, text, attempts) => {
      for (let i = 1; i < attempts; i++) create.mockResolvedValueOnce(ok);
      create.mockRejectedValueOnce(lost());
      const turn = ChannelTurnRuntime.start({
        ...route,
        externalMessageId: name,
      });
      const deliver = () =>
        deliverChannelOutboxItem({
          ...route,
          turnRunId: turn.runId,
          ordinal: 0,
          kind: 'text',
          payload: { text },
          owner: 'w',
          delivery: {
            mode: 'send',
            send: async () => {
              await feishu.sendMessage('oc_1', text);
              return { providerMessageId: 'p1' };
            },
          },
        });

      expect((await deliver()).status).toBe('uncertain');
      expect((await deliver()).status).toBe('uncertain');
      expect(sent().map((m) => m.type)).toEqual(
        Array(attempts).fill('interactive'),
      );
      turn.dispose();
    },
  );

  // Task results skip the outbox and are retried whole.
  describe('retried sends', () => {
    /** Feishu keeps one message per uuid; `drop` loses the answer to a call. */
    let chat: string[] = [];
    const server = (drop: number, error: () => Error, accepted: boolean) => {
      const seen = new Set<string>();
      let calls = 0;
      chat = [];
      create.mockImplementation(async ({ data }) => {
        const fail = ++calls === drop;
        if ((!fail || accepted) && !seen.has(data.uuid ?? `none${calls}`)) {
          seen.add(data.uuid ?? `none${calls}`);
          chat.push(data.content);
        }
        if (fail) throw error();
        return ok;
      });
    };
    const retried = async (text: string) => {
      vi.useFakeTimers();
      const result = sendImWithRetry(route.sourceJid, text, []);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();
      expect(await result).toBe(true);
    };
    beforeAll(() => {
      vi.spyOn(imManager, 'sendMessage').mockImplementation(
        (_jid, text, images, options) =>
          feishu.sendMessage('oc_1', text, images, options),
      );
    });

    test('a lost answer to part 2 leaves every part in the chat once', async () => {
      server(2, lost, true);
      const paragraphs = Array.from(
        { length: 180 },
        (_, i) => `${i} ${'word '.repeat(20)}`,
      );
      await retried(paragraphs.join('\n\n'));
      expect(create.mock.calls.length).toBeGreaterThan(3);
      expect(chat).toHaveLength(3);
      expect(new Set(chat).size).toBe(3);
    });

    test('a send that never left is tried again and arrives', async () => {
      const offline = () =>
        Object.assign(new Error('getaddrinfo ENOTFOUND'), {
          code: 'ENOTFOUND',
        });
      server(1, offline, false);
      await retried('task finished');
      expect(chat).toHaveLength(1);
    });

    test('two sends with the same text both arrive', async () => {
      server(0, lost, false);
      await retried('task finished');
      await retried('task finished');
      expect(chat).toHaveLength(2);
      for (const [{ data }] of create.mock.calls) {
        expect(data.uuid.length).toBeLessThanOrEqual(50);
      }
    });
  });
});
