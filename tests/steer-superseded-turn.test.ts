/**
 * NEW-01 (smoke retest 2026-11-30 17:06): after 立即发送 steered a Feishu
 * turn, the superseded turn_run stayed `running` with a live heartbeat until
 * the warm runner exited, and was then released to `retry_wait` — so the
 * superseded message could be replayed. A deliberate steer owns that input:
 * its channel turn must settle as cancelled right away.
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
const reliability = await import('../src/channel-reliability-store.js');
const { ChannelTurnRuntime } = await import('../src/channel-turn-runtime.js');
const { cancelSupersededChannelTurn } =
  await import('../src/channel-turn-governance.js');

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

describe('cancelSupersededChannelTurn', () => {
  test('settles the steered-away turn as cancelled and forgets it', async () => {
    const runtime = ChannelTurnRuntime.start({
      ...route,
      externalMessageId: 'msg-superseded',
      agentId: 'agent-steer',
    });
    const runtimes = new Map([['msg-superseded', runtime]]);
    const cleared: string[] = [];

    const settled = await cancelSupersededChannelTurn({
      runtimes,
      inputId: 'msg-superseded',
      clearIndicatorForInput: async (id) => {
        cleared.push(id);
      },
    });

    expect(settled).toBe(true);
    expect(reliability.getChannelTurnRun(runtime.runId)).toMatchObject({
      status: 'cancelled',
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

  test('leaves unknown inputs alone', async () => {
    const runtimes = new Map();
    expect(
      await cancelSupersededChannelTurn({
        runtimes,
        inputId: 'missing',
        clearIndicatorForInput: async () => {},
      }),
    ).toBe(false);
  });
});

describe('steer wiring in src/index.ts', () => {
  test('both conversation paths settle the superseded turn on a steer', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/index.ts'),
      'utf8',
    );
    expect(source).toMatch(
      /if \(steered\) \{\s*await cancelSupersededChannelTurn\(\{\s*runtimes: channelTurnRuntimes,/,
    );
    expect(source).toMatch(
      /if \(steered\) \{\s*await cancelSupersededChannelTurn\(\{\s*runtimes: agentChannelTurnRuntimes,/,
    );
  });
});
