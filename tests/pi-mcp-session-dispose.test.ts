import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { MCP_SERVERS_ENV } from '../container/agent-runner/src/runtime/pi/pi-mcp.js';
import { PiRuntimeAdapter } from '../container/agent-runner/src/runtime/pi/pi-runtime.js';

/**
 * 一个暖 Runner 每轮建一个新 Pi 会话；会话释放时必须把它拉起的 stdio MCP
 * 子进程一起关掉，否则每轮多留一组进程。
 */

// Minimal stdio MCP server: records its pid, answers initialize and tools/list.
const FAKE_SERVER = `
const fs = require('node:fs');
fs.writeFileSync(process.argv[2], String(process.pid));
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`;

let dir: string;
let pidFile: string;
let savedEnv: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-pi-mcp-dispose-'));
  pidFile = path.join(dir, 'server.pid');
  const script = path.join(dir, 'server.cjs');
  fs.writeFileSync(script, FAKE_SERVER);
  savedEnv = process.env[MCP_SERVERS_ENV];
  process.env[MCP_SERVERS_ENV] = JSON.stringify({
    fake: { command: process.execPath, args: [script, pidFile] },
  });
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[MCP_SERVERS_ENV];
  else process.env[MCP_SERVERS_ENV] = savedEnv;
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (isAlive(pid)) process.kill(pid);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createSession() {
  return new PiRuntimeAdapter().createSession({
    cwd: dir,
    sessionDir: path.join(dir, 'pi', 'sessions'),
    model: 'test-model',
    // Nothing is sent: the session is never prompted.
    provider: {
      endpointKind: 'custom',
      baseUrl: 'https://proxy.invalid',
      apiKey: 'test-only-not-a-real-key',
    },
  });
}

describe('Pi session dispose', () => {
  test('stops the stdio MCP server the session started', async () => {
    const session = await createSession();
    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), 10_000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(isAlive(pid)).toBe(true);

    await session.dispose();

    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 10_000);
  }, 30_000);

  // A turn stopped right after it starts disposes while still connecting.
  test('leaves no server behind when disposed while connecting', async () => {
    const session = await createSession();
    await session.dispose();
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    const pid = fs.existsSync(pidFile)
      ? Number(fs.readFileSync(pidFile, 'utf8'))
      : undefined;
    expect(pid !== undefined && isAlive(pid)).toBe(false);
  }, 30_000);
});
