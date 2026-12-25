import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-thesis10-'));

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

const username = 'thesis10user';
const loginPhrase = 'thesis10-pass';
const nextLoginPhrase = 'thesis10-newpass';
let loginHash = '';

const root = process.cwd();
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

beforeAll(async () => {
  fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'groups'), { recursive: true });
  db.initDatabase();
  loginHash = await hashPassword(loginPhrase);
  const now = new Date().toISOString();
  db.createUser({
    id: 'thesis10-user',
    username,
    password_hash: loginHash,
    display_name: 'THESIS-10 User',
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

async function login() {
  const response = await request(
    'POST',
    '/api/auth/login',
    {},
    {
      username,
      password: loginPhrase,
    },
  );
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie');
  expect(cookie).toBeTruthy();
  return cookie!.split(';')[0];
}

describe('single-account API surface', () => {
  test('registration endpoints are gone', async () => {
    const cases: Array<[string, string]> = [
      ['GET', '/api/auth/register/status'],
      ['POST', '/api/auth/register'],
      ['GET', '/api/config/registration'],
      ['PUT', '/api/config/registration'],
    ];
    for (const [method, route] of cases) {
      const response = await request(method, route);
      expect(response.status, `${method} ${route}`).toBe(404);
    }
  });

  test('all admin endpoints are gone', async () => {
    const cases: Array<[string, string]> = [
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users'],
      ['PATCH', '/api/admin/users/thesis10-user'],
      ['DELETE', '/api/admin/users/thesis10-user'],
      ['POST', '/api/admin/users/thesis10-user/restore'],
      ['DELETE', '/api/admin/users/thesis10-user/sessions'],
      ['GET', '/api/admin/permission-templates'],
      ['GET', '/api/admin/invites'],
      ['POST', '/api/admin/invites'],
      ['DELETE', '/api/admin/invites/thesis10-code'],
      ['GET', '/api/admin/audit-log'],
      ['GET', '/api/admin/audit-log/export'],
    ];
    for (const [method, route] of cases) {
      const response = await request(method, route);
      expect(response.status, `${method} ${route}`).toBe(404);
    }
  });

  test('login rate-limit settings stay available through the backend', async () => {
    const cookie = await login();
    const response = await request('GET', '/api/config/system', { cookie });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toHaveProperty('maxLoginAttempts');
    expect(body).toHaveProperty('loginLockoutMinutes');
  });
});

describe('audit writes stop', () => {
  test('login, logout and password change no longer write auth audit rows', async () => {
    // THESIS-14 (v79) dropped auth_audit_log together with its read/write
    // helpers, so there is no audit API left to observe. The flow below still
    // guards the login/logout/password-change endpoints.
    expect('queryAuthAuditLogs' in db).toBe(false);
    expect('logAuthEvent' in db).toBe(false);

    const firstCookie = await login();
    const logout = await request('POST', '/api/auth/logout', {
      cookie: firstCookie,
    });
    expect(logout.status).toBe(200);

    const secondCookie = await login();
    const changed = await request(
      'PUT',
      '/api/auth/password',
      { cookie: secondCookie },
      {
        current_password: loginPhrase,
        new_password: nextLoginPhrase,
      },
    );
    expect(changed.status).toBe(200);
  }, 30_000);
});

describe('frontend and source cleanup', () => {
  test('settings navigation only keeps runtime status under management', () => {
    const navSource = read('web/src/components/settings/SettingsNav.tsx');
    expect(navSource).not.toContain("key: 'registration'");
    expect(navSource).not.toContain("key: 'users'");
    expect(navSource).not.toContain('UserPlus');
    expect(navSource).not.toContain('UserCog');
    expect(navSource).toContain("key: 'monitor'");
  });
});
