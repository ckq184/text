/**
 * Resource-level check for POST /:jid/stop and /:jid/interrupt.
 *
 * Both routes act on any existing workspace of the signed-in account; a
 * workspace that does not exist is 404. THESIS-34: ownership is not consulted.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import { asRouteTestUser } from './helpers/route-test-user.js';

const SHARED_TMP =
  process.env.CKQCLAW_TEST_DATA_DIR ??
  (() => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-stop-interrupt-'));
    process.env.CKQCLAW_TEST_DATA_DIR = d;
    return d;
  })();

const tmpDataDir = SHARED_TMP;

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const dataDir = process.env.CKQCLAW_TEST_DATA_DIR!;
  return {
    ...real,
    DATA_DIR: dataDir,
    GROUPS_DIR: path.join(dataDir, 'groups'),
    STORE_DIR: path.join(dataDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock('../src/middleware/auth.ts', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    authMiddleware: async (c: any, next: any) => {
      c.set('user', {
        id: process.env.CKQCLAW_TEST_USER_ID ?? 'alice',
        username: 'alice',
        role: (process.env.CKQCLAW_TEST_USER_ROLE ?? 'admin') as 'admin',
      });
      return next();
    },
  };
});

// groups.ts statically imports these from web.js — mock so importing the route
// module doesn't pull in the full Hono app + WebSocket.
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: () => {},
}));

const groupRoutesModule = await import('../src/routes/groups.js');
const db = await import('../src/db.js');
const webContext = await import('../src/web-context.js');

const groupRoutes = groupRoutesModule.default;

const ACCOUNT_ID = 'alice';
const GROUP_JID = 'web:stop-interrupt-group';
const GROUP_FOLDER = 'stop-interrupt-group';

function seedTestGroup(): void {
  db.setRegisteredGroup(GROUP_JID, {
    name: 'Stop/Interrupt ACL Group',
    folder: GROUP_FOLDER,
    added_at: new Date().toISOString(),
    executionMode: 'container',
    created_by: ACCOUNT_ID,
    is_home: false,
  } as any);
}

async function post(
  pathSuffix: string,
): Promise<{ status: number; body: any }> {
  const res = await groupRoutes.request(
    `/${encodeURIComponent(GROUP_JID)}${pathSuffix}`,
    { method: 'POST' },
  );
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmpDataDir, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmpDataDir, 'groups'), { recursive: true });
  db.initDatabase();
  webContext.setWebDeps({
    queue: {
      stopGroup: async () => {},
      interruptQuery: () => false,
    },
  } as unknown as Parameters<typeof webContext.setWebDeps>[0]);
});

beforeEach(() => {
  try {
    db.deleteRegisteredGroup(GROUP_JID);
  } catch {
    /* ignore */
  }
});

afterEach(() => {
  delete process.env.CKQCLAW_TEST_USER_ID;
  delete process.env.CKQCLAW_TEST_USER_ROLE;
});

for (const route of ['/stop', '/interrupt'] as const) {
  describe(`POST /:jid${route} resource-level check`, () => {
    test('an existing workspace is allowed (200)', async () => {
      seedTestGroup();
      asRouteTestUser(ACCOUNT_ID);
      const { status } = await post(route);
      expect(status).toBe(200);
    });

    test('a workspace that does not exist gets 404', async () => {
      asRouteTestUser(ACCOUNT_ID);
      const { status, body } = await post(route);
      expect(status).toBe(404);
      expect(body.error).toMatch(/not found/i);
    });
  });
}
