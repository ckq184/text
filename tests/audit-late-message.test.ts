import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  mergeNotifiedChats,
  notifyNewImMessage,
} from '../src/message-notifier.js';

type Msg = { id: string };

describe('ISSUE-31: a late message reaches its chat without the global cursor', () => {
  test('adds notified chats with pending messages, once', () => {
    notifyNewImMessage('web:late', 'a');
    const batches = new Map<string, Msg[]>();
    expect(
      mergeNotifiedChats(batches, ['web:late'], () => [{ id: 'a' }]),
    ).toEqual(new Set(['a']));
    expect([...batches]).toEqual([['web:late', [{ id: 'a' }]]]);

    const again = new Map<string, Msg[]>();
    mergeNotifiedChats(again, ['web:late'], () => [{ id: 'a' }]);
    expect(again.size).toBe(0);
  });

  test('keeps the queried batch, skips unregistered and already consumed chats', () => {
    notifyNewImMessage('web:queried', 'q');
    notifyNewImMessage('web:unregistered', 'x');
    notifyNewImMessage('web:consumed', 'c');
    const batches = new Map<string, Msg[]>([['web:queried', [{ id: 'q' }]]]);
    mergeNotifiedChats(
      batches,
      ['web:queried', 'web:consumed'],
      (jid): Msg[] => (jid === 'web:consumed' ? [] : [{ id: 'x' }]),
    );
    expect([...batches]).toEqual([['web:queried', [{ id: 'q' }]]]);
  });
});

describe('ISSUE-31: a notification never replays other messages', () => {
  test('skips the chat when the notified row is not pending (steer, retry)', () => {
    notifyNewImMessage('web:busy', 'steer');
    const batches = new Map<string, Msg[]>();
    mergeNotifiedChats(batches, ['web:busy'], () => [{ id: 'in-flight' }]);
    expect(batches.size).toBe(0);
  });
});

describe('ISSUE-31: ingestion entry points name the stored chat', () => {
  test('shared and Feishu ingestion pass the target chat; the loop merges it', () => {
    const read = (file: string) =>
      fs.readFileSync(path.join(process.cwd(), 'src', file), 'utf8');
    for (const file of ['im-inbound-pipeline.ts', 'feishu.ts']) {
      expect(read(file)).toMatch(
        /notifyNewImMessage\(targetJid, (id|messageId)\)/,
      );
    }
    expect(read('index.ts')).toContain('mergeNotifiedChats(messagesByGroup,');
    expect(read('index.ts')).toContain('if (messagesByGroup.size > 0)');
  });
});
