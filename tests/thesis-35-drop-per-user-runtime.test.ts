import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';

/**
 * THESIS-35 运行时结构去用户维度契约。
 *
 * 扫描项锁定“按用户分组”的符号不再回到 src；行为项锁定：
 * - WebSocket 广播发给所有已登录会话，鉴权仍然生效；
 * - 同 provider 两个渠道账号各自作用域入站 JID；
 * - 配对码按渠道账号消费，能力锁使用账号级常量键。
 */

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

function sourceFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...sourceFiles(relative));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      result.push(relative);
    }
  }
  return result;
}

const harness = vi.hoisted(() => ({
  clients: new Map<any, any>(),
  sessions: new Map<string, any>(),
}));

vi.mock('../src/web-context.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    wsClients: harness.clients,
    getCachedSessionWithUser: (sessionId: string) =>
      harness.sessions.get(sessionId),
    invalidateSessionCache: vi.fn(),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/db.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    // The expired-session path deletes the row; this contract test only needs
    // to prove the socket is closed and receives nothing.
    deleteUserSession: vi.fn(),
  };
});

const web = await import('../src/web.js');
const pairing = await import('../src/channel-pairing.js');
const capabilityLock = await import('../src/capability-lock.js');
const { IMConnectionManager } = await import('../src/im-manager.js');
const { decideImChatTransfer } = await import('../src/im-chat-transfer.js');
const { matchesPairingAccount } = await import('../src/channel-admission.js');

afterEach(() => {
  harness.clients.clear();
  harness.sessions.clear();
});

function addClient(
  sessionId: string,
  userId: string,
  expiresAt = new Date(Date.now() + 60_000).toISOString(),
) {
  const client = {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
  };
  harness.sessions.set(sessionId, {
    id: sessionId,
    user_id: userId,
    username: userId,
    role: 'admin',
    status: 'active',
    expires_at: expiresAt,
  });
  harness.clients.set(client, { sessionId });
  return client;
}

describe('THESIS-35 source contract: per-user runtime symbols are gone', () => {
  test('group broadcast ACL and allowedUserIds are removed from src', () => {
    expect(fs.existsSync(path.join(root, 'src/group-broadcast-acl.ts'))).toBe(
      false,
    );
    const forbidden = [
      'group-broadcast-acl',
      'getGroupAllowedUserIds',
      'allowedUserIds',
      'getConnectedUserIds',
      'syncUserImGroups',
      'listUsers',
      'getFeishuChatInfo',
    ];
    const offenders = sourceFiles('src').filter((file) => {
      const source = read(file);
      return forbidden.some((symbol) => source.includes(symbol));
    });
    expect(offenders).toEqual([]);
  });

  test('IM manager is keyed by channel account, not userId', () => {
    const source = read('src/im-manager.ts');
    expect(source).not.toContain('userId');
    expect(source).not.toContain('owner_user_id');
    expect(source).not.toContain('getUserById');
    expect(source).not.toContain('getConnectedUserIds');
    expect(source).not.toContain('syncFeishuGroups(');
    expect(source).not.toContain('getFeishuChatInfo');
    expect(source).not.toContain('interface UserIMConnection');
  });

  test('startup no longer enumerates users', () => {
    const source = read('src/index.ts');
    expect(source).not.toContain('listUsers(');
    expect(source).not.toContain('getConnectedUserIds');
    expect(source).toContain('getActiveAccount()');
    expect(source).toContain('ensureUserHomeGroup(');
  });

  test('runtime owner builders have no userId parameter', () => {
    const builders: Array<[string, string]> = [
      ['buildOnNewChat', 'src/im-callbacks/new-chat.ts'],
      ['buildIsChatAuthorized', 'src/im-callbacks/authorization.ts'],
      ['buildOnPairAttempt', 'src/im-callbacks/authorization.ts'],
      ['learnDirectMessageOwners', 'src/index.ts'],
    ];
    for (const [name, file] of builders) {
      const source = read(file);
      const start = source.indexOf(`function ${name}(`);
      expect(start, name).toBeGreaterThanOrEqual(0);
      const end = source.indexOf('\n}\n', start);
      expect(source.slice(start, end), name).not.toContain('userId');
    }
    const source = read('src/index.ts');
    expect(source).not.toContain('buildFeishuBotAddedHandler');
    expect(source).not.toContain('getFeishuChatInfo');
    expect(source).not.toContain('syncUserImGroups');
  });

  test('channel account authorization no longer compares owners', () => {
    const source = read('src/channel-admission.ts');
    expect(source).not.toContain('groupOwnerUserId');
    expect(source).not.toContain('expectedAccountOwnerUserId');
    expect(source).not.toContain('userId');
  });

  test('pairing codes and capability locks have no user key', () => {
    expect(read('src/channel-pairing.ts')).not.toContain('userId');
    const source = read('src/capability-lock.ts');
    expect(source).not.toContain('userCapabilityLockKey');
    expect(source).not.toContain('`user:');
    expect('ACCOUNT_CAPABILITY_LOCK_KEY' in capabilityLock).toBe(true);
    expect(capabilityLock.ACCOUNT_CAPABILITY_LOCK_KEY).toBe('account');
  });

  test('front-end local storage keys are not per user', () => {
    expect(read('web/src/hooks/useDisplayMode.ts')).not.toContain('userId');
    expect(read('web/src/utils/task-run-idempotency.ts')).not.toContain(
      'userId',
    );
  });
});

describe('THESIS-35 WebSocket broadcasts reach every logged-in session', () => {
  test('new_message is delivered to all sessions, not only the workspace owner', () => {
    const first = addClient('session-a', 'user-a');
    const second = addClient('session-b', 'user-b');

    web.broadcastNewMessage('web:any-workspace', {
      id: 'message-1',
      chat_jid: 'web:any-workspace',
      sender: 'user-a',
      sender_name: 'A',
      content: 'hello',
      timestamp: new Date().toISOString(),
      is_from_me: false,
    } as never);

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(first.send.mock.calls[0][0])).toMatchObject({
      type: 'new_message',
      chatJid: 'web:any-workspace',
    });
  });

  test('group_created is broadcast without resolving a workspace owner', () => {
    const first = addClient('session-a', 'user-a');
    const second = addClient('session-b', 'user-b');

    web.broadcastGroupCreated('web:new-workspace', 'flow-abc', 'New');

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(second.send.mock.calls[0][0])).toEqual({
      type: 'group_created',
      jid: 'web:new-workspace',
      folder: 'flow-abc',
      name: 'New',
    });
  });

  test('channel_account_status is broadcast to all sessions without a userId field', () => {
    const first = addClient('session-a', 'user-a');
    const second = addClient('session-b', 'user-b');

    web.broadcastChannelAccountStatus('account-1', {
      transportStatus: 'connected',
    });

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(second.send).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(second.send.mock.calls[0][0]);
    expect(payload).toMatchObject({
      type: 'channel_account_status',
      accountId: 'account-1',
      transportStatus: 'connected',
    });
    expect(payload).not.toHaveProperty('userId');
  });

  test('expired and unauthenticated sessions are still rejected', () => {
    const expired = addClient(
      'session-expired',
      'user-expired',
      new Date(Date.now() - 60_000).toISOString(),
    );
    const unauthenticated = {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
    };
    harness.clients.set(unauthenticated, { sessionId: '' });

    web.broadcastGroupCreated('web:new-workspace', 'flow-abc', 'New');

    expect(expired.send).not.toHaveBeenCalled();
    expect(expired.close).toHaveBeenCalled();
    expect(unauthenticated.send).not.toHaveBeenCalled();
    expect(unauthenticated.close).toHaveBeenCalled();
  });
});

describe('THESIS-35 channel accounts', () => {
  test('two accounts of one provider keep separate inbound JID scopes', async () => {
    const manager = new IMConnectionManager();
    const makeChannel = () => {
      let connected = false;
      let opts: Record<string, unknown> | null = null;
      return {
        channel: {
          channelType: 'qq',
          connect: async (value: Record<string, unknown>) => {
            opts = value;
            connected = true;
            return true;
          },
          disconnect: async () => {
            connected = false;
          },
          sendMessage: async () => undefined,
          setTyping: async () => undefined,
          isConnected: () => connected,
        } as never,
        getOpts: () => opts,
      };
    };
    const first = makeChannel();
    const second = makeChannel();
    const onFirst = vi.fn();
    const onSecond = vi.fn();

    await manager.connectChannel(
      'qq',
      first.channel,
      { onReady: vi.fn(), onNewChat: onFirst } as never,
      'bot-a',
    );
    await manager.connectChannel(
      'qq',
      second.channel,
      { onReady: vi.fn(), onNewChat: onSecond } as never,
      'bot-b',
    );

    (first.getOpts()!.onNewChat as (jid: string, name: string) => void)(
      'qq:shared',
      'Shared',
    );
    (second.getOpts()!.onNewChat as (jid: string, name: string) => void)(
      'qq:shared',
      'Shared',
    );

    expect(onFirst).toHaveBeenCalledWith('qq:shared#account:bot-a', 'Shared');
    expect(onSecond).toHaveBeenCalledWith('qq:shared#account:bot-b', 'Shared');
    expect(manager.getConnectedChannelTypes()).toEqual(['qq']);
    expect(manager.getConnectedChannelAccountIds('qq')).toEqual([
      'bot-a',
      'bot-b',
    ]);
    await manager.disconnectAll();
  });

  test('pairing codes are scoped to a channel account, not a user', () => {
    const first = pairing.generatePairingCode('bot-a');
    const second = pairing.generatePairingCode('bot-b');

    expect(pairing.verifyPairingCode(second.code)).toEqual({
      accountId: 'bot-b',
    });
    expect(pairing.verifyPairingCode(first.code)).toEqual({
      accountId: 'bot-a',
    });
    expect(pairing.verifyPairingCode(first.code)).toBeNull();
  });

  test('a pairing code can only be consumed by its own channel account', () => {
    expect(
      matchesPairingAccount({
        codeAccountId: 'bot-a',
        currentAccountId: 'bot-a',
      }),
    ).toBe(true);
    expect(
      matchesPairingAccount({
        codeAccountId: 'bot-a',
        currentAccountId: 'bot-b',
      }),
    ).toBe(false);
    expect(
      matchesPairingAccount({
        codeAccountId: 'bot-a',
        currentAccountId: undefined,
      }),
    ).toBe(false);
    expect(
      matchesPairingAccount({
        codeAccountId: undefined,
        currentAccountId: undefined,
        allowLegacyUnscoped: true,
      }),
    ).toBe(true);
    expect(
      matchesPairingAccount({
        codeAccountId: undefined,
        currentAccountId: undefined,
      }),
    ).toBe(false);
  });

  test('IM chat transfer decision matrix', () => {
    const base = {
      isHome: false,
      hasExplicitBinding: false,
      previousAccountStillConnected: false,
    };
    expect(
      decideImChatTransfer({
        ...base,
        previousAccountId: 'bot-a',
        currentAccountId: 'bot-b',
      }),
    ).toBe('transfer');
    expect(
      decideImChatTransfer({
        ...base,
        previousAccountId: 'bot-a',
        currentAccountId: 'bot-a',
      }),
    ).toBe('keep');
    expect(
      decideImChatTransfer({
        ...base,
        previousAccountId: 'bot-a',
        currentAccountId: 'bot-b',
        previousAccountStillConnected: true,
      }),
    ).toBe('skip-connected');
    expect(
      decideImChatTransfer({
        ...base,
        isHome: true,
        previousAccountId: 'bot-a',
        currentAccountId: 'bot-b',
      }),
    ).toBe('keep');
    expect(
      decideImChatTransfer({
        ...base,
        hasExplicitBinding: true,
        previousAccountId: 'bot-a',
        currentAccountId: 'bot-b',
      }),
    ).toBe('keep');
    expect(
      decideImChatTransfer({
        ...base,
        previousAccountId: undefined,
        currentAccountId: 'bot-b',
      }),
    ).toBe('transfer');
    expect(
      decideImChatTransfer({
        ...base,
        previousAccountId: undefined,
        currentAccountId: undefined,
      }),
    ).toBe('keep');
  });

  test('capability lock exposes a single account-level key', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = capabilityLock.withCapabilityScopeLocks(
      [capabilityLock.ACCOUNT_CAPABILITY_LOCK_KEY],
      async () => {
        order.push('first-start');
        await gate;
        order.push('first-end');
      },
    );
    const second = capabilityLock.withCapabilityScopeLocks(
      [capabilityLock.ACCOUNT_CAPABILITY_LOCK_KEY],
      async () => {
        order.push('second');
      },
    );
    await vi.waitFor(() => expect(order).toEqual(['first-start']));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first-start', 'first-end', 'second']);
  });
});
