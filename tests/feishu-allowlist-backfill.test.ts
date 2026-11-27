import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate DB to a temp dir
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-allowlist-test-'));
const tmpStoreDir = path.join(tmpDir, 'db');
const tmpGroupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(tmpStoreDir, { recursive: true });
fs.mkdirSync(tmpGroupsDir, { recursive: true });

vi.mock('../src/config.js', async () => {
  return {
    STORE_DIR: tmpStoreDir,
    GROUPS_DIR: tmpGroupsDir,
  };
});

const {
  initDatabase,
  setRegisteredGroup,
  getRegisteredGroup,
  deleteRegisteredGroup,
  backfillEmptyAllowlistsForChannelAccount,
  clearSenderAllowlist,
  getChannelMount,
  getAgentChannelMount,
} = await import('../src/db.js');

beforeAll(() => {
  initDatabase();
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// Backfill is scoped by channel account (one Bot = one account), not by user.
const ACCOUNT_A = 'account-a';
const ACCOUNT_B = 'account-b';
const OWNER_A = 'ou_aaaaaaaaaaaaaaaaaaaaaa';
const OWNER_B = 'ou_bbbbbbbbbbbbbbbbbbbbbb';

beforeEach(() => {
  // Wipe registered_groups via the public delete API for any jids the tests touch
  for (const jid of [
    'feishu:locked-1',
    'feishu:locked-2',
    'feishu:already-set',
    'feishu:unrestricted',
    'feishu:transfer-reset',
    'feishu:other-account-locked',
    'feishu:owner-projection',
    'web:owner-projection-workspace',
    'telegram:also-locked',
    'wechat:also-locked',
  ]) {
    deleteRegisteredGroup(jid);
  }
});

function makeGroup(
  jid: string,
  accountId: string,
  allowlist: string[] | null | undefined,
  ownerClaimSource?: 'transfer_reset',
) {
  setRegisteredGroup(jid, {
    name: jid,
    folder: `home-${accountId}`,
    added_at: new Date().toISOString(),
    channel_account_id: accountId,
    sender_allowlist: allowlist,
    owner_claim_source: ownerClaimSource,
  });
}

describe('backfillEmptyAllowlistsForChannelAccount', () => {
  test('updates locked groups to [ownerOpenId] and returns their jids', () => {
    makeGroup('feishu:locked-1', ACCOUNT_A, []);
    makeGroup('feishu:locked-2', ACCOUNT_A, []);

    const result = backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A);

    expect(result.sort()).toEqual(['feishu:locked-1', 'feishu:locked-2']);
    expect(getRegisteredGroup('feishu:locked-1')?.sender_allowlist).toEqual([
      OWNER_A,
    ]);
    expect(getRegisteredGroup('feishu:locked-2')?.sender_allowlist).toEqual([
      OWNER_A,
    ]);
    expect(getRegisteredGroup('feishu:locked-1')?.owner_im_id).toBe(OWNER_A);
    expect(getRegisteredGroup('feishu:locked-2')?.owner_im_id).toBe(OWNER_A);
    expect(getRegisteredGroup('feishu:locked-1')?.owner_claim_source).toBe(
      'auto_feishu',
    );
  });

  test('backfills a missing owner without replacing non-empty allowlist policy', () => {
    makeGroup('feishu:already-set', ACCOUNT_A, [OWNER_A]);
    makeGroup('feishu:unrestricted', ACCOUNT_A, null);

    const result = backfillEmptyAllowlistsForChannelAccount(
      ACCOUNT_A,
      'ou_new',
    );
    expect(result.sort()).toEqual([
      'feishu:already-set',
      'feishu:unrestricted',
    ]);
    expect(getRegisteredGroup('feishu:already-set')?.sender_allowlist).toEqual([
      OWNER_A,
    ]);
    expect(
      getRegisteredGroup('feishu:unrestricted')?.sender_allowlist,
    ).toBeUndefined();
    expect(getRegisteredGroup('feishu:already-set')?.owner_im_id).toBe(
      'ou_new',
    );
    expect(getRegisteredGroup('feishu:unrestricted')?.owner_im_id).toBe(
      'ou_new',
    );
  });

  test('updates owner identity in every durable channel-mount projection', () => {
    setRegisteredGroup('web:owner-projection-workspace', {
      name: 'Owner projection workspace',
      folder: 'owner-projection-workspace',
      added_at: new Date().toISOString(),
    });
    setRegisteredGroup('feishu:owner-projection', {
      name: 'Owner projection chat',
      folder: 'home-account-a',
      added_at: new Date().toISOString(),
      channel_account_id: ACCOUNT_A,
      target_main_jid: 'web:owner-projection-workspace',
      audience_mode: 'owner_only',
      sender_allowlist: [],
    });

    expect(getChannelMount('feishu:owner-projection')?.owner_im_id).toBeNull();
    expect(
      getAgentChannelMount('feishu:owner-projection')?.owner_im_id,
    ).toBeNull();

    expect(
      backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A),
    ).toContain('feishu:owner-projection');
    expect(getChannelMount('feishu:owner-projection')?.owner_im_id).toBe(
      OWNER_A,
    );
    expect(getAgentChannelMount('feishu:owner-projection')?.owner_im_id).toBe(
      OWNER_A,
    );
  });

  test("does not affect another channel account's locked groups", () => {
    makeGroup('feishu:locked-1', ACCOUNT_A, []);
    makeGroup('feishu:other-account-locked', ACCOUNT_B, []);

    backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A);

    expect(getRegisteredGroup('feishu:locked-1')?.sender_allowlist).toEqual([
      OWNER_A,
    ]);
    // ACCOUNT_B's group still locked
    expect(
      getRegisteredGroup('feishu:other-account-locked')?.sender_allowlist,
    ).toEqual([]);
  });

  test('does not touch non-Feishu channels even if locked', () => {
    makeGroup('feishu:locked-1', ACCOUNT_A, []);
    makeGroup('telegram:also-locked', ACCOUNT_A, []);
    makeGroup('wechat:also-locked', ACCOUNT_A, []);

    expect(
      backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A),
    ).toEqual(['feishu:locked-1']);
    expect(
      getRegisteredGroup('telegram:also-locked')?.sender_allowlist,
    ).toEqual([]);
    expect(getRegisteredGroup('wechat:also-locked')?.sender_allowlist).toEqual(
      [],
    );
  });

  test('does not clear credential-transfer quarantine', () => {
    makeGroup('feishu:transfer-reset', ACCOUNT_A, [], 'transfer_reset');

    expect(
      backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A),
    ).toEqual([]);
    expect(getRegisteredGroup('feishu:transfer-reset')).toMatchObject({
      owner_claim_source: 'transfer_reset',
      sender_allowlist: [],
    });
    expect(
      getRegisteredGroup('feishu:transfer-reset')?.owner_im_id,
    ).toBeUndefined();
  });

  test('returns empty array when nothing needs backfill', () => {
    expect(
      backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A),
    ).toEqual([]);
  });

  test('is idempotent: calling twice with same owner is a no-op the second time', () => {
    makeGroup('feishu:locked-1', ACCOUNT_A, []);

    const first = backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_A);
    const second = backfillEmptyAllowlistsForChannelAccount(ACCOUNT_A, OWNER_B);

    expect(first).toEqual(['feishu:locked-1']);
    expect(second).toEqual([]); // no longer empty array, so not picked up
    expect(getRegisteredGroup('feishu:locked-1')?.sender_allowlist).toEqual([
      OWNER_A,
    ]);
  });
});

describe('clearSenderAllowlist', () => {
  test('sets sender_allowlist to null/undefined (unrestricted)', () => {
    makeGroup('feishu:locked-1', ACCOUNT_A, []);
    expect(getRegisteredGroup('feishu:locked-1')?.sender_allowlist).toEqual([]);

    clearSenderAllowlist('feishu:locked-1');

    // parseGroupRow converts SQL NULL → undefined
    expect(
      getRegisteredGroup('feishu:locked-1')?.sender_allowlist,
    ).toBeUndefined();
  });

  test('clears even a populated allowlist', () => {
    makeGroup('feishu:already-set', ACCOUNT_A, [OWNER_A, OWNER_B]);

    clearSenderAllowlist('feishu:already-set');

    expect(
      getRegisteredGroup('feishu:already-set')?.sender_allowlist,
    ).toBeUndefined();
  });

  test('is a no-op for non-existent jid', () => {
    expect(() => clearSenderAllowlist('feishu:does-not-exist')).not.toThrow();
  });
});
