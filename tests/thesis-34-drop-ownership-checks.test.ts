/**
 * THESIS-34 去数据归属：检查与过滤。
 *
 * 锁定四件事：
 * 1. 源码里不再有 Web 账号侧的归属判断（can*Group、owner-gate、*ForUser
 *    访问器、getUserHomeGroup、is_my_home、can_modify 等）。
 * 2. 归属检查收成"资源存在"检查：不存在的工作区仍 404，主工作区仍不可删，
 *    而归属列写的是谁不影响任何操作。
 * 3. 读路径不再按归属列过滤；写路径仍填归属列。
 * 4. 任务输出仍路由到 IM，宿主机执行闸门改看唯一账号。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';
import {
  asRouteTestUser,
  createTestUserRow,
} from './helpers/route-test-user.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thesis-34-ownership-'));
const tmpStoreDir = path.join(tmpDir, 'db');
const tmpGroupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(tmpStoreDir, { recursive: true });
fs.mkdirSync(tmpGroupsDir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmpDir,
    STORE_DIR: tmpStoreDir,
    GROUPS_DIR: tmpGroupsDir,
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: process.env.CKQCLAW_TEST_USER_ID ?? 'alice',
      username: 'alice',
      role: 'admin',
      status: 'active',
    });
    return next();
  },
}));

// groups.ts statically imports these from web.js; mock them so importing the
// route module doesn't pull in the full Hono app + every route's middleware.
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: () => {},
  invalidateAllowedUserCache: () => {},
}));

const groupRoutes = (await import('../src/routes/groups.js')).default;
const db = await import('../src/db.js');
const webContext = await import('../src/web-context.js');
const taskRouting = await import('../src/task-routing.js');
const { canExecuteOnHost } = await import('../src/host-execution-policy.js');

const ACCOUNT_ID = 'alice';
/** A second account id standing in for legacy rows owned by someone else. */
const LEGACY_OWNER_ID = 'retired-account';
const HOME_JID = 'web:main';
const HOME_FOLDER = 'main';
const OTHER_JID = 'web:legacy-owned';
const OTHER_FOLDER = 'legacy-owned';

function seedRegisteredGroup(
  jid: string,
  folder: string,
  extra: Record<string, unknown> = {},
): void {
  db.setRegisteredGroup(jid, {
    name: jid,
    folder,
    added_at: new Date().toISOString(),
    executionMode: 'container',
    is_home: false,
    ...extra,
  } as any);
  fs.mkdirSync(path.join(tmpGroupsDir, folder), { recursive: true });
}

async function request(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  routePath: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const init: RequestInit = { method };
  if (body) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await groupRoutes.request(routePath, init);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const encodedHome = `/${encodeURIComponent(HOME_JID)}`;
const encodedOther = `/${encodeURIComponent(OTHER_JID)}`;

beforeAll(() => {
  db.initDatabase();
  webContext.setWebDeps({
    queue: {
      stopGroup: async () => {},
      interruptQuery: () => false,
      restartGroup: async () => {},
      listDescendantJids: () => [],
    },
    getSessions: () => ({}),
    setLastAgentTimestamp: () => {},
    getRegisteredGroups: () => ({}),
  } as unknown as Parameters<typeof webContext.setWebDeps>[0]);
});

afterAll(() => {
  removeTmpDirRecursive(tmpDir, [db.closeDatabase]);
});

// ─── 1. 源码扫描 ───────────────────────────────────────────────────────────

const REMOVED_IDENTIFIERS = [
  'canAccessGroup',
  'canModifyGroup',
  'canDeleteGroup',
  'groupAccessDeniedResponse',
  'getUserHomeGroup',
  'is_my_home',
  'owner-gate',
  'checkOwnerActive',
  'resolveTaskOwner',
  'getGroupsByOwner',
  'hasCreatedBy',
  'getAgentProfileForUser',
  'listAgentProfilesForUser',
  'getAgentBuilderDraftForUser',
  'listReadyAgentBuilderDraftsForUser',
  'getChannelAccountForUser',
  'listChannelAccountsForUser',
  'findEmptyAllowlistFeishuGroupsForUser',
  'backfillEmptyAllowlistsForUser',
  'getUserPinnedGroups',
  'isAdminHostOnlyOwner',
  'can_modify',
  'ownerUsername',
  'missing_owner',
];

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('THESIS-34 source contract', () => {
  const sources = ['src', 'web/src'].flatMap((dir) =>
    listSourceFiles(path.join(process.cwd(), dir)),
  );

  test.each(REMOVED_IDENTIFIERS)(
    'identifier %s is gone from src/ and web/src/',
    (identifier) => {
      const pattern = new RegExp(`\\b${identifier}\\b`);
      const offenders = sources
        .filter((file) => pattern.test(fs.readFileSync(file, 'utf8')))
        .map((file) => path.relative(process.cwd(), file));
      expect(offenders, identifier).toEqual([]);
    },
  );

  test('owner-gate and task-utils modules are deleted', () => {
    expect(fs.existsSync(path.join(process.cwd(), 'src/owner-gate.ts'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(process.cwd(), 'src/task-utils.ts'))).toBe(
      false,
    );
  });
});

// ─── 2. 全新库没有账号；随后建唯一账号 ─────────────────────────────────

describe('fresh database', () => {
  test('has no active account, so host execution is refused', () => {
    expect(db.getActiveAccount()).toBeUndefined();
    expect(canExecuteOnHost(db.getActiveAccount())).toBe(false);
  });
});

// ─── 3. 路由：存在性检查与主工作区保护 ───────────────────────────────────

describe('workspace routes collapse ownership checks into existence checks', () => {
  beforeAll(() => {
    // 运行时路径（重置会话等）会解析内置档案，需要唯一账号已存在。
    createTestUserRow(db, ACCOUNT_ID);
  });

  test('unknown workspace still returns 404 on every resource route', async () => {
    asRouteTestUser(ACCOUNT_ID);
    const missing = `/${encodeURIComponent('web:does-not-exist')}`;
    for (const [method, suffix, body] of [
      ['GET', '/messages', undefined],
      ['DELETE', '', undefined],
      ['GET', '/delete-impact', undefined],
      ['POST', '/stop', undefined],
      ['POST', '/interrupt', undefined],
      ['POST', '/reset-session', undefined],
      ['POST', '/clear-history', undefined],
      ['GET', '/env', undefined],
      ['PUT', '/env', {}],
      ['PATCH', '', { name: 'renamed' }],
    ] as const) {
      const { status } = await request(method, `${missing}${suffix}`, body);
      expect(status, `${method} ${suffix || '/'}`).toBe(404);
    }
  });

  test('home workspace cannot be deleted (delete and preflight stay 404)', async () => {
    asRouteTestUser(ACCOUNT_ID);
    seedRegisteredGroup(HOME_JID, HOME_FOLDER, {
      created_by: LEGACY_OWNER_ID,
      is_home: true,
      executionMode: 'host',
    });
    const removed = await request('DELETE', encodedHome);
    expect(removed.status).toBe(404);
    expect(db.getRegisteredGroup(HOME_JID)?.is_home).toBe(true);
    const preflight = await request('GET', `${encodedHome}/delete-impact`);
    expect(preflight.status).toBe(404);
  });

  test('workspace routes no longer consult created_by', async () => {
    asRouteTestUser(ACCOUNT_ID);
    seedRegisteredGroup(OTHER_JID, OTHER_FOLDER, {
      created_by: LEGACY_OWNER_ID,
    });

    expect((await request('GET', `${encodedOther}/messages`)).status).toBe(200);
    expect((await request('POST', `${encodedOther}/stop`)).status).toBe(200);
    expect((await request('POST', `${encodedOther}/interrupt`)).status).toBe(
      200,
    );
    expect(
      (await request('POST', `${encodedOther}/reset-session`)).status,
    ).toBe(200);
    expect((await request('GET', `${encodedOther}/env`)).status).toBe(200);
    expect(
      (
        await request('PUT', `${encodedOther}/env`, {
          anthropicModel: 'example-model',
        })
      ).status,
    ).toBe(200);
    const renamed = await request('PATCH', encodedOther, { name: 'renamed' });
    expect(renamed.status).toBe(200);
    expect(db.getRegisteredGroup(OTHER_JID)?.name).toBe('renamed');
  });

  test('a workspace with no created_by at all is operable too', async () => {
    asRouteTestUser(ACCOUNT_ID);
    seedRegisteredGroup('web:ownerless', 'ownerless');
    expect(
      (await request('POST', `/${encodeURIComponent('web:ownerless')}/stop`))
        .status,
    ).toBe(200);
  });

  test('list payload uses is_home and drops is_my_home / can_modify', async () => {
    asRouteTestUser(ACCOUNT_ID);
    const { status, body } = await request('GET', '/');
    expect(status).toBe(200);
    const home = body.groups[HOME_JID];
    expect(home.is_home).toBe(true);
    expect(home).not.toHaveProperty('is_my_home');
    expect(home).not.toHaveProperty('can_modify');
    // Legacy rows owned by another account id are listed like any other.
    expect(body.groups[OTHER_JID].name).toBe('renamed');
    for (const item of Object.values(body.groups)) {
      expect(item).not.toHaveProperty('is_my_home');
      expect(item).not.toHaveProperty('can_modify');
    }
  });
});

// ─── 4. 唯一账号与宿主机执行闸门 ─────────────────────────────────────────

describe('unique account', () => {
  test('getActiveAccount returns the oldest active account and skips disabled ones', () => {
    expect(db.getActiveAccount()?.id).toBe(ACCOUNT_ID);
    expect(canExecuteOnHost(db.getActiveAccount())).toBe(true);

    createTestUserRow(db, LEGACY_OWNER_ID);
    // Two active rows (a legacy database): the oldest one is the account.
    expect(db.getActiveAccount()?.id).toBe(ACCOUNT_ID);

    db.updateUserFields(ACCOUNT_ID, { status: 'disabled' });
    expect(db.getActiveAccount()?.id).toBe(LEGACY_OWNER_ID);

    db.updateUserFields(LEGACY_OWNER_ID, { status: 'disabled' });
    expect(db.getActiveAccount()).toBeUndefined();
    expect(canExecuteOnHost(db.getActiveAccount())).toBe(false);

    db.updateUserFields(ACCOUNT_ID, { status: 'active' });
    expect(db.getActiveAccount()?.id).toBe(ACCOUNT_ID);
  });
});

// ─── 5. 读路径不按归属列过滤，写路径仍填归属列 ───────────────────────────

describe('db accessors ignore ownership columns on read and still fill them on write', () => {
  test('home group lookup returns the unique home regardless of created_by', () => {
    // Seeded by the route tests above with created_by = LEGACY_OWNER_ID.
    expect(db.getHomeGroup()?.jid).toBe(HOME_JID);
    expect(db.getHomeGroup()?.folder).toBe(HOME_FOLDER);
    expect(db.ensureUserHomeGroup(ACCOUNT_ID, 'alice')).toBe(HOME_JID);
    expect(db.getRegisteredGroup(HOME_JID)?.created_by).toBe(LEGACY_OWNER_ID);
  });

  test('agent profiles are listed and resolved without an owner argument', () => {
    const legacy = db.createAgentProfile({
      profileId: 'profile-legacy',
      ownerUserId: LEGACY_OWNER_ID,
      name: 'Legacy profile',
    });
    expect(legacy.owner_user_id).toBe(LEGACY_OWNER_ID);

    const builtin = db.getOrCreateDefaultAgentProfile();
    expect(builtin.owner_user_id).toBe(ACCOUNT_ID);
    expect(db.getOrCreateDefaultAgentProfile().id).toBe(builtin.id);
    expect(db.listAgentProfiles().map((profile) => profile.id)).toEqual(
      expect.arrayContaining([builtin.id, legacy.id]),
    );
    expect(db.getActiveAgentProfile(legacy.id)?.name).toBe('Legacy profile');
    expect(
      db.updateAgentProfile(legacy.id, { name: 'Renamed profile' }),
    ).toMatchObject({
      id: legacy.id,
      name: 'Renamed profile',
      owner_user_id: LEGACY_OWNER_ID,
    });
    expect(db.archiveAgentProfile(legacy.id)).toBe('ok');
    expect(db.getActiveAgentProfile(legacy.id)).toBeUndefined();
  });

  test('channel accounts are listed without an owner argument', () => {
    const legacy = db.createChannelAccount({
      id: 'account-legacy',
      owner_user_id: LEGACY_OWNER_ID,
      provider: 'feishu',
      name: 'legacy-bot',
      secret_ref: 'secret/legacy',
      is_legacy_default: true,
    });
    db.createChannelAccount({
      id: 'account-current',
      owner_user_id: ACCOUNT_ID,
      provider: 'feishu',
      name: 'current-bot',
      secret_ref: 'secret/current',
    });

    expect(db.listChannelAccounts().map((account) => account.id)).toEqual(
      expect.arrayContaining([legacy.id, 'account-current']),
    );
    // The first account of a provider is the default, whoever "owned" it.
    expect(db.getDefaultChannelAccount('feishu')?.id).toBe(legacy.id);
    expect(db.getLegacyChannelAccount('feishu')?.id).toBe(legacy.id);

    expect(
      db.updateChannelAccount('account-current', { is_default: true }),
    ).toMatchObject({ id: 'account-current', is_default: true });
    expect(db.getDefaultChannelAccount('feishu')?.id).toBe('account-current');
    expect(db.deleteChannelAccount('account-legacy')).toBe(true);
    expect(db.listChannelAccounts().map((account) => account.id)).toEqual([
      'account-current',
    ]);
  });

  test('pins are read without an owner argument and keep their writer', () => {
    db.pinGroup(LEGACY_OWNER_ID, OTHER_JID);
    db.pinGroup(ACCOUNT_ID, HOME_JID);
    expect(Object.keys(db.getPinnedGroups()).sort()).toEqual(
      [HOME_JID, OTHER_JID].sort(),
    );
    db.unpinGroup(LEGACY_OWNER_ID, OTHER_JID);
    expect(Object.keys(db.getPinnedGroups())).toEqual([HOME_JID]);
  });
});

// ─── 6. 任务输出仍路由到 IM ──────────────────────────────────────────────

describe('scheduled-task output routing', () => {
  const routingDeps = {
    getTaskById: (taskId: string) =>
      taskId === 'task-direct'
        ? { notify_channels: ['feishu'], chat_jid: 'feishu:chat-1' }
        : taskId === 'task-broadcast'
          ? { notify_channels: ['qq'], chat_jid: null }
          : null,
    getChannelType: (jid: string) =>
      jid.startsWith('feishu:')
        ? 'feishu'
        : jid.startsWith('qq:')
          ? 'qq'
          : null,
  };

  test('non-task messages are not routed', () => {
    expect(
      taskRouting.resolveTaskRoutingDecision({}, null, routingDeps),
    ).toEqual({ mode: 'none' });
  });

  test('a task bound to an IM chat is routed directly to it', () => {
    expect(
      taskRouting.resolveTaskRoutingDecision(
        { taskId: 'task-direct' },
        null,
        routingDeps,
      ),
    ).toEqual({
      mode: 'direct',
      taskChatJid: 'feishu:chat-1',
      notifyChannels: ['feishu'],
      effectiveTaskId: 'task-direct',
    });
  });

  test('a task without a direct IM target fans out by notify_channels', () => {
    expect(
      taskRouting.resolveTaskRoutingDecision(
        { isScheduledTask: true, taskId: 'task-broadcast' },
        'legacy-run-id',
        routingDeps,
      ),
    ).toEqual({
      mode: 'broadcast',
      notifyChannels: ['qq'],
      effectiveTaskId: 'task-broadcast',
    });
    expect(
      taskRouting.resolveTaskRoutingDecision(
        { isScheduledTask: true },
        'legacy-run-id',
        routingDeps,
      ),
    ).toEqual({
      mode: 'broadcast',
      notifyChannels: undefined,
      effectiveTaskId: 'legacy-run-id',
    });
  });

  test('broadcast fans out to the IM groups bound to the emitting workspace', () => {
    const sent: string[] = [];
    taskRouting.broadcastToOwnerIMChannels(
      ACCOUNT_ID,
      'legacy-owned',
      new Set(),
      (jid) => sent.push(jid),
      null,
      {
        getConnectedChannelTypes: () => ['feishu', 'qq'],
        getGroups: () => [
          { jid: 'feishu:bound-by-folder', folder: 'legacy-owned' },
          { jid: 'feishu:home-chat', folder: 'main' },
          {
            jid: 'qq:bound-by-target',
            folder: 'main',
            target_main_jid: 'web:legacy-owned',
          },
        ],
        getChannelType: routingDeps.getChannelType,
        resolveJidFolder: (jid: string) =>
          jid === 'web:legacy-owned' ? 'legacy-owned' : null,
      },
    );
    expect(sent).toEqual(['feishu:bound-by-folder', 'qq:bound-by-target']);
  });
});
