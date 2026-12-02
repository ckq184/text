import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import Database from 'better-sqlite3';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import {
  asOwnerProfileRouteUser,
  createTestUserRow,
} from './helpers/route-test-user.js';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'routes-ckqclaw-owner-profile-'),
);
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    const id = process.env.CKQCLAW_OWNER_PROFILE_ROUTE_USER ?? 'route-owner';
    c.set('user', {
      id,
      username: id,
      display_name: id,
      role: 'admin',
      status: 'active',
      must_change_password: false,
    });
    return next();
  },
}));

const db = await import('../src/db.js');
const memoryStore = await import('../src/memory-store.js');
const ownerProfileStore = await import('../src/owner-profile-store.js');
const memoryRoutes = (await import('../src/routes/memory.js')).default;

const OWNER_ID = 'route-owner';
let skipHomeJid: string;

function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function genericMemoryRequest(
  workspaceJid: string,
  suffix: string,
  method: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await memoryRoutes.request(
    `/workspaces/${encodeURIComponent(workspaceJid)}/items${suffix}`,
    {
      method,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  return {
    status: response.status,
    body: await response.json().catch(() => ({})),
  };
}

beforeAll(() => {
  db.initDatabase();
  createTestUserRow(db, OWNER_ID);

  skipHomeJid = 'web:route-owner-skip-home';
  db.setRegisteredGroup(skipHomeJid, {
    name: 'Skip onboarding Home',
    folder: 'route-owner-skip-home',
    added_at: new Date().toISOString(),
    created_by: OWNER_ID,
    is_home: true,
  });
  db.assignWorkspaceAgentProfile(
    'route-owner-skip-home',
    db.getOrCreateDefaultAgentProfile().id,
  );
});

afterEach(() => {
  delete process.env.CKQCLAW_OWNER_PROFILE_ROUTE_USER;
  delete process.env.CKQCLAW_OWNER_PROFILE_ROUTE_ROLE;
});

afterAll(() => {
  if (db.isDatabaseInitialized()) db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Workspace Memory reserved CKQClaw owner item', () => {
  test('generic Workspace Memory API cannot create, update, or forget the reserved item', async () => {
    asOwnerProfileRouteUser(OWNER_ID);
    ownerProfileStore.setCkqclawOwnerPreferredAddress({
      workspaceJid: skipHomeJid,
      preferredAddress: '专用称呼',
      expectedRevision: 0,
      context: {
        actorId: OWNER_ID,
        sourceType: 'web_user',
        sourceId: `api:${skipHomeJid}:owner-profile`,
        observedAt: new Date().toISOString(),
      },
    });

    const genericCreate = await genericMemoryRequest(skipHomeJid, '', 'POST', {
      kind: 'fact',
      content: 'generic create',
      canonicalKey: memoryStore.CKQCLAW_OWNER_PREFERRED_ADDRESS_CANONICAL_KEY,
    });
    expect(genericCreate).toMatchObject({
      status: 400,
      body: { error: 'reserved_canonical_key' },
    });

    const raw = new Database(path.join(storeDir, 'messages.db'));
    const item = raw
      .prepare(
        `SELECT id, store_id, revision
         FROM workspace_memory_items
         WHERE workspace_jid = ? AND canonical_key = ?`,
      )
      .get(
        skipHomeJid,
        memoryStore.CKQCLAW_OWNER_PREFERRED_ADDRESS_CANONICAL_KEY,
      ) as { id: string; store_id: string; revision: number };
    const legacyCreateKey = 'route-legacy-generic-create-replay';
    const legacyUpdateKey = 'route-legacy-generic-update-replay';
    const legacyForgetKey = 'route-legacy-generic-forget-replay';
    const legacyUpdatePatch = { content: 'legacy replay update' };
    const legacyUpdateHash = requestHash({
      itemId: item.id,
      expectedRevision: item.revision,
      patch: legacyUpdatePatch,
    });
    const legacyForgetHash = requestHash({
      itemId: item.id,
      expectedRevision: item.revision,
      reason: null,
    });
    raw
      .prepare(
        `UPDATE workspace_memory_items
       SET create_idempotency_key = ?, create_request_hash = NULL
       WHERE id = ?`,
      )
      .run(legacyCreateKey, item.id);
    const leakedReplay = JSON.stringify({
      store: { id: item.store_id, workspaceJid: skipHomeJid, revision: 1 },
      item: {
        id: item.id,
        workspaceJid: skipHomeJid,
        canonicalKey: memoryStore.CKQCLAW_OWNER_PREFERRED_ADDRESS_CANONICAL_KEY,
        content: '专用称呼',
        revision: item.revision,
      },
    });
    raw
      .prepare(
        `INSERT INTO workspace_memory_mutation_requests (
        store_id, idempotency_key, operation, item_id, request_hash,
        response_json, created_at
      ) VALUES
        (?, ?, 'update', ?, ?, ?, ?),
        (?, ?, 'forget', ?, ?, ?, ?)`,
      )
      .run(
        item.store_id,
        legacyUpdateKey,
        item.id,
        legacyUpdateHash,
        leakedReplay,
        '2026-07-28T15:00:00.000Z',
        item.store_id,
        legacyForgetKey,
        item.id,
        legacyForgetHash,
        leakedReplay,
        '2026-07-28T15:00:00.000Z',
      );
    raw.close();

    const genericUpdate = await genericMemoryRequest(
      skipHomeJid,
      `/${item.id}`,
      'PATCH',
      {
        expectedRevision: item.revision,
        content: 'generic update',
      },
    );
    const genericForget = await genericMemoryRequest(
      skipHomeJid,
      `/${item.id}`,
      'DELETE',
      { expectedRevision: item.revision },
    );
    for (const response of [genericUpdate, genericForget]) {
      expect(response).toMatchObject({
        status: 400,
        body: { error: 'reserved_canonical_key' },
      });
    }

    const legacyCreateReplay = await genericMemoryRequest(
      skipHomeJid,
      '',
      'POST',
      {
        kind: 'fact',
        content: 'ordinary generic create replay',
        idempotencyKey: legacyCreateKey,
      },
    );
    const legacyUpdateReplay = await genericMemoryRequest(
      skipHomeJid,
      `/${item.id}`,
      'PATCH',
      {
        expectedRevision: item.revision,
        content: legacyUpdatePatch.content,
        idempotencyKey: legacyUpdateKey,
      },
    );
    const legacyForgetReplay = await genericMemoryRequest(
      skipHomeJid,
      `/${item.id}`,
      'DELETE',
      {
        expectedRevision: item.revision,
        idempotencyKey: legacyForgetKey,
      },
    );
    for (const response of [
      legacyCreateReplay,
      legacyUpdateReplay,
      legacyForgetReplay,
    ]) {
      expect(response).toMatchObject({
        status: 400,
        body: { error: 'reserved_canonical_key' },
      });
      expect(JSON.stringify(response.body)).not.toContain('专用称呼');
    }
  });
});
