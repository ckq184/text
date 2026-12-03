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

describe('chat stream module boundary', () => {
  test('仅以 type-only import 引用 store 模块', () => {
    const source = readFileSync(
      new URL('./chat-stream.ts', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/from '\.\/chat'/);
    expect(source).not.toMatch(/^import\s+(?!type\b)[^;]*from '\.\/chat';/m);
  });
});
