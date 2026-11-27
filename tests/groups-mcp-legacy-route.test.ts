import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'ckqclaw-groups-mcp-legacy-route-'),
);

// 避免真实 config 模块在加载时创建 data/config/session-secret.key。
vi.stubEnv('WEB_SESSION_SECRET', 'thesis-23-test-secret');

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: root,
    GROUPS_DIR: path.join(root, 'groups'),
    isDockerAvailable: () => false,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'alice',
      username: 'alice',
      role: 'admin',
    });
    return next();
  },
}));
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: vi.fn(),
  invalidateAllowedUserCache: vi.fn(),
}));

const groupRoutes = (await import('../src/routes/groups.js')).default;

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

// THESIS-23：ISSUE-07 留下的 410 占位路由已删除。路径不再注册，
// 由 Hono 返回默认 404；仍不触达数据库，也不返回假成功或旧占位说明。
async function expectBare404(response: Response) {
  expect(response.status).toBe(404);
  expect(await response.text()).not.toMatch(
    /never persisted|MCP configuration|410/i,
  );
}

describe('retired workspace MCP routes return 404', () => {
  test('GET /api/groups/:jid/mcp is not registered', async () => {
    const response = await groupRoutes.request('/web:some-group/mcp');
    await expectBare404(response);
  });

  test('PUT /api/groups/:jid/mcp is not registered', async () => {
    const response = await groupRoutes.request('/web:some-group/mcp', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mcp_mode: 'custom', selected_mcps: ['x'] }),
    });
    await expectBare404(response);
  });

  test('404 is returned for any jid, including ones that do not exist (no DB probe)', async () => {
    const get = await groupRoutes.request('/web:does-not-exist/mcp');
    await expectBare404(get);
    const put = await groupRoutes.request('/web:does-not-exist/mcp', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mcp_mode: 'inherit' }),
    });
    await expectBare404(put);
  });
});
