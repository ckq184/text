/**
 * ISSUE-51：未登录的畸形 WebSocket 升级请求不得让服务退出。
 *
 * 用真实的 startWebServer（随机端口、临时数据目录）收发原始 HTTP 报文。
 */
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = vi.hoisted(() => ({ dir: '', port: 0 }));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const fsm = await import('fs');
  const osm = await import('os');
  const pathm = await import('path');
  tmp.dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'ckqclaw-ws-upgrade-'));
  return {
    ...real,
    DATA_DIR: tmp.dir,
    GROUPS_DIR: pathm.join(tmp.dir, 'groups'),
    STORE_DIR: pathm.join(tmp.dir, 'db'),
    WEB_PORT: 0,
    WEB_HOST: '127.0.0.1',
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => {},
    info: (fields: { port?: number }, message: string) => {
      if (message === 'Web server started') tmp.port = fields.port!;
    },
    warn: () => {},
    error: () => {},
  },
}));

const db = await import('../src/db.js');
const web = await import('../src/web.js');

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp.dir, 'db'), { recursive: true });
  db.initDatabase();
  web.startWebServer({
    queue: {
      setOnContainerExit: () => {},
      setOnRunnerStateChange: () => {},
      setOnQueryStart: () => {},
      setOnQueryFinish: () => {},
    },
  } as any);
  await vi.waitFor(() => expect(tmp.port).toBeGreaterThan(0));
});

afterAll(async () => {
  await web.shutdownWebServer();
  db.closeDatabase();
  fs.rmSync(tmp.dir, { recursive: true, force: true });
});

/** 发一条原始升级请求，返回服务端在断开前写回的内容。 */
function upgrade(target: string, host: string, extra = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(tmp.port, '127.0.0.1');
    let received = '';
    socket.setTimeout(3_000, () => {
      socket.destroy();
      reject(new Error('server left the upgrade socket open'));
    });
    socket.on('data', (chunk) => (received += chunk));
    socket.on('error', () => {});
    socket.on('close', () => resolve(received));
    socket.write(
      `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\n` +
        `Upgrade: websocket\r\n${extra}\r\n`,
    );
  });
}

describe('WebSocket upgrade', () => {
  test.each([
    ['path //', '//', 'localhost'],
    ['Host: [', '/', '['],
  ])('drops a malformed request (%s) and keeps serving', async (_n, t, h) => {
    await expect(upgrade(t, h)).resolves.toBe('');
    const health = await fetch(`http://127.0.0.1:${tmp.port}/api/health`);
    expect(health.status).toBe(200);
  });

  test('/ws still reaches the session and origin checks', async () => {
    await expect(upgrade('/ws?x=1', 'localhost')).resolves.toContain('401');
    await expect(
      upgrade('/ws', 'localhost', 'Origin: http://evil.example\r\n'),
    ).resolves.toContain('403');
    // Host 畸形但路径正确：照常走到登录检查。
    await expect(upgrade('/ws', '[')).resolves.toContain('401');
  });
});
