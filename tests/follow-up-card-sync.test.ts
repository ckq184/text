/**
 * NEW-02 (2026-12-01): clicking 立即发送 in the Web UI ran the steer, but the
 * Feishu queued-message card stayed "消息已排队 · 第 1 位". The card was sent
 * fire-and-forget (its message id discarded), so only the Feishu button
 * callback — which carries the id — could update it. The card id is now
 * remembered at send time and every follow-up transition settles it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { rememberQueuedFollowUpCard, settleQueuedFollowUpCards } =
  await import('../src/follow-up-card-sync.js');

function remember(chatJid: string, messageId: string) {
  const patches: string[] = [];
  rememberQueuedFollowUpCard(chatJid, messageId, {
    cardMessageId: `om_${messageId}`,
    patch: async (content) => {
      patches.push(content);
    },
  });
  return patches;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('queued follow-up card sync', () => {
  test('a released message turns its card into a sent result', async () => {
    const patches = remember('web:main#agent:a', 'm-released');

    settleQueuedFollowUpCards('web:main#agent:a', {
      queuedIds: new Set(),
      statusOf: () => 'released',
    });
    await flush();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain('这条排队消息已发送');
    expect(patches[0]).not.toContain('消息已排队');
  });

  test('a cancelled message turns its card into a deleted result', async () => {
    const patches = remember('web:main#agent:a', 'm-cancelled');

    settleQueuedFollowUpCards('web:main#agent:a', {
      queuedIds: new Set(),
      statusOf: () => 'cancelled',
    });
    await flush();

    expect(patches).toHaveLength(1);
    expect(patches[0]).toContain('这条排队消息已删除');
  });

  test('cards still queued or promoting are left alone', async () => {
    const patches = remember('web:main#agent:b', 'm-waiting');

    settleQueuedFollowUpCards('web:main#agent:b', {
      queuedIds: new Set(['m-waiting']),
      statusOf: () => 'promoting',
    });
    await flush();

    expect(patches).toEqual([]);
  });

  test('a card is settled only once', async () => {
    const patches = remember('web:main#agent:c', 'm-once');
    const deps = {
      queuedIds: new Set<string>(),
      statusOf: () => 'released' as const,
    };

    settleQueuedFollowUpCards('web:main#agent:c', deps);
    settleQueuedFollowUpCards('web:main#agent:c', deps);
    await flush();

    expect(patches).toHaveLength(1);
  });

  test('other chats are not touched', async () => {
    const patches = remember('web:main#agent:d', 'm-other');

    settleQueuedFollowUpCards('web:main#agent:e', {
      queuedIds: new Set(),
      statusOf: () => 'released',
    });
    await flush();

    expect(patches).toEqual([]);
  });

  test('a failed patch does not throw', async () => {
    rememberQueuedFollowUpCard('web:main#agent:f', 'm-fail', {
      cardMessageId: 'om_fail',
      patch: async () => {
        throw new Error('network down');
      },
    });
    expect(() =>
      settleQueuedFollowUpCards('web:main#agent:f', {
        queuedIds: new Set(),
        statusOf: () => 'released',
      }),
    ).not.toThrow();
    await flush();
  });
});

describe('wiring', () => {
  const read = (file: string) =>
    fs.readFileSync(path.join(process.cwd(), file), 'utf8');

  test('the Feishu queue card send remembers the card id', () => {
    const source = read('src/feishu.ts');
    expect(source).toMatch(
      /const queuedCardMessageId = await sendToFeishu\([\s\S]*?buildQueuedFollowUpCard\(/,
    );
    expect(source).toContain('rememberQueuedFollowUpCard(targetJid, messageId');
  });

  test('every follow-up broadcast settles cards that left the queue', () => {
    const source = read('src/web.ts');
    expect(source).toMatch(
      /export function broadcastFollowUpUpdate[\s\S]*?settleQueuedFollowUpCards\(chatJid,/,
    );
  });
});
