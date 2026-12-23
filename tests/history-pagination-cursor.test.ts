/** ISSUE-34：同一时间戳的消息跨页不丢不重。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'history-pagination-'));
const store = path.join(tmp, 'db');
const groups = path.join(tmp, 'groups');
fs.mkdirSync(store, { recursive: true });
fs.mkdirSync(groups, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  DATA_DIR: tmp,
  STORE_DIR: store,
  GROUPS_DIR: groups,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/web.js', () => ({
  broadcastNewMessage: vi.fn(),
  invalidateAllowedUserCache: vi.fn(),
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

const db = await import('../src/db.js');
const groupRoutes = (await import('../src/routes/groups.js')).default;

type Row = { id: string; chat_jid: string; timestamp: string };

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:00:01.000Z';
const HOME = 'web:pg-home';
const IM = 'feishu:pg-sibling';
const SOLO = 'web:pg-solo';

function put(jid: string, id: string, timestamp: string): void {
  db.storeMessageDirect(id, jid, 'u', 'U', id, timestamp, false);
}

const key = (m: Row) => `${m.chat_jid}/${m.id}`;

beforeAll(() => {
  db.initDatabase();
  for (const [jid, folder, isHome] of [
    [HOME, 'pg-home', true],
    [IM, 'pg-home', false],
    [SOLO, 'pg-solo', false],
  ] as const) {
    db.ensureChatExists(jid);
    db.setRegisteredGroup(jid, {
      name: jid,
      folder,
      added_at: T0,
      is_home: isHome,
    });
  }
  // 单聊天：1 条较早 + 4 条同一时间；大小写 id 用来固定二进制排序。
  put(SOLO, 'old', T0);
  for (const id of ['B', 'a', 'c', 'D']) put(SOLO, id, T1);
  // 合并查询：两个聊天同一时间，且有一个 id 在两边都存在（主键是 id+chat_jid）。
  put(HOME, 'old', T0);
  for (const id of ['h1', 'dup', 'h2']) put(HOME, id, T1);
  for (const id of ['dup', 'i1']) put(IM, id, T1);
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function get(jid: string, params: Record<string, string>) {
  const res = await groupRoutes.request(
    `/${encodeURIComponent(jid)}/messages?${new URLSearchParams(params)}`,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { messages: Row[]; hasMore?: boolean };
}

async function pageBackwards(jid: string, limit: number): Promise<string[]> {
  const seen: string[] = [];
  let cursor: Record<string, string> = {};
  for (let i = 0; i < 20; i++) {
    const page = await get(jid, { limit: String(limit), ...cursor });
    seen.push(...page.messages.map(key));
    if (!page.hasMore) return seen;
    const last = page.messages[page.messages.length - 1];
    cursor = {
      before: last.timestamp,
      beforeId: last.id,
      beforeChatJid: last.chat_jid,
    };
  }
  throw new Error('pagination did not terminate');
}

async function pollForward(jid: string, limit: number): Promise<string[]> {
  const seen: string[] = [];
  let cursor: Record<string, string> = { after: '2025-01-01T00:00:00.000Z' };
  for (let i = 0; i < 20; i++) {
    const { messages } = await get(jid, { limit: String(limit), ...cursor });
    if (messages.length === 0) return seen;
    seen.push(...messages.map(key));
    const last = messages[messages.length - 1];
    cursor = {
      after: last.timestamp,
      afterId: last.id,
      afterChatJid: last.chat_jid,
    };
  }
  throw new Error('polling did not terminate');
}

const soloKeys = ['old', 'B', 'D', 'a', 'c'].map((id) => `${SOLO}/${id}`);
const homeKeys = [
  `${HOME}/old`,
  `${IM}/dup`,
  `${HOME}/dup`,
  `${HOME}/h1`,
  `${HOME}/h2`,
  `${IM}/i1`,
];

describe('message pagination across equal timestamps', () => {
  test.each([1, 2, 3])('single chat, limit %i', async (limit) => {
    expect(await pageBackwards(SOLO, limit)).toEqual([...soloKeys].reverse());
    expect(await pollForward(SOLO, limit)).toEqual(soloKeys);
  });

  test.each([1, 2, 3])('merged chats, limit %i', async (limit) => {
    expect(await pageBackwards(HOME, limit)).toEqual([...homeKeys].reverse());
    expect(await pollForward(HOME, limit)).toEqual(homeKeys);
  });

  test('legacy before/after keep the timestamp-only semantics', async () => {
    for (const jid of [SOLO, HOME]) {
      const older = await get(jid, { before: T1 });
      expect(older.messages.map((m) => m.id)).toEqual(['old']);
      expect((await get(jid, { after: T1 })).messages).toEqual([]);
    }
    expect((await get(SOLO, { after: T0 })).messages).toHaveLength(4);
    expect((await get(HOME, { after: T0 })).messages).toHaveLength(5);
    // 只有 id、没有时间时按无游标处理。
    expect((await get(SOLO, { beforeId: 'a' })).messages).toHaveLength(5);
  });
});
