import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createQQWsSession } = await import('../src/qq-ws.js');

afterEach(() => {
  vi.useRealTimers();
});

describe('QQ gateway READY timeout (ISSUE-75)', () => {
  test('a gateway that stays silent fails the connect after 30 s', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let ws: any = null;
    const session = createQQWsSession({
      getStopping: () => false,
      setWs: (next: unknown) => (ws = next),
      getWs: () => ws,
      getHeartbeatTimer: () => null,
      getReconnectTimer: () => null,
    } as any);
    const failed = expect(
      session.connectWs(
        {},
        `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ),
    ).rejects.toThrow('closed before ready');
    await once(ws, 'open');

    await vi.advanceTimersByTimeAsync(30_000);

    await failed;
    server.close();
  });
});
