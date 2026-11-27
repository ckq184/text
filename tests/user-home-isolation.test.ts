import { afterAll, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTestUserRow } from './helpers/route-test-user.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'user-home-isolation-'));
const storeDir = path.join(tmpDir, 'db');
const groupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(storeDir, { recursive: true });
fs.mkdirSync(groupsDir, { recursive: true });

vi.mock('../src/config.js', async () => ({
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

const db = await import('../src/db.js');

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * THESIS-34：系统只有一个 Home 工作区。ensureUserHomeGroup 在已有 Home 时直接
 * 复用，不再按账号各建一个；getHomeGroup 不看 created_by。
 */
describe('unique home workspace', () => {
  test('reuses the existing home instead of creating one per account', () => {
    db.initDatabase();
    createTestUserRow(db, 'admin-one');

    const firstJid = db.ensureUserHomeGroup('admin-one', 'admin-one');
    const secondJid = db.ensureUserHomeGroup('admin-two', 'admin-two');

    expect(firstJid).toBe('web:main');
    expect(secondJid).toBe(firstJid);
    expect(db.getRegisteredGroup(firstJid)).toMatchObject({
      folder: 'main',
      created_by: 'admin-one',
      is_home: true,
      executionMode: 'host',
    });
    const homes = Object.values(db.getAllRegisteredGroups()).filter(
      (group) => group.is_home,
    );
    expect(homes).toHaveLength(1);
  });

  test('getHomeGroup does not consult created_by', () => {
    expect(db.getHomeGroup()?.jid).toBe('web:main');
    expect(db.getHomeGroup()?.created_by).toBe('admin-one');
  });

  test('on a legacy database with several homes, a web JID wins, then the oldest row', () => {
    db.setRegisteredGroup('feishu:oc_legacy_home', {
      name: 'Legacy IM home',
      folder: 'legacy-im-home',
      added_at: new Date(0).toISOString(),
      is_home: true,
    });
    db.setRegisteredGroup('web:home-late', {
      name: 'Late web home',
      folder: 'home-late',
      added_at: new Date(Date.now() + 60_000).toISOString(),
      is_home: true,
    });

    expect(db.getHomeGroup()?.jid).toBe('web:main');
  });

  test('an ownerless existing home is claimed by the account instead of staying ownerless', () => {
    // A legacy web:main row with no created_by (the oldest home, so it wins).
    db.setRegisteredGroup('web:main', {
      name: 'Main',
      folder: 'main',
      added_at: new Date(1).toISOString(),
      executionMode: 'host',
      is_home: true,
    });
    expect(db.getRegisteredGroup('web:main')?.created_by).toBeUndefined();

    expect(db.ensureUserHomeGroup('admin-one', 'admin-one')).toBe('web:main');
    expect(db.getRegisteredGroup('web:main')?.created_by).toBe('admin-one');
  });
});
