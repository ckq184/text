/**
 * NEW-01 (smoke retest 2026-11-30 17:06): after 立即发送 steered a Feishu
 * turn, the superseded turn_run stayed `running` with a live heartbeat until
 * the warm runner exited, and was then released to `retry_wait` — so the
 * superseded message could be replayed. A deliberate steer owns that input:
 * its channel turn must settle as cancelled right away.
 *
 * Retest 2026-12-23: a plain Stop left the same `running` turn behind, plus a
 * streaming card record stuck in `creating` when the card was never sent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steer-superseded-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { getDatabase } = await import('../src/db/connection.js');
const reliability = await import('../src/channel-reliability-store.js');
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { cancelInterruptedChannelTurns } =
  await import('../src/channel-turn-governance.js');
const { StreamingCardController } =
  await import('../src/feishu-streaming-card.js');

const route = {
  provider: 'feishu',
  accountId: 'bot-steer',
  sourceJid: 'feishu:chat-steer#account:bot-steer',
  chatId: 'chat-steer',
};

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('cancelInterruptedChannelTurns', () => {
  test('settles the steered-away turn as cancelled and forgets it', async () => {
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: 'msg-superseded',
      agentId: 'agent-steer',
    });
    const runtimes = new Map([['msg-superseded', runtime]]);
    const cleared: string[] = [];

    await cancelInterruptedChannelTurns({
      runtimes,
      sessions: new Map(),
      output: { inputTurnId: 'msg-superseded' },
      fallbackInputId: 'unused',
      steered: true,
      clearIndicatorForInput: async (id) => {
        cleared.push(id);
      },
    });

    expect(reliability.getChannelTurnRun(runtime.runId)).toMatchObject({
      status: 'cancelled',
      error: 'Superseded by steer',
      leaseOwner: null,
    });
    expect(runtimes.has('msg-superseded')).toBe(false);
    expect(cleared).toEqual(['msg-superseded']);

    // The superseded message must not come back as a replayable run.
    const replay = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: 'msg-superseded',
      agentId: 'agent-steer',
    });
    expect(replay.executionDisposition).not.toBe('execute');
    replay.dispose();
  });

  test('Stop right after the turn starts closes the unsent card too', async () => {
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: 'msg-stopped',
    });
    const lifecycle = runtime.reserveStreamingCard()!;
    // Never appended to, so any provider call would be a bug: no client at all.
    const session = new StreamingCardController({
      client: {} as never,
      chatId: route.chatId,
      lifecycle,
    });
    const runtimes = new Map([['delivery-stopped', runtime]]);

    await cancelInterruptedChannelTurns({
      runtimes,
      sessions: new Map([['delivery-stopped', { session }]]),
      // A warm turn is identified by the receipts of its cancelled messages.
      output: { ipcReceipts: [{ deliveryId: 'delivery-stopped' } as never] },
      fallbackInputId: 'unused',
      steered: false,
      clearIndicatorForInput: async () => {},
    });

    expect(reliability.getChannelTurnRun(runtime.runId)).toMatchObject({
      status: 'cancelled',
      error: 'Stopped by user',
      completedAt: expect.any(String),
    });
    expect(
      getDatabase()
        .prepare(
          'SELECT status, message_id FROM streaming_cards WHERE turn_run_id = ?',
        )
        .all(runtime.runId),
    ).toEqual([{ status: 'aborted', message_id: null }]);
    expect(runtimes.size).toBe(0);
  });

  test('leaves unknown inputs alone', async () => {
    const clear = vi.fn(async () => {});
    await cancelInterruptedChannelTurns({
      runtimes: new Map(),
      sessions: new Map(),
      output: {},
      fallbackInputId: 'missing',
      steered: false,
      clearIndicatorForInput: clear,
    });
    expect(clear).not.toHaveBeenCalled();
  });
});

describe('interrupt wiring in src/index.ts', () => {
  test('both conversation paths settle the turn on a steer and on a Stop', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/index.ts'),
      'utf8',
    );
    // Not behind `if (steered)`: a plain Stop must settle it as well.
    expect(source).toMatch(
      /streamSteered \|\|= steered;\s*await cancelInterruptedChannelTurns\(\{\s*runtimes: channelTurnRuntimes,/,
    );
    expect(source).toMatch(
      /agentStreamSteered \|\|= steered;\s*await cancelInterruptedChannelTurns\(\{\s*runtimes: agentChannelTurnRuntimes,/,
    );
  });
});
