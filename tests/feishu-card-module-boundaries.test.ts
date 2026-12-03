import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const read = (rel: string): string =>
  fs.readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('feishu card module boundaries', () => {
  test('shared 与 backends 不得反向 import controller', () => {
    for (const file of [
      'src/feishu-card-shared.ts',
      'src/feishu-card-backends.ts',
    ]) {
      expect(read(file)).not.toMatch(/from ['"]\.\/feishu-streaming-card/);
    }
  });

  test('shared 不得 import backends', () => {
    expect(read('src/feishu-card-shared.ts')).not.toMatch(
      /from ['"]\.\/feishu-card-backends/,
    );
  });

  test('controller 从 backends 模块引入三个类且不再本地定义', () => {
    const source = read('src/feishu-streaming-card.ts');
    expect(source).toMatch(/from '\.\/feishu-card-backends\.js'/);
    expect(source).not.toMatch(
      /^(?:export\s+)?class (CardKitBackend|StreamingModeBackend|MultiCardManager)/m,
    );

    const backends = read('src/feishu-card-backends.ts');
    for (const name of [
      'CardKitBackend',
      'StreamingModeBackend',
      'MultiCardManager',
    ]) {
      expect(
        backends.match(new RegExp(`^export class ${name}\\b`, 'gm')) ?? [],
      ).toHaveLength(1);
    }
  });
});
