import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-same-chat-'));
fs.mkdirSync(path.join(tmpDir, 'db'), { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  STORE_DIR: path.join(tmpDir, 'db'),
  GROUPS_DIR: path.join(tmpDir, 'groups'),
  DATA_DIR: tmpDir,
}));
vi.mock('../src/web.js', () => ({ broadcastNewMessage: vi.fn() }));

const db = await import('../src/db.js');
const { storeAndBroadcastInboundMessage } =
  await import('../src/im-inbound-pipeline.js');

beforeAll(() => db.initDatabase());
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const JID = 'web:same-chat';
const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`;

function ingest(id: string, timestamp: string) {
  db.storeChatMetadata(JID, timestamp);
  storeAndBroadcastInboundMessage({
    id,
    targetJid: JID,
    sourceJid: 'qq:c2c:x',
    senderId: 'qq:x',
    senderName: 'x',
    content: id,
    timestamp,
  });
}
const since = (cursor: { timestamp: string; id: string }) =>
  db.getMessagesSince(JID, cursor);

describe('ISSUE-41: a late message in the same chat', () => {
  test('lands after the consumed cursor; redelivery does not replay', () => {
    ingest('newer', at(5));
    expect(since({ timestamp: '', id: '' })[0].timestamp).toBe(at(5));
    const consumed = { timestamp: at(5), id: 'newer' };

    ingest('late', at(3));
    const [late, ...rest] = since(consumed);
    expect(late.id).toBe('late');
    expect(rest).toEqual([]);

    const afterLate = { timestamp: late.timestamp, id: late.id };
    ingest('late', at(3));
    ingest('newer', at(5));
    expect(since(afterLate)).toEqual([]);
  });

  test('a same-second message that would sort behind is stamped on arrival', () => {
    const jid = 'web:same-second';
    db.storeChatMetadata(jid, at(5));
    db.storeMessageDirect('b', jid, 'x', 'x', 'b', at(5), false);
    expect(db.inboundMessageTimestamp(jid, 'a', at(5)) > at(5)).toBe(true);
  });

  test('QQ and WeChat ids follow the platform; Feishu stores the adjusted time', () => {
    const read = (file: string) =>
      fs.readFileSync(path.join(process.cwd(), 'src', file), 'utf8');
    expect(read('qq-inbound.ts')).toContain('stableMessageId(jid, msgId)');
    expect(read('wechat-inbound.ts')).toContain(
      'stableMessageId(jid, `${key}:${msg.create_time_ms}`)',
    );
    expect(read('feishu.ts')).toContain('inboundMessageTimestamp(targetJid');
  });
});
