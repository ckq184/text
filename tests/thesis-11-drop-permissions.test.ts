import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-thesis11-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...real,
    DATA_DIR: tmpDir,
    STORE_DIR: path.join(tmpDir, 'db'),
    GROUPS_DIR: path.join(tmpDir, 'groups'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const web = await import('../src/web.js');
const db = await import('../src/db.js');
const { hashPassword } = await import('../src/auth.js');

const app = web.createAppForTest({} as never);

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

const adminUsername = 'thesis11-admin';
const adminPhrase = 'thesis11-admin-pass';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'groups'), { recursive: true });
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'thesis11-admin',
    username: adminUsername,
    password_hash: await hashPassword(adminPhrase),
    display_name: 'THESIS-11 Admin',
    role: 'admin',
    status: 'active',
    created_at: now,
    updated_at: now,
    must_change_password: false,
  });
});

afterAll(() => {
  removeTmpDirRecursive(tmpDir, [db.closeDatabase]);
});

function request(
  method: string,
  route: string,
  headers: Record<string, string> = {},
  body?: unknown,
) {
  return app.request(route, {
    method,
    headers:
      body === undefined
        ? headers
        : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function login(username: string, password: string) {
  const response = await request(
    'POST',
    '/api/auth/login',
    {},
    { username, password },
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie');
  expect(cookie).toBeTruthy();
  return cookie!.split(';')[0];
}

const adminProtectedRoutes: Array<[string, string]> = [
  ['GET', '/api/config/system'],
  ['GET', '/api/config/appearance'],
  ['GET', '/api/status/channel-outbox/uncertain'],
];

describe('the former permission endpoints are open to the logged-in account', () => {
  test('admin can access the formerly permission-protected endpoints', async () => {
    const cookie = await login(adminUsername, adminPhrase);
    for (const [method, route] of adminProtectedRoutes) {
      const response = await request(method, route, { cookie });
      expect(response.status, `${method} ${route}`).toBe(200);
    }
  });
});

describe('user responses no longer carry permissions', () => {
  test('admin /api/auth/me has no permissions field', async () => {
    const cookie = await login(adminUsername, adminPhrase);
    const response = await request('GET', '/api/auth/me', { cookie });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      user?: Record<string, unknown>;
    };
    expect(body.user).toBeDefined();
    expect(body.user).not.toHaveProperty('permissions');
  });
});

describe('permission system source cleanup', () => {
  test('monitor route is guarded by auth instead of permission or role', () => {
    const appSource = read('web/src/App.tsx');
    expect(appSource).not.toContain('requiredPermission');
    // THESIS-21：系统只保留管理员一个角色，运行状态对唯一账号开放。
    expect(appSource).not.toContain('requireAdmin');
    expect(appSource).toMatch(/path="\/monitor"[\s\S]*<AuthGuard>/);
  });
});
