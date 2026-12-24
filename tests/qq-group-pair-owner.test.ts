import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-group-pair-owner-'));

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
const host = await import('../src/host-state.js');
const pairing = await import('../src/channel-pairing.js');
const { handleCommand } = await import('../src/im-commands/index.js');
const { buildOnPairAttempt, buildIsChatAuthorized } =
  await import('../src/im-callbacks/authorization.js');
const { buildOnNewChat } = await import('../src/im-callbacks/new-chat.js');
const { setImCallbacksHost } = await import('../src/im-callbacks/host.js');
const { createQQInboundProcessor } = await import('../src/qq-inbound.js');
const { IMConnectionManager } = await import('../src/im-manager.js');

const groups: Record<string, any> = {};
const register = (jid: string, group: any) => {
  db.setRegisteredGroup(jid, group);
  groups[jid] = group;
};
const replies: string[] = [];
let connected: any;
let seq = 0;

const processor = createQQInboundProcessor({
  sendQQMessage: async (_kind, _openid, text) => {
    replies.push(text);
  },
  processQQAttachment: async (_a, _m, _j, content) => ({ content }),
  dedup: { isDuplicate: () => false, markSeen() {} },
  processingLock: { acquire: () => true, release() {} },
  rejectTimestamps: new Map(),
  REJECT_COOLDOWN_MS: 1,
  lastIncomingMsgId: new Map(),
});

async function say(kind: 'group' | 'c2c', who: string, content: string) {
  replies.length = 0;
  const handle =
    kind === 'group'
      ? processor.handleGroupMessage
      : processor.handleC2CMessage;
  await handle(
    {
      id: `m${seq++}`,
      group_openid: 'G1',
      author: kind === 'group' ? { member_openid: who } : { user_openid: who },
      content,
      timestamp: new Date().toISOString(),
    },
    connected,
  );
  return replies.join('\n');
}

const stored = (jid: string) => db.getRegisteredGroup(`${jid}#account:a`)!;
const code = () => pairing.generatePairingCode('a').code;

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
  host.setRegisteredGroups(groups);
  setImCallbacksHost({
    isAdminHostOnlyPolicyActive: () => false,
    registerGroup: register,
  } as any);
  db.createChannelAccount({
    id: 'a',
    owner_user_id: 'u1',
    provider: 'qq',
    name: 'bot',
    secret_ref: 's1',
    enabled: true,
  });
  register('web:home', {
    name: 'Home',
    folder: 'main',
    added_at: new Date().toISOString(),
    created_by: 'u1',
    is_home: true,
  });

  // 经过连接管理器的回调包装，和线上一致。
  const manager = new IMConnectionManager();
  await manager.connectChannel(
    'qq',
    {
      channelType: 'qq',
      connect: async (opts: unknown) => {
        connected = opts;
        return true;
      },
      disconnect: async () => {},
      isConnected: () => true,
    } as any,
    {
      onReady() {},
      onNewChat: buildOnNewChat('main', 'a'),
      isChatAuthorized: buildIsChatAuthorized('a'),
      onPairAttempt: buildOnPairAttempt('a', 'web:home'),
      onCommand: (jid, command, sender) =>
        handleCommand({} as any, jid, command, sender),
    },
    'a',
  );
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('QQ /pair records the code typer as owner (ISSUE-65)', () => {
  test('group: typer becomes owner, others cannot claim, pairing again takes it back', async () => {
    await say('group', 'OWNER', `<@!1> /pair ${code()}`);
    expect(stored('qq:group:G1')).toMatchObject({
      owner_im_id: 'group:OWNER',
      owner_claim_source: 'explicit',
    });
    expect(await say('group', 'STRANGER', '/owner_mention')).toContain(
      '已有 owner',
    );

    await say('group', 'OTHER', `/pair ${code()}`);
    expect(stored('qq:group:G1').owner_im_id).toBe('group:OTHER');
  });

  test('private chat pairing is unchanged', async () => {
    await say('c2c', 'ME', `/pair ${code()}`);
    expect(stored('qq:c2c:ME')).toMatchObject({
      owner_im_id: 'c2c:ME',
      owner_claim_source: 'trusted_direct',
    });
  });
});
