import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'thesis-23-retired-routes-'),
);

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: root,
    STORE_DIR: path.join(root, 'db'),
    GROUPS_DIR: path.join(root, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'thesis-23-user',
      username: 'thesis-23-user',
      role: 'admin',
      status: 'active',
    });
    return next();
  },
}));

const memoryRoutes = (await import('../src/routes/memory.js')).default;
const monitorRoutes = (await import('../src/routes/monitor.js')).default;

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('retired placeholder routes are not registered', () => {
  test.each(['/sources', '/search', '/file', '/global'])(
    'legacy memory route %s returns 404',
    async (legacyPath) => {
      for (const method of ['GET', 'POST']) {
        const response = await memoryRoutes.request(legacyPath, { method });
        expect(response.status).toBe(404);
      }
    },
  );

  test('workspace switch-provider returns 404', async () => {
    const response = await monitorRoutes.request(
      '/status/groups/some-workspace/switch-provider',
      { method: 'POST' },
    );
    expect(response.status).toBe(404);
  });
});
