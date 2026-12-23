/**
 * ISSUE-46: the message loop reads the in-memory registry only. A home
 * workspace created by setup must be in it, or the first IM message waits
 * until something else reloads the registry.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-routes-setup-'));
fs.mkdirSync(path.join(root, 'db'), { recursive: true });
fs.mkdirSync(path.join(root, 'groups'), { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { getRegisteredGroups } = await import('../src/host-state.js');
const { default: authRoutes } = await import('../src/routes/auth.js');

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

test('setup publishes the home workspace to the running server', async () => {
  db.initDatabase();
  expect(getRegisteredGroups()).toEqual({});
  const res = await authRoutes.request('/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'test-pass-123' }),
  });
  expect(res.status).toBe(201);
  expect(getRegisteredGroups()['web:main']).toMatchObject({
    folder: 'main',
    is_home: true,
  });
});
