import { describe, expect, test } from 'vitest';

import {
  resolveReplyRoute,
  splitByConversation,
  splitWhileRunning,
} from '../src/channel-session-owner.js';

const dm = 'feishu:owner-dm#account:bot-a';
const group = 'feishu:group-a#account:bot-a';
const groupThread = `${group}#root:root-a#thread:thread-a`;

describe('ISSUE-48: an answer goes back to where it was asked', () => {
  test('channel input is answered in its own chat, account and thread', () => {
    for (const source of [
      dm,
      group,
      groupThread,
      'feishu:owner-dm#account:bot-b',
      'qq:group-b#account:bot-b',
    ]) {
      expect(resolveReplyRoute(dm, dm, source)).toBe(source);
      expect(resolveReplyRoute(null, null, source)).toBe(source);
    }
  });

  test('Web input goes to the owner, never to the chat that asked last', () => {
    for (const web of ['web:main', null]) {
      expect(resolveReplyRoute(dm, group, web)).toBe(dm);
      expect(resolveReplyRoute(dm, null, web)).toBe(dm);
    }
  });

  test('Web input keeps the current thread inside the owner chat', () => {
    expect(resolveReplyRoute(group, groupThread, 'web:main')).toBe(groupThread);
  });

  test('a session no channel ever used stays on Web', () => {
    expect(resolveReplyRoute(null, null, 'web:main')).toBeNull();
  });
});

describe('ISSUE-48: one turn holds the messages of one chat', () => {
  const split = (
    ...messages: Array<{ source_jid?: string | null; task_id?: string }>
  ) => splitByConversation('web:main', messages);

  test('messages of other chats wait; threads of one chat stay together', () => {
    const a = { source_jid: group };
    const b = { source_jid: dm };
    const c = { source_jid: groupThread };
    expect(split(a, b, c)).toEqual({ batch: [a, c], deferred: [b] });
  });

  test('Web counts as a chat of its own', () => {
    const web = { source_jid: null };
    const im = { source_jid: group };
    expect(split(web, im)).toEqual({ batch: [web], deferred: [im] });
    expect(split(im, web)).toEqual({ batch: [im], deferred: [web] });
  });

  test('a scheduled prompt is never deferred', () => {
    const im = { source_jid: group };
    const task = { source_jid: null, task_id: 't' };
    expect(split(im, task)).toEqual({ batch: [task], deferred: [im] });
  });
});

describe('ISSUE-48: messages that arrive while an answer is running', () => {
  const answering = { id: 'answering' };
  const late = { id: 'late' };
  const task = { id: 'task', task_id: 't' };

  test('wait for the turn; the message being answered is not queued again', () => {
    expect(splitWhileRunning([answering, late], new Set(['late']))).toEqual({
      batch: [],
      deferred: [late],
    });
  });

  test('a scheduled prompt is sent at once and re-queues nothing in flight', () => {
    expect(
      splitWhileRunning([answering, late, task], new Set(['late', 'task'])),
    ).toEqual({ batch: [answering, task], deferred: [late] });
  });
});
