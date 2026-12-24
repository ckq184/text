/**
 * ISSUE-54: one-off queries run in the server folder. The CKQClaw developer
 * rules there (AGENTS.md) must not reach the model.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const provider = vi.hoisted(() => ({
  anthropicBaseUrl: '',
  anthropicApiKey: 'test-key',
  anthropicAuthToken: '',
  anthropicModel: 'fake',
}));

vi.mock('../src/runtime-config.js', () => ({
  getClaudeProviderConfig: () => provider,
}));
vi.mock('../src/config.js', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return {
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-sdk-query-')),
  };
});

const { sdkQuery } = await import('../src/sdk-query.js');
const { DATA_DIR } = await import('../src/config.js');

let request = '';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    request = body;
    // The request is all this test reads.
    res.writeHead(400).end();
  });
});

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  provider.anthropicBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('a one-off query does not load AGENTS.md', async () => {
  expect(fs.existsSync('AGENTS.md')).toBe(true);
  await sdkQuery('title-this-chat');
  expect(request).toContain('title-this-chat');
  expect(request).not.toContain('受约束的实现者');
});
