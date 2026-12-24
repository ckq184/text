import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-attach-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
    MAX_FILE_SIZE: 1000,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const { createQQMediaSender } = await import('../src/qq-media.js');
const { createQQInboundProcessor } = await import('../src/qq-inbound.js');

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.alloc(64),
]);
const server = http.createServer((req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(302, { location: '/c.png' }).end();
  } else if (req.url === '/gone') {
    res.writeHead(404).end('<html>gone</html>');
  } else if (req.url === '/big') {
    res.end(Buffer.alloc(2000));
  } else if (req.url !== '/stall') {
    res.end(png);
  }
});
const jid = 'qq:c2c:U';
let base = '';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  db.initDatabase();
  db.setRegisteredGroup(jid, {
    name: 'q',
    folder: 'ws',
    added_at: new Date().toISOString(),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('QQ inbound attachments (ISSUE-77)', () => {
  test('reads every attachment and notes the ones that fail', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation(() => realTimeout(500));
    const media = createQQMediaSender({ apiRequest: vi.fn() }, async () => {});
    const processor = createQQInboundProcessor({
      sendQQMessage: async () => {},
      processQQAttachment: media.processQQAttachment,
      dedup: { isDuplicate: () => false, markSeen() {} },
      processingLock: { acquire: () => true, release() {} },
      rejectTimestamps: new Map(),
      REJECT_COOLDOWN_MS: 1,
      lastIncomingMsgId: new Map(),
    });

    await processor.handleC2CMessage(
      {
        id: 'msg-12345678',
        author: { user_openid: 'U' },
        content: 'compare these',
        timestamp: new Date().toISOString(),
        attachments: ['a.png', 'redirect', 'gone', 'big', 'stall', 'b.png'].map(
          (name) => ({ url: `${base}/${name}`, filename: name }),
        ),
      },
      {
        isChatAuthorized: () => true,
        onNewChat() {},
        resolveGroupFolder: () => 'ws',
        resolveEffectiveChatJid: () => ({ effectiveJid: jid, agentId: null }),
      },
    );
    timeout.mockRestore();

    const message = db.getMessagesPage(jid, undefined, 5)[0]!;
    expect(JSON.parse(message.attachments!)).toHaveLength(3);
    const lines = message.content.split('\n');
    expect(lines.map((l) => l.replace(/downloads\/.*\]/, ']'))).toEqual([
      '[图片: ]',
      '[图片: ]',
      '[附件下载失败: gone]',
      '[附件下载失败: big]',
      '[附件下载失败: stall]',
      '[图片: ]',
      'compare these',
    ]);
  });
});
