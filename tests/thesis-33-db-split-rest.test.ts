/**
 * THESIS-33 db.ts 拆分（二）：其余领域契约。
 *
 * 锁三件事：
 * 1. 领域符号由 `src/db/<domain>.ts` 定义，`src/db.ts` 不再定义、只显式再导出；
 * 2. 再导出恒等：`db[name] === module[name]`，生产入口仍是 `src/db.ts`；
 * 3. 生产代码不绕过入口直接导入 `src/db/**`，模块不反向运行时导入
 *    `../db.js`，也不各自打开连接。
 *
 * 批次（plan D7）：A = chats / channel-accounts / sub-agents；
 * B1 = workspaces / group-registry / agent-profiles / accounts / sessions；
 * B2 = workspace-lifecycle / web-accessors。本文件随批次增量扩展。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

import * as db from '../src/db.js';
import * as agentProfiles from '../src/db/agent-profiles.js';
import * as channelAccounts from '../src/db/channel-accounts.js';
import * as chats from '../src/db/chats.js';
import * as registeredGroups from '../src/db/group-registry.js';
import * as sessions from '../src/db/sessions.js';
import * as subAgents from '../src/db/sub-agents.js';
import * as accounts from '../src/db/accounts.js';
import * as webAccessors from '../src/db/web-accessors.js';
import * as workspaceLifecycle from '../src/db/workspace-lifecycle.js';
import * as workspaces from '../src/db/workspaces.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), 'utf8');

interface DomainSpec {
  module: string;
  namespace: Record<string, unknown>;
  /** 由该模块定义、且经 db.ts 再导出的函数。 */
  functions: string[];
  /** 由该模块定义、且经 db.ts 再导出的类型。 */
  types?: string[];
  /** 由该模块定义、且经 db.ts 再导出的常量。 */
  constants?: string[];
}

const DOMAINS: DomainSpec[] = [
  {
    module: 'src/db/chats.ts',
    namespace: chats,
    functions: [
      'storeChatMetadata',
      'updateChatName',
      'getAllChats',
      'getLastGroupSync',
      'setLastGroupSync',
      'ensureChatExists',
      'storeMessageDirect',
      'getMessageChannelTurnContext',
      'setMessageFollowUp',
      'listQueuedFollowUps',
      'getQueuedFollowUp',
      'getQueuedFollowUpChatJids',
      'prioritizeQueuedFollowUp',
      'updateQueuedFollowUpContent',
      'moveQueuedFollowUp',
      'claimNextQueuedFollowUp',
      'releaseQueuedFollowUp',
      'restorePromotingFollowUp',
      'cancelQueuedFollowUp',
      'updateLatestMessageTokenUsage',
      'getNewMessages',
      'getMessagesSince',
      'deleteChatHistory',
      'deleteMessagesForChatJid',
      'getMessage',
      'getAgentBuilderInputMessage',
      'deleteMessage',
    ],
  },
  {
    module: 'src/db/channel-accounts.ts',
    namespace: channelAccounts,
    functions: [
      'createChannelAccount',
      'getChannelAccount',
      'getDefaultChannelAccount',
      'getLegacyChannelAccount',
      'listChannelAccounts',
      'listEnabledChannelAccounts',
      'updateChannelAccount',
      'updateChannelAccountStatus',
      'updateChannelAccountAuthStatus',
      'countChannelAccountBindings',
      'deleteChannelAccount',
    ],
  },
  {
    module: 'src/db/sub-agents.ts',
    namespace: subAgents,
    functions: [
      'createAgent',
      'getAgent',
      'listAgentsByJid',
      'updateAgentStatus',
      'updateAgentLastImJid',
      'updateAgentInfo',
      'updateAgentContextInfo',
      'deleteCompletedAgents',
      'archiveInactiveConversationAgents',
      'getRunningTaskAgentsByChat',
      'markRunningTaskAgentsAsError',
      'markAllRunningTaskAgentsAsError',
      'markStaleSpawnAgentsAsError',
      'listActiveConversationAgents',
      'deleteAgent',
    ],
  },
  {
    module: 'src/db/sessions.ts',
    namespace: sessions,
    functions: [
      'getRouterState',
      'setRouterState',
      'setRouterStateBatch',
      'getAllChatJids',
      'deleteRouterState',
      'getRouterStateByPrefix',
      'getSession',
      'getSessionChannelOwner',
      'setSessionChannelOwnerOnce',
      'setSession',
      'deleteSession',
      'clearSessionChannelOwner',
      'deleteWorkspaceSessions',
      'getSessionProviderId',
      'setSessionProviderId',
      'getSessionAgentIdentity',
      'deleteSessionsByProviderIdAroundCommit',
      'getAllSessions',
    ],
  },
  {
    module: 'src/db/agent-profiles.ts',
    namespace: agentProfiles,
    functions: [
      'normalizeAgentProfileRuntimePolicy',
      'mergeAgentProfileRuntimePolicy',
      'migrateAgentProfileAutoCompactWindow',
      'computeAgentProfileIdentityHash',
      'listAgentProfilePromptVersions',
      'getAgentProfilePromptVersion',
      'getAgentProfile',
      'getActiveAgentProfile',
      'getAgentBuilderDraft',
      'listReadyAgentBuilderDrafts',
      'saveAgentBuilderDraft',
      'discardAgentBuilderDraft',
      'commitAgentBuilderDraft',
      'getOrCreateDefaultAgentProfile',
      'listAgentProfiles',
      'createAgentProfile',
      'updateAgentProfile',
      'countAgentProfilesByModelConfigId',
      'archiveAgentProfile',
      'assignWorkspaceAgentProfile',
      'getWorkspaceAgentProfileBinding',
      'getWorkspaceAgentProfileId',
      'getWorkspaceInteractionMode',
      'setWorkspaceInteractionMode',
      'deleteWorkspaceAgentProfile',
      'countWorkspaceAgentProfileMappings',
      'peekAgentProfileForWorkspace',
      'getAgentProfileForWorkspace',
    ],
  },
  {
    module: 'src/db/workspaces.ts',
    namespace: workspaces,
    functions: [
      'getWorkspaceRecord',
      'listWorkspaceRecords',
      'getWorkspaceRuntimeSession',
      'listWorkspaceRuntimeSessionsByWorkspace',
      'listAgentChannelMountsForProfile',
      'listAgentChannelMountsByWorkspace',
    ],
    types: ['WorkspaceRecord', 'AgentChannelMountRecord'],
  },
  {
    module: 'src/db/group-registry.ts',
    namespace: registeredGroups,
    functions: [
      'getRegisteredGroup',
      'setRegisteredGroup',
      'updateRegisteredGroupAvatar',
      'deleteRegisteredGroup',
      'backfillEmptyAllowlistsForChannelAccount',
      'getJidsByFolder',
      'hasContainerModeGroups',
      'forceActiveAdminRuntimesToHost',
      'getAllRegisteredGroups',
      'getGroupsByTargetAgent',
      'getGroupsByTargetMainJid',
      'upsertChannelMount',
      'getChannelMount',
      'listChannelMountsByWorkspace',
      'listChannelMountsBySession',
      'getImContextBinding',
      'getImContextBindingByRootMessageId',
      'upsertImContextBinding',
      'listImContextBindingsByWorkspace',
      'listImContextBindingsByAgent',
      'touchImContextBindingActivity',
      'getHomeGroup',
      'ensureUserHomeGroup',
      'deleteImGroupRecord',
    ],
    constants: ['VALID_ACTIVATION_MODES'],
  },
  {
    module: 'src/db/accounts.ts',
    namespace: accounts,
    functions: [
      'getActiveAccount',
      'createUser',
      'createInitialAdminUser',
      'getUserById',
      'getUserByUsername',
      'getUserCount',
      'updateUserFields',
      'createUserSession',
      'getSessionWithUser',
      'getUserSessions',
      'deleteUserSession',
      'deleteUserSessionsByUserId',
      'updateSessionLastActive',
      'getExpiredSessionIds',
      'deleteExpiredSessions',
    ],
  },
  {
    module: 'src/db/web-accessors.ts',
    namespace: webAccessors,
    functions: [
      'getPinnedGroups',
      'pinGroup',
      'unpinGroup',
      'getMessagesPage',
      'getMessagesAfter',
      'getLatestMessagePreviewPerChat',
      'getMessagesPageMulti',
      'getMessagesAfterMulti',
    ],
  },
  {
    module: 'src/db/workspace-lifecycle.ts',
    namespace: workspaceLifecycle,
    functions: ['rebuildWorkspacePersistentState', 'deleteGroupData'],
  },
];

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(relative));
    else if (entry.name.endsWith('.ts')) out.push(relative);
  }
  return out;
}

describe('THESIS-33 领域定义与再导出', () => {
  for (const domain of DOMAINS) {
    test(`${domain.module} 定义领域符号，db.ts 只再导出`, () => {
      const moduleSource = read(domain.module);
      const dbSource = read('src/db.ts');
      for (const name of domain.functions) {
        expect(moduleSource, `${name} 应定义在 ${domain.module}`).toMatch(
          new RegExp(`export function ${name}\\s*[<(]`),
        );
        expect(dbSource, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
          new RegExp(`(?:export\\s+)?function ${name}\\s*[<(]`),
        );
        expect(
          db[name as keyof typeof db],
          `${name} 应经 src/db.ts 再导出`,
        ).toBe(domain.namespace[name]);
      }
      for (const name of domain.types ?? []) {
        expect(moduleSource, `${name} 应定义在 ${domain.module}`).toMatch(
          new RegExp(`export (?:interface|type) ${name}\\b`),
        );
      }
      for (const name of domain.constants ?? []) {
        expect(moduleSource, `${name} 应定义在 ${domain.module}`).toMatch(
          new RegExp(`export const ${name}\\b`),
        );
        expect(dbSource, `${name} 不应仍定义在 src/db.ts`).not.toMatch(
          new RegExp(`(?:export\\s+)?const ${name}\\b`),
        );
        expect(
          db[name as keyof typeof db],
          `${name} 应经 src/db.ts 再导出`,
        ).toBe(domain.namespace[name]);
      }
      const reexportPath = path.posix
        .basename(domain.module)
        .replace(/\.ts$/, '.js');
      expect(dbSource, `${domain.module} 的再导出应指向该模块`).toContain(
        `from './db/${reexportPath}'`,
      );
    });
  }

  test('db.ts 仍保留启动面', () => {
    const source = read('src/db.ts');
    for (const pattern of [
      /export const CURRENT_SCHEMA_VERSION = \d+;/,
      /export function isDatabaseInitialized\(/,
      /export function initDatabase\(/,
      /export function closeDatabase\(/,
      /function enforcePreMigrationBackup\(/,
    ]) {
      expect(source).toMatch(pattern);
    }
  });

  test('连接在迁移 ctx 前绑定，close 清空两域语句缓存且不解绑', () => {
    const source = read('src/db.ts');
    const bindAt = source.indexOf('bindDatabase(db);');
    expect(bindAt).toBeGreaterThan(-1);
    expect(bindAt).toBeLessThan(source.indexOf('ensureCoreTables(ctx);'));
    expect(source).toContain('resetChatStatementCaches();');
    expect(source).toContain('resetUserStatementCaches();');
    // 关闭后保留已关闭句柄，访问器错误文案与基线一致（D2/§9）。
    expect(source).not.toContain('bindDatabase(null)');
  });
});

describe('THESIS-33 生产入口与连接纪律', () => {
  test('生产代码不绕过 src/db.ts 直接导入 src/db/**', () => {
    const offenders: Array<[string, string]> = [];
    for (const file of listTsFiles('src')) {
      if (file === 'src/db.ts' || file.startsWith('src/db/')) continue;
      const source = read(file);
      const match = source.match(
        /(?:from\s+|import\s*\(\s*|import\s+)['"][^'"]*\/?(?:\.\/|\.\.\/)?db\/(?!\.)[^'"]*['"]/,
      );
      if (match) offenders.push([file, match[0]]);
    }
    expect(offenders).toEqual([]);
  });

  test('新领域模块不反向运行时导入 ../db.js', () => {
    for (const domain of DOMAINS) {
      const source = read(domain.module);
      for (const pattern of [
        /from\s+['"]\.\.\/db\.js['"]/,
        /import\s*\(\s*['"]\.\.\/db\.js['"]/,
        /require\s*\(\s*['"]\.\.\/db\.js['"]/,
      ]) {
        expect(
          source,
          `${domain.module} 不得反向导入 ../db.js（${pattern}）`,
        ).not.toMatch(pattern);
      }
    }
  });

  test('新领域模块不各自打开连接', () => {
    for (const domain of DOMAINS) {
      expect(
        read(domain.module),
        `${domain.module} 不得 new Database(`,
      ).not.toMatch(/new Database\s*\(/);
    }
  });
});
