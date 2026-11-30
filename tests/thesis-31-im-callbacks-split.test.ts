import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

/**
 * THESIS-31 结构契约：IM 连接回调、渠道账号重载与绑定健康检查已从
 * src/index.ts 迁至 src/im-callbacks/**，且新模块不反向依赖宿主编排文件。
 */

const root = path.resolve(import.meta.dirname, '..');
const read = (relative: string): string =>
  fs.readFileSync(path.join(root, relative), 'utf8');

const MODULE_FUNCTIONS: Record<string, string[]> = {
  'src/im-callbacks/new-chat.ts': [
    'buildOnNewChat',
    'resolveAutoImWorkspace',
    'createAutoImConversationAgent',
    'buildOnBotRemovedFromGroup',
  ],
  'src/im-callbacks/authorization.ts': [
    'buildIsChatAuthorized',
    'resolveRegisteredWorkspaceJid',
    'buildOnPairAttempt',
  ],
  'src/im-callbacks/native-context.ts': [
    'resolveOrCreateNativeThreadAgent',
    'isUsableFeishuContextBinding',
    'findActiveFeishuContext',
    'resolveFeishuConversationPlanForMessage',
    'ensureNativeContextChannelMount',
    'buildOnNativeContextDetected',
  ],
  'src/im-callbacks/routing.ts': [
    'buildResolveEffectiveChatJid',
    'buildOnAgentMessage',
  ],
  'src/im-callbacks/gates.ts': [
    'shouldProcessGroupMessage',
    'isGroupOwnerMessage',
    'isSenderAllowedInGroup',
    'handleIncomingFollowUp',
    'handleFollowUpCardAction',
    'handleCardInterrupt',
  ],
  'src/im-callbacks/channel-accounts.ts': [
    'resolveChannelAccountWorkspace',
    'reloadChannelAccountById',
  ],
  'src/im-callbacks/health.ts': [
    'checkImBindingsHealth',
    'clearImHealthCheckFailureCount',
  ],
};

const MODULE_STATE: Record<string, string[]> = {
  'src/im-callbacks/health.ts': [
    'imHealthCheckFailCounts',
    'IM_HEALTH_CHECK_FAIL_THRESHOLD',
  ],
};

const ALL_FUNCTIONS = Object.values(MODULE_FUNCTIONS).flat();
const ALL_STATE = Object.values(MODULE_STATE).flat();

/** 剥离块注释与行注释，避免注释里的伪声明满足结构断言。 */
function stripComments(source: string): string {
  // 先剥行注释：index.ts 的行注释里有 `ipc/*`，若先剥块注释会误吞后续 13k 字符。
  return source
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/\/\*[\s\S]*?\*\//g, '');
}

function definesFunction(source: string, name: string): boolean {
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*(?:<[^>]*>)?\\s*\\(`,
  ).test(stripComments(source));
}

function declaresState(source: string, name: string): boolean {
  return new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?(?:const|let|interface)\\s+${name}\\b`,
  ).test(stripComments(source));
}

function importBlock(source: string, modulePath: string): string {
  const escaped = modulePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(
    new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*'${escaped}'`),
  );
  return match?.[1] ?? '';
}

describe('THESIS-31 IM 连接回调拆分边界', () => {
  const index = read('src/index.ts');

  test('index.ts 不再定义被搬函数与健康检查状态', () => {
    for (const name of ALL_FUNCTIONS) {
      expect(definesFunction(index, name), `${name} 仍定义在 index.ts`).toBe(
        false,
      );
    }
    for (const name of ALL_STATE) {
      expect(declaresState(index, name), `${name} 仍声明在 index.ts`).toBe(
        false,
      );
    }
  });

  test('每个新模块定义其负责的函数与状态', () => {
    for (const [relativePath, names] of Object.entries(MODULE_FUNCTIONS)) {
      const source = read(relativePath);
      for (const name of names) {
        expect(
          definesFunction(source, name),
          `${relativePath} 未定义 ${name}`,
        ).toBe(true);
      }
    }
    for (const [relativePath, names] of Object.entries(MODULE_STATE)) {
      const source = read(relativePath);
      for (const name of names) {
        expect(
          declaresState(source, name),
          `${relativePath} 未声明 ${name}`,
        ).toBe(true);
      }
    }
  });

  test('新模块不反向 import 宿主编排文件', () => {
    const files = fs
      .readdirSync(path.join(root, 'src/im-callbacks'))
      .filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const source = read(`src/im-callbacks/${file}`);
      expect(source, `${file} 反向 import index`).not.toMatch(
        /['"]\.\.\/index(?:\.(?:js|ts|mjs))?['"]/,
      );
    }
  });

  test('index.ts 经新模块 import 实际使用的符号', () => {
    const expected: Record<string, string[]> = {
      './im-callbacks/new-chat.js': ['createAutoImConversationAgent'],
      './im-callbacks/authorization.js': ['resolveRegisteredWorkspaceJid'],
      './im-callbacks/channel-accounts.js': ['reloadChannelAccountById'],
      './im-callbacks/health.js': [
        'checkImBindingsHealth',
        'clearImHealthCheckFailureCount',
      ],
      './im-callbacks/host.js': ['setImCallbacksHost'],
    };
    for (const [modulePath, names] of Object.entries(expected)) {
      const block = importBlock(index, modulePath);
      expect(block, `缺少 import：${modulePath}`).not.toBe('');
      for (const name of names) {
        expect(block, `${modulePath} 的 import 缺少 ${name}`).toMatch(
          new RegExp(`\\b${name}\\b`),
        );
      }
    }
  });

  test('宿主动作经 setImCallbacksHost 注入', () => {
    const start = index.indexOf('setImCallbacksHost({');
    const end = index.indexOf('\n});', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const wiring = stripComments(index.slice(start, end));
    for (const member of [
      'removeImGroupRecord,',
      'markThreadMapWorkspace,',
      'processAgentConversation,',
      'activeAgentAdmissionHooks,',
      'emptyCursor: EMPTY_CURSOR,',
      'dispatchImCommand:',
      'ensureFeishuSyncScheduler,',
      'unbindImGroup,',
    ]) {
      expect(wiring, `接线缺少 ${member}`).toContain(member);
    }
    expect(wiring).toMatch(
      /dispatchImCommand:\s*\([^)]*\)\s*=>\s*handleCommand\(imCommandRuntime,/,
    );
    const host = read('src/im-callbacks/host.ts');
    for (const member of [
      'isAdminHostOnlyPolicyActive',
      'registerGroup',
      'removeImGroupRecord',
      'markThreadMapWorkspace',
      'shuttingDown',
      'queue',
      'processAgentConversation',
      'invokeActiveRouteAdmission',
      'advanceNextPullCursorOnly',
      'createIpcDeliveryTarget',
      'collectPersistedReferencedMessageIds',
      'collectMessageImages',
      'activeAgentAdmissionHooks',
      'emptyCursor',
      'promoteFollowUp',
      'cancelFollowUp',
      'interruptAndRunFollowUp',
      'resolveEffectiveFolder',
      'dispatchImCommand',
      'ensureFeishuSyncScheduler',
      'unbindImGroup',
    ]) {
      expect(host, `host 缺少 ${member}`).toMatch(
        new RegExp(`\\b${member}\\b`),
      );
    }
    expect(host).toMatch(/export function setImCallbacksHost\(/);
    expect(host).toMatch(/export function getImCallbacksHost\(/);
  });

  test('健康检查计数复位改走 health 模块', () => {
    expect(index).not.toContain('imHealthCheckFailCounts');
    const resetSites = [
      index.slice(
        index.indexOf('resetImFailureCounters: (jid) => {'),
        index.indexOf(
          'createAutoImConversationAgent,',
          index.indexOf('resetImFailureCounters: (jid) => {'),
        ),
      ),
      index.slice(
        index.indexOf('function unbindImGroup('),
        index.indexOf('function removeImGroupRecord('),
      ),
      index.slice(
        index.indexOf('export function removeImGroupRecord('),
        index.indexOf('function resolveEffectiveFolder('),
      ),
      index.slice(
        index.indexOf('clearImFailCounts: (jid: string) => {'),
        index.indexOf(
          'removeImGroupRecord,',
          index.indexOf('clearImFailCounts: (jid: string) => {'),
        ),
      ),
    ];
    for (const site of resetSites) {
      expect(site).not.toBe('');
      expect(
        site.match(/clearImHealthCheckFailureCount\(jid\)/g) ?? [],
      ).toHaveLength(1);
    }
  });

  test('index.ts 顶部导览标注连接回调簇已迁出', () => {
    expect(index.slice(0, 2000)).toContain('src/im-callbacks/**');
  });
});
