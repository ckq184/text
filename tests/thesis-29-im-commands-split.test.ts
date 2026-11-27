import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * THESIS-29 结构契约：IM 斜杠命令整簇从 src/index.ts 搬到 src/im-commands/**。
 *
 * 本包只搬代码、不改行为，所以断言锁定的是拆分边界与分发命令集，而不是业务
 * 输出。搬动后 `src/index.ts` 不再定义这些函数；新模块不得反向 import 宿主入口。
 */

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const read = (relative: string) =>
  fs.readFileSync(path.join(repoRoot, relative), 'utf8').replace(/\r\n/g, '\n');

/** 被搬出 index.ts 的函数（issue 范围：分发、15 个 handler、recall/title/spawn 与簇内 helper）。 */
const MOVED_FUNCTIONS = [
  'handleCommand',
  'handleClearCommand',
  'handleListCommand',
  'handleStatusCommand',
  'handleWhereCommand',
  'handleUnbindCommand',
  'handleBindCommand',
  'handleNewCommand',
  'handleRequireMentionCommand',
  'handleOwnerMentionCommand',
  'handleReleaseOwnerCommand',
  'handleAllowCommand',
  'handleDisallowCommand',
  'handleAllowlistCommand',
  'handleRecallCommand',
  'summarizeWithClaude',
  'generateAndApplyLLMTitle',
  'resolveSpawnWorkspace',
  'handleSpawnCommand',
  'collectWorkspaces',
  'resolveBindingTarget',
  'findWebJidForFolder',
  'findGroupNameByFolder',
  'getConversationContext',
  'readChannelAccountOwnerOpenId',
  'resolveFeishuOwnerOpenIdForGroup',
] as const;

/** 新目录内每个文件应定义的函数（同目录内不得重复定义）。 */
const EXPECTED_DEFINITIONS: Record<string, string[]> = {
  'src/im-commands/index.ts': ['handleCommand'],
  'src/im-commands/read.ts': [
    'handleListCommand',
    'handleStatusCommand',
    'handleWhereCommand',
    'handleAllowlistCommand',
  ],
  'src/im-commands/change.ts': [
    'handleClearCommand',
    'handleUnbindCommand',
    'handleBindCommand',
    'handleNewCommand',
  ],
  'src/im-commands/activation.ts': ['handleRequireMentionCommand'],
  'src/im-commands/owner.ts': [
    'readChannelAccountOwnerOpenId',
    'resolveFeishuOwnerOpenIdForGroup',
    'handleOwnerMentionCommand',
    'handleReleaseOwnerCommand',
    'handleAllowCommand',
    'handleDisallowCommand',
  ],
  'src/im-commands/recall.ts': [
    'handleRecallCommand',
    'summarizeWithClaude',
    'getConversationContext',
  ],
  'src/im-commands/title.ts': ['generateAndApplyLLMTitle'],
  'src/im-commands/spawn.ts': ['resolveSpawnWorkspace', 'handleSpawnCommand'],
  'src/im-commands/shared.ts': [
    'collectWorkspaces',
    'resolveBindingTarget',
    'findWebJidForFolder',
    'findGroupNameByFolder',
  ],
};

function listImCommandFiles(): string[] {
  const dir = path.join(repoRoot, 'src/im-commands');
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.posix.join('src/im-commands', entry.name));
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function defines(source: string, name: string): boolean {
  return new RegExp(`function\\s+${name}\\s*(?:<[^>]*>)?\\s*\\(`).test(
    stripComments(source),
  );
}

function filesDefining(name: string): string[] {
  return listImCommandFiles().filter((file) => defines(read(file), name));
}

describe('THESIS-29 IM 命令拆分结构', () => {
  test('src/index.ts 不再定义命令簇函数与非函数符号', () => {
    const source = read('src/index.ts');
    for (const name of MOVED_FUNCTIONS) {
      expect(defines(source, name), `${name} 应已搬出 src/index.ts`).toBe(
        false,
      );
    }
    const stripped = stripComments(source);
    expect(stripped).not.toMatch(/interface\s+SpawnWorkspace\b/);
    expect(stripped).not.toMatch(/const\s+recallCooldowns\b/);
  });

  test('新目录按约定文件定义被搬函数，且全目录只有一处定义', () => {
    for (const [file, names] of Object.entries(EXPECTED_DEFINITIONS)) {
      const source = read(file);
      for (const name of names) {
        expect(defines(source, name), `${file} 应定义 ${name}`).toBe(true);
        expect(filesDefining(name), `${name} 定义位置`).toEqual([file]);
      }
    }
  });

  test('分发 switch 保留全部命令与别名', () => {
    const source = read('src/im-commands/index.ts');
    const cases = [...source.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]);
    expect(cases).toEqual([
      'clear',
      'list',
      'ls',
      'status',
      'recall',
      'rc',
      'where',
      'unbind',
      'bind',
      'new',
      'require_mention',
      'owner_mention',
      'release_owner',
      'sw',
      'spawn',
      'allow',
      'disallow',
      'allowlist',
    ]);
  });

  test('每个命令标签仍映射到对应 handler', () => {
    const source = read('src/im-commands/index.ts');
    const mapping: Record<string, string> = {};
    let pending: string[] = [];
    for (const line of source.split('\n')) {
      const caseMatch = line.match(/^\s*case '([a-z_]+)':/);
      if (caseMatch) {
        pending.push(caseMatch[1]);
        continue;
      }
      const returnMatch = line.match(/^\s*return (handle[A-Za-z]+)\(/);
      if (returnMatch && pending.length > 0) {
        for (const cmd of pending) mapping[cmd] = returnMatch[1];
        pending = [];
      }
    }
    expect(mapping).toEqual({
      clear: 'handleClearCommand',
      list: 'handleListCommand',
      ls: 'handleListCommand',
      status: 'handleStatusCommand',
      recall: 'handleRecallCommand',
      rc: 'handleRecallCommand',
      where: 'handleWhereCommand',
      unbind: 'handleUnbindCommand',
      bind: 'handleBindCommand',
      new: 'handleNewCommand',
      require_mention: 'handleRequireMentionCommand',
      owner_mention: 'handleOwnerMentionCommand',
      release_owner: 'handleReleaseOwnerCommand',
      sw: 'handleSpawnCommand',
      spawn: 'handleSpawnCommand',
      allow: 'handleAllowCommand',
      disallow: 'handleDisallowCommand',
      allowlist: 'handleAllowlistCommand',
    });
  });

  test('命令模块不反向 import 宿主入口', () => {
    for (const file of listImCommandFiles()) {
      expect(read(file), file).not.toMatch(/from\s+['"]\.\.\/index/);
    }
  });

  test('src/index.ts 接线 runtime 与分发；连接回调模块接线 onCommand 与 owner helper', () => {
    const source = read('src/index.ts');
    expect(source).toMatch(/from '\.\/im-commands\/index\.js'/);
    expect(source).toMatch(/from '\.\/im-commands\/title\.js'/);
    expect(source).toContain('const imCommandRuntime: ImCommandRuntime = {');
    expect(source).toMatch(
      /dispatchImCommand:\s*\([^)]*\)\s*=>\s*handleCommand\(imCommandRuntime,/,
    );
    // THESIS-31：onCommand 随 channel 连接搬出 index。
    const accountRuntime = read('src/im-callbacks/channel-accounts.ts');
    expect(accountRuntime).toMatch(
      /onCommand:\s*\([^)]*\)\s*=>\s*\n?\s*dispatchImCommand\(/,
    );
    const gates = read('src/im-callbacks/gates.ts');
    expect(gates).toMatch(/from '\.\.\/im-commands\/owner\.js'/);
  });
});
