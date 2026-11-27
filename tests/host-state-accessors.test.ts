import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

import {
  getGlobalMessageCursor,
  getLastAgentTimestamp,
  getRegisteredGroups,
  getSessions,
  setGlobalMessageCursor,
  setLastAgentTimestamp,
  setRegisteredGroups,
  setSessions,
} from '../src/host-state.js';
import type { MessageCursor, RegisteredGroup } from '../src/types.js';

// THESIS-28：四个模块级可变状态从 src/index.ts 外迁到 src/host-state.ts，
// 读写器必须是薄封装——getter 返回当前对象引用（原地修改对后续读取可见），
// setter 整体替换引用（后续读取立即看到新对象）；不复制、不发事件。

const root = path.resolve(import.meta.dirname, '..');

const group = (name: string): RegisteredGroup => ({
  name,
  folder: name,
  added_at: '2026-01-01T00:00:00.000Z',
});

const cursor = (timestamp: string, id: string): MessageCursor => ({
  timestamp,
  id,
});

describe('host-state 模块状态读写器', () => {
  test('registeredGroups：getter 返回当前引用，setter 整体替换', () => {
    setRegisteredGroups({});
    const live = getRegisteredGroups();
    live['web:first'] = group('first');

    expect(getRegisteredGroups()).toBe(live);
    expect(getRegisteredGroups()['web:first']?.name).toBe('first');

    const replacement = { 'web:second': group('second') };
    setRegisteredGroups(replacement);

    expect(getRegisteredGroups()).toBe(replacement);
    expect(getRegisteredGroups()['web:first']).toBeUndefined();
    expect(getRegisteredGroups()['web:second']?.name).toBe('second');
  });

  test('sessions：原地写入立即可见，setter 替换整表', () => {
    setSessions({});
    getSessions()['folder-first'] = 'session-1';

    expect(getSessions()['folder-first']).toBe('session-1');

    const replacement = { 'folder-second': 'session-2' };
    setSessions(replacement);

    expect(getSessions()).toBe(replacement);
    expect(getSessions()['folder-first']).toBeUndefined();
    expect(getSessions()['folder-second']).toBe('session-2');
  });

  test('lastAgentTimestamp：原地写入立即可见，setter 替换整表', () => {
    setLastAgentTimestamp({});
    getLastAgentTimestamp()['web:first'] = cursor('2026-01-01T00:00:00Z', 'm1');

    expect(getLastAgentTimestamp()['web:first']).toEqual(
      cursor('2026-01-01T00:00:00Z', 'm1'),
    );

    const replacement = {
      'web:second': cursor('2026-01-01T00:00:01Z', 'm2'),
    };
    setLastAgentTimestamp(replacement);

    expect(getLastAgentTimestamp()).toBe(replacement);
    expect(getLastAgentTimestamp()['web:first']).toBeUndefined();
  });

  test('globalMessageCursor：setter 替换引用，getter 读回同一对象', () => {
    const next = cursor('2026-01-01T00:00:02Z', 'm3');
    setGlobalMessageCursor(next);

    expect(getGlobalMessageCursor()).toBe(next);
  });

  test('src/index.ts 不再声明这四个顶层可变状态', () => {
    const source = fs.readFileSync(path.join(root, 'src/index.ts'), 'utf8');
    for (const name of [
      'registeredGroups',
      'sessions',
      'lastAgentTimestamp',
      'globalMessageCursor',
    ]) {
      expect(source, `${name} 应在 host-state.ts`).not.toMatch(
        new RegExp(`^let\\s+${name}\\b`, 'm'),
      );
    }
  });
});
