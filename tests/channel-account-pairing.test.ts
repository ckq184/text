import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'channel-pairing-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'pair-owner',
      username: 'owner',
      role: 'admin',
    });
    return next();
  },
}));

const db = await import('../src/db.js');
const pairing = await import('../src/channel-pairing.js');
const routeModule = await import('../src/routes/channel-accounts.js');
const routes = routeModule.default;
const removeImGroupRecord = vi.fn(async (jid: string) => {
  db.deleteRegisteredGroup(jid);
  db.deleteChatHistory(jid);
});
routeModule.injectChannelAccountDeps({
  reloadChannelAccount: async () => true,
  disconnectChannelAccount: async () => undefined,
  removeImGroupRecord,
});

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

type PairingProvider = 'qq' | 'wechat';

function credentialsFor(provider: PairingProvider, name: string) {
  switch (provider) {
    case 'qq':
      return { appId: `${name}-id`, appSecret: `${name}-secret` };
    case 'wechat':
      return {};
  }
}

async function create(provider: PairingProvider, name: string) {
  const credentials = credentialsFor(provider, name);
  const response = await routes.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider, name, enabled: false, credentials }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as any).account;
}

function register(jid: string, accountId: string, name: string) {
  db.setRegisteredGroup(jid, {
    name,
    folder: `folder-${accountId}`,
    added_at: new Date().toISOString(),
    created_by: 'pair-owner',
    channel_account_id: accountId,
    target_main_jid: `web:folder-${accountId}`,
  });
}

describe('account-scoped channel pairing', () => {
  test('codes are independent between accounts, rotate per account, and are single-use', () => {
    const first = pairing.generatePairingCode('bot-a');
    const second = pairing.generatePairingCode('bot-b');
    expect(first.code).not.toBe(second.code);

    const replacement = pairing.generatePairingCode('bot-a');
    expect(pairing.verifyPairingCode(first.code)).toBeNull();
    expect(pairing.verifyPairingCode(second.code)).toEqual({
      accountId: 'bot-b',
    });
    expect(pairing.verifyPairingCode(second.code)).toBeNull();
    expect(pairing.verifyPairingCode(replacement.code.toLowerCase())).toEqual({
      accountId: 'bot-a',
    });
    expect(pairing.verifyPairingCode(replacement.code)).toBeNull();
  });

  test.each(['qq', 'wechat'] as const)(
    '%s pairing API returns an account-bound code',
    async (provider) => {
      const first = await create(provider, `${provider}-first`);
      const second = await create(provider, `${provider}-second`);
      const firstResponse = await routes.request(`/${first.id}/pairing-code`, {
        method: 'POST',
      });
      const secondResponse = await routes.request(
        `/${second.id}/pairing-code`,
        {
          method: 'POST',
        },
      );
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      const firstCode = ((await firstResponse.json()) as any).code;
      const secondCode = ((await secondResponse.json()) as any).code;
      expect(pairing.verifyPairingCode(firstCode)).toEqual({
        accountId: first.id,
      });
      expect(pairing.verifyPairingCode(secondCode)).toEqual({
        accountId: second.id,
      });
    },
  );

  test('list and unpair never cross account boundaries', async () => {
    const first = await create('qq', 'list-first');
    const second = await create('qq', 'list-second');
    const firstJid = `qq:same-external#account:${first.id}`;
    const secondJid = `qq:same-external#account:${second.id}`;
    register(firstJid, first.id, 'First bot chat');
    register(secondJid, second.id, 'Second bot chat');

    const firstList = await routes.request(`/${first.id}/paired-chats`);
    const secondList = await routes.request(`/${second.id}/paired-chats`);
    expect((await firstList.json()) as any).toMatchObject({
      chats: [{ jid: firstJid, name: 'First bot chat' }],
    });
    expect((await secondList.json()) as any).toMatchObject({
      chats: [{ jid: secondJid, name: 'Second bot chat' }],
    });

    const crossAccount = await routes.request(
      `/${first.id}/paired-chats/${encodeURIComponent(secondJid)}`,
      { method: 'DELETE' },
    );
    expect(crossAccount.status).toBe(403);
    expect(db.getRegisteredGroup(secondJid)).toBeDefined();

    const removed = await routes.request(
      `/${first.id}/paired-chats/${encodeURIComponent(firstJid)}`,
      { method: 'DELETE' },
    );
    expect(removed.status).toBe(200);
    expect(removeImGroupRecord).toHaveBeenCalledWith(
      firstJid,
      expect.stringContaining(`channel account ${first.id}`),
    );
    expect(db.getRegisteredGroup(firstJid)).toBeUndefined();
    expect(db.getRegisteredGroup(secondJid)).toBeDefined();
  });

  test('deleteMessagesForChatJid rolls back messages when the chats delete aborts', () => {
    const jid = 'web:atomicity-regression';
    db.ensureChatExists(jid);
    db.storeMessageDirect(
      'atomicity-message-1',
      jid,
      'tester',
      'Tester',
      'rollback probe',
      new Date().toISOString(),
      false,
    );

    const raw = new Database(path.join(tmp, 'db', 'messages.db'));
    try {
      raw.exec(`
        CREATE TRIGGER abort_chat_delete
        BEFORE DELETE ON chats
        WHEN OLD.jid = '${jid}'
        BEGIN
          SELECT RAISE(ABORT, 'chat delete blocked');
        END;
      `);

      expect(() => db.deleteMessagesForChatJid(jid)).toThrow(
        /chat delete blocked/,
      );
      expect(db.getMessagesPage(jid)).toHaveLength(1);
      expect(db.getAllChats().some((chat) => chat.jid === jid)).toBe(true);
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS abort_chat_delete');
      raw.close();
      db.deleteMessagesForChatJid(jid);
    }
  });

  test('paired-chat removal delegates cache and database cleanup to the lifecycle service', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src/routes/channel-accounts.ts'),
      'utf8',
    );
    const endpoint = source.slice(
      source.indexOf("routes.delete('/:id/paired-chats/:jid'"),
      source.indexOf("routes.post('/:id/disconnect'"),
    );
    expect(endpoint).toContain('deps.removeImGroupRecord');
    expect(endpoint).not.toContain('deleteRegisteredGroup(');
    expect(endpoint).not.toContain('deleteChatHistory(');
  });

  test('Feishu keeps its owner/group authorization and rejects pairing endpoints', async () => {
    const response = await routes.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'feishu',
        name: 'Feishu owner authorization',
        enabled: false,
        credentials: { appId: 'feishu-id', appSecret: 'feishu-secret' },
      }),
    });
    const account = ((await response.json()) as any).account;
    const pairingResponse = await routes.request(
      `/${account.id}/pairing-code`,
      {
        method: 'POST',
      },
    );
    expect(pairingResponse.status).toBe(409);
  });
});
