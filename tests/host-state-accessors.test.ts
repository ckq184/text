import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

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
  afterEach(() => {
    setRegisteredGroups({});
    setSessions({});
    setLastAgentTimestamp({});
    setGlobalMessageCursor({ timestamp: '', id: '' });
  });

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

  test('globalMessageCursor：原地写字段可见，setter 替换引用', () => {
    const next = cursor('2026-01-01T00:00:02Z', 'm3');
    setGlobalMessageCursor(next);
    getGlobalMessageCursor().id = 'm4';

    expect(getGlobalMessageCursor()).toBe(next);
    expect(getGlobalMessageCursor().id).toBe('m4');

    const replacement = cursor('2026-01-01T00:00:03Z', 'm5');
    setGlobalMessageCursor(replacement);
    expect(getGlobalMessageCursor()).toBe(replacement);
  });

  test('src/index.ts 只经读写器访问这四个状态', () => {
    const source = fs.readFileSync(path.join(root, 'src/index.ts'), 'utf8');
    const stateNames = [
      'registeredGroups',
      'sessions',
      'lastAgentTimestamp',
      'globalMessageCursor',
    ];
    for (const name of stateNames) {
      // 顶层 let/var 声明（含缩进的模块级声明）都不允许。
      expect(source, `${name} 应在 host-state.ts`).not.toMatch(
        new RegExp(`^[ \\t]*(?:let|var)\\s+${name}\\b`, 'm'),
      );
      // 直接元素访问/整体赋值绕过读写器时报警；注释、字符串与 DI 对象键不含这两种形态。
      expect(source, `${name} 不应被直接元素访问`).not.toMatch(
        new RegExp(`(?<![A-Za-z0-9_$])${name}\\s*\\[`),
      );
      expect(source, `${name} 不应被直接整体赋值`).not.toMatch(
        new RegExp(`(?<![A-Za-z0-9_$])${name}\\s*=(?!=)`),
      );
    }
    for (const accessor of [
      'getRegisteredGroups',
      'setRegisteredGroups',
      'getSessions',
      'setSessions',
      'getLastAgentTimestamp',
      'setLastAgentTimestamp',
      'getGlobalMessageCursor',
      'setGlobalMessageCursor',
    ]) {
      expect(source, `index.ts 应使用 ${accessor}`).toContain(accessor);
    }
  });
});
