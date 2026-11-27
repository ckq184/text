import { WebSocket } from 'ws';
import { afterEach, describe, expect, test, vi } from 'vitest';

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

const { broadcastChannelAccountStatus } = await import('../src/web.js');

afterEach(() => {
  harness.clients.clear();
  harness.sessions.clear();
});

function addClient(sessionId: string, userId: string) {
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
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  harness.clients.set(client, { sessionId });
  return client;
}

describe('account-scoped channel status WebSocket event', () => {
  test('generic reconnect state reaches every logged-in session without a userId', () => {
    const first = addClient('session-first', 'ws-first');
    const second = addClient('session-second', 'ws-second');

    broadcastChannelAccountStatus('wechat-account-a', {
      transportStatus: 'reconnecting',
      lastError: '连接微信服务超时，CKQClaw 正在自动重试',
      errorCode: 'connect_timeout',
      consecutiveFailures: 2,
      nextRetryMs: 6000,
    });

    const payload = JSON.parse(first.send.mock.calls[0][0]);
    expect(payload).toMatchObject({
      type: 'channel_account_status',
      accountId: 'wechat-account-a',
      transportStatus: 'reconnecting',
      errorCode: 'connect_timeout',
      consecutiveFailures: 2,
      nextRetryMs: 6000,
    });
    expect(payload).not.toHaveProperty('userId');
    expect(second.send).toHaveBeenCalledTimes(1);
  });

  test('two account events remain distinguishable on one connection', () => {
    const first = addClient('session-first', 'ws-first');
    broadcastChannelAccountStatus('wechat-account-a', {
      transportStatus: 'connecting',
    });
    broadcastChannelAccountStatus('wechat-account-b', {
      transportStatus: 'connected',
    });
    const messages = first.send.mock.calls.map(([raw]) => JSON.parse(raw));
    expect(messages.map((message) => message.accountId)).toEqual([
      'wechat-account-a',
      'wechat-account-b',
    ]);
    expect(messages[0].transportStatus).toBe('connecting');
    expect(messages[1]).toMatchObject({ transportStatus: 'connected' });
  });
});
