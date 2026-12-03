import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

describe('chat store source encoding', () => {
  test('uses a visible NUL escape without embedding a binary byte', () => {
    const source = readFileSync(new URL('./chat.ts', import.meta.url));
    expect(source.includes(0)).toBe(false);
    expect(source.toString('utf8')).toContain(
      "const inFlightKey = `${jid}\\0${before ?? 'first'}`;",
    );
  });
});

const CHAT_IMPORT_SPEC = String.raw`['"]\.\/chat(?:\.(?:js|ts|tsx))?['"]`;

/** 返回源码中所有对 ./chat 的运行时引用；type-only 形式不算。 */
function runtimeChatReferences(source: string): string[] {
  const violations: string[] = [];

  const isAllTypeSpecifiers = (clause: string): boolean => {
    if (!clause.startsWith('{') || !clause.endsWith('}')) return false;
    const items = clause
      .slice(1, -1)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return items.length > 0 && items.every((item) => /^type\s+/.test(item));
  };

  // import ... from './chat'
  for (const match of source.matchAll(
    new RegExp(`^import\\s+([^;]*?)\\s+from\\s+${CHAT_IMPORT_SPEC};`, 'gm'),
  )) {
    const clause = match[1].trim();
    if (/^type\b/.test(clause) || isAllTypeSpecifiers(clause)) continue;
    violations.push(match[0]);
  }

  // 副作用 import './chat'
  for (const match of source.matchAll(
    new RegExp(`^import\\s+${CHAT_IMPORT_SPEC};`, 'gm'),
  )) {
    violations.push(match[0]);
  }

  // export ... from './chat'（type-only 允许）
  for (const match of source.matchAll(
    new RegExp(`^export\\s+([^;]*?)\\s+from\\s+${CHAT_IMPORT_SPEC};`, 'gm'),
  )) {
    const clause = match[1].trim();
    if (/^type\b/.test(clause) || isAllTypeSpecifiers(clause)) continue;
    violations.push(match[0]);
  }

  // 动态 import() / require()
  for (const match of source.matchAll(
    new RegExp(
      `\\b(?:import|require)\\s*\\(\\s*${CHAT_IMPORT_SPEC}\\s*\\)`,
      'g',
    ),
  )) {
    violations.push(match[0]);
  }

  return violations;
}

describe('chat stream module boundary', () => {
  test('仅以 type-only 形式引用 store 模块', () => {
    const source = readFileSync(
      new URL('./chat-stream.ts', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/from ['"]\.\/chat(?:\.(?:js|ts|tsx))?['"]/);
    expect(runtimeChatReferences(source)).toEqual([]);
  });

  test('检测器本身覆盖所有运行时引用形式', () => {
    const bad = [
      "import { x } from './chat';",
      'import x from "./chat";',
      "import * as x from './chat';",
      "import './chat';",
      "export { x } from './chat';",
      "export * from './chat';",
      "const m = await import('./chat');",
      'const m = require("./chat");',
      "import { x } from './chat.ts';",
      "import x from './chat.js';",
      "import { x } from './chat.tsx';",
      "import { ChatState, type Message } from './chat';",
    ];
    for (const snippet of bad) {
      expect(runtimeChatReferences(snippet), `应拦截：${snippet}`).not.toEqual(
        [],
      );
    }

    const good = [
      "import type { ChatState } from './chat';",
      "import  type { ChatState } from './chat';",
      "import { type ChatState, type Message } from './chat';",
      "export type { ChatState } from './chat';",
      "export { type ChatState } from './chat';",
      "import type { ChatState } from './chat.ts';",
    ];
    for (const snippet of good) {
      expect(runtimeChatReferences(snippet), `应放行：${snippet}`).toEqual([]);
    }
  });
});
