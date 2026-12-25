import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-thesis12-'));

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

const flaggedUsername = 'thesis12-flagged';
const flaggedPhrase = 'thesis12-flagged-pass';
const secondUsername = 'thesis12-account';
const secondPhrase = 'thesis12-account-pass';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'groups'), { recursive: true });
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: 'thesis12-flagged',
    username: flaggedUsername,
    password_hash: await hashPassword(flaggedPhrase),
    display_name: 'THESIS-12 Flagged',
    role: 'admin',
    status: 'active',
    created_at: now,
    updated_at: now,
    // 旧库可能残留的标记：机制删掉后不应再产生任何拦截。
    must_change_password: true,
  });
  db.createUser({
    id: 'thesis12-password',
    username: secondUsername,
    password_hash: await hashPassword(secondPhrase),
    display_name: 'THESIS-12 Password',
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
  const cookie = response.headers.get('set-cookie');
  return { response, cookie: cookie ? cookie.split(';')[0] : null };
}

describe('THESIS-12 强制改密机制已去掉', () => {
  test('登录响应与 /me 不再返回强制改密状态', async () => {
    const { response, cookie } = await login(flaggedUsername, flaggedPhrase);
    expect(response.status).toBe(200);
    expect(cookie).toBeTruthy();

    const loginBody = (await response.json()) as {
      user: Record<string, unknown>;
    };
    expect(loginBody.user).not.toHaveProperty('must_change_password');

    const me = await request('GET', '/api/auth/me', { cookie: cookie! });
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as { user: Record<string, unknown> };
    expect(meBody.user).not.toHaveProperty('must_change_password');
  });

  test('被标记账号不再被 HTTP 闸门拦住', async () => {
    // 先确认标记真的落在 DB 行上，避免将来映射变化让本用例静默退化。
    expect(db.getUserById('thesis12-flagged')?.must_change_password).toBe(true);

    const { response, cookie } = await login(flaggedUsername, flaggedPhrase);
    expect(response.status).toBe(200);
    expect(cookie).toBeTruthy();

    const protectedResponse = await request('GET', '/api/config/system', {
      cookie: cookie!,
    });
    expect(protectedResponse.status).toBe(200);
  });

  test('普通改密回归：改密后旧密码失效、新密码可登录', async () => {
    const newPhrase = 'thesis12-password-new';
    const { response, cookie } = await login(secondUsername, secondPhrase);
    expect(response.status).toBe(200);
    expect(cookie).toBeTruthy();

    const change = await request(
      'PUT',
      '/api/auth/password',
      { cookie: cookie! },
      { current_password: secondPhrase, new_password: newPhrase },
    );
    expect(change.status).toBe(200);
    const changeBody = (await change.json()) as {
      user: Record<string, unknown>;
    };
    expect(changeBody.user).not.toHaveProperty('must_change_password');

    const oldLogin = await login(secondUsername, secondPhrase);
    expect(oldLogin.response.status).toBe(401);
    const newLogin = await login(secondUsername, newPhrase);
    expect(newLogin.response.status).toBe(200);
  });
});
