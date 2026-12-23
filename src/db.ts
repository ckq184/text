/**
 * SQLite 数据层（better-sqlite3，库文件 data/db/messages.db）。
 *
 * 结构导览：
 * - `CURRENT_SCHEMA_VERSION`（schema 演进的唯一真相源，迁移测试直接引用）
 * - schema 辅助：hasColumn / ensureColumn / assertSchema / tableExists、
 *   外键孤儿上报（reportKnownForeignKeyOrphans）、迁移前备份门禁
 *   （createPreMigrationBackup / enforcePreMigrationBackup）
 * - `initDatabase()`：打开库 → PRAGMA（busy_timeout / WAL / synchronous=NORMAL /
 *   foreign_keys 含孤儿修复）→ 全量 CREATE TABLE IF NOT EXISTS →
 *   逐版本迁移至 head → 回写 schema_version
 * - 领域访问器在 `src/db/` 下按领域分模块（chats / sessions / agent-profiles /
 *   workspaces / channel-accounts / group-registry / workspace-lifecycle /
 *   web-accessors / accounts / sub-agents / tasks），本文件只负责连接与启动，
 *   并把它们的公开符号再导出（`Domain re-exports` 区块）。
 *
 * 迁移纪律（宪法第 2 条）：
 * - 原地升级、向后兼容；改列结构用「建 `_new` 表 → 携带数据 INSERT →
 *   DROP 旧表 → RENAME 改名」的重建法（见 registered_groups / sessions 的迁移）；
 *   加列用 `ALTER TABLE ... ADD COLUMN` 前先 PRAGMA table_info 判存在。
 * - 每次升级前强制备份（enforcePreMigrationBackup），拒绝降级打开。
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { STORE_DIR } from './config.js';
import { logger } from './logger.js';
import { bindTasksDatabase } from './db/tasks.js';
import { bindDatabase } from './db/connection.js';
import {
  ensureChatExists,
  parseChannelTurnContext,
  resetChatStatementCaches,
  storeMessageDirect,
  inboundMessageTimestamp,
} from './db/chats.js';
import {
  backfillAgentProfileDefaultsAndWorkspaceMappings,
  computeAgentProfileIdentityHash,
  insertAgentProfilePromptVersionSnapshot,
  migrateAgentProfileEffortPolicy,
  parseAgentProfileRuntimePolicy,
  removeLegacyAgentToolPolicies,
} from './db/agent-profiles.js';
import { reconcileCanonicalRuntimeProjections } from './db/workspaces.js';
import { resetUserStatementCaches } from './db/accounts.js';
import {
  bindChannelReliabilityDatabase,
  createChannelReliabilitySchema,
} from './channel-reliability-store.js';
import {
  bindWorkspaceMemoryDatabase,
  createWorkspaceMemorySchema,
} from './memory-store.js';
import { bindOwnerProfileDatabase } from './owner-profile-store.js';
import { ensureCoreTables } from './db-schema/core-tables.js';
import { ensureAuthTables } from './db-schema/auth-tables.js';
import {
  ensureAgentProfileTables,
  migrateAgentProfileColumns,
} from './db-schema/agent-profile-tables.js';
import { ensureTaskTableColumns } from './db-schema/task-tables.js';
import {
  rebuildRegisteredGroupsFolder,
  migrateLegacySchemaRebuilds,
} from './db-schema/migrations-legacy-rebuilds.js';
import {
  ensureMessageDeliveryColumns,
  reconcileChannelAccountsAndUsernames,
  cleanEmbeddedReferenceContent,
} from './db-schema/migrations-data-reconcile.js';
import { trimRetiredSchemas } from './db-schema/migrations-channel-trims.js';
import type { DbMigrationContext } from './db-schema/context.js';

let db: InstanceType<typeof Database>;
/**
 * Exported so migration tests can assert "an old database reaches head" without
 * restating the number. Hardcoding it meant every schema bump edited a dozen
 * unrelated test files, which is churn that hides real assertion changes.
 */
export const CURRENT_SCHEMA_VERSION = 79;

export function isDatabaseInitialized(): boolean {
  return Boolean(db?.open);
}

function hasColumn(tableName: string, columnName: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  return columns.some((column) => column.name === columnName);
}

function ensureColumn(
  tableName: string,
  columnName: string,
  sqlTypeWithDefault: string,
): void {
  if (hasColumn(tableName, columnName)) return;
  db.exec(
    `ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${sqlTypeWithDefault}`,
  );
}

function assertSchema(
  tableName: string,
  requiredColumns: string[],
  forbiddenColumns: string[] = [],
): void {
  const columns = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  const names = new Set(columns.map((c) => c.name));

  const missing = requiredColumns.filter((c) => !names.has(c));
  const forbidden = forbiddenColumns.filter((c) => names.has(c));

  if (missing.length > 0 || forbidden.length > 0) {
    throw new Error(
      `Incompatible DB schema in table "${tableName}". Missing: [${missing.join(', ')}], forbidden: [${forbidden.join(', ')}]. ` +
        'Please remove data/db/messages.db (or legacy store/messages.db) and restart.',
    );
  }
}

/** Internal helper — reads router_state before initDatabase exports are available. */
function getRouterStateInternal(key: string): string | undefined {
  try {
    const row = db
      .prepare('SELECT value FROM router_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value;
  } catch {
    return undefined; // Table may not exist yet on first run
  }
}

function tableExists(tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  return !!row;
}

function reportKnownForeignKeyOrphans(): void {
  if (!tableExists('users')) return;
  const specs: Array<{
    childTable: string;
    childColumn: string;
    parentTable: string;
    parentColumn: string;
  }> = [
    {
      childTable: 'user_balances',
      childColumn: 'user_id',
      parentTable: 'users',
      parentColumn: 'id',
    },
    {
      childTable: 'user_sessions',
      childColumn: 'user_id',
      parentTable: 'users',
      parentColumn: 'id',
    },
    {
      childTable: 'user_subscriptions',
      childColumn: 'user_id',
      parentTable: 'users',
      parentColumn: 'id',
    },
    {
      childTable: 'balance_transactions',
      childColumn: 'user_id',
      parentTable: 'users',
      parentColumn: 'id',
    },
  ];

  for (const spec of specs) {
    if (!tableExists(spec.childTable) || !tableExists(spec.parentTable)) {
      continue;
    }
    const result = db
      .prepare(
        `SELECT COUNT(*) AS count FROM ${spec.childTable}
         WHERE ${spec.childColumn} IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM ${spec.parentTable}
             WHERE ${spec.parentTable}.${spec.parentColumn} = ${spec.childTable}.${spec.childColumn}
           )`,
      )
      .get() as { count: number };
    if (result.count > 0) {
      logger.warn(
        {
          table: spec.childTable,
          parentTable: spec.parentTable,
          rows: result.count,
        },
        'Preserving orphaned rows for operator review before foreign-key enforcement',
      );
    }
  }
}

function sqliteStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Create a self-contained, consistent snapshot before upgrading an existing
 * database. VACUUM INTO reads through SQLite's transaction layer, so committed
 * WAL pages are included. This function intentionally runs before any schema
 * or data-reconciliation write; a backup failure aborts startup.
 */
function createPreMigrationBackup(dbPath: string, schemaVersion: number): void {
  const configuredDir = process.env.CKQCLAW_MIGRATION_BACKUP_DIR;
  const backupDir = configuredDir
    ? path.resolve(configuredDir)
    : path.join(path.dirname(dbPath), 'migration-backups');
  const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const backupPath = path.join(
    backupDir,
    `messages-v${schemaVersion}-to-v${CURRENT_SCHEMA_VERSION}-${timestamp}-${process.pid}.db`,
  );

  let probe: InstanceType<typeof Database> | undefined;
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    db.exec(`VACUUM INTO ${sqliteStringLiteral(backupPath)}`);
    probe = new Database(backupPath);
    const result = probe.pragma('quick_check', { simple: true });
    if (result !== 'ok') {
      throw new Error(`quick_check returned ${String(result)}`);
    }
    probe.close();
    probe = undefined;
    fs.chmodSync(backupPath, 0o600);
    logger.info(
      {
        backupPath,
        fromVersion: schemaVersion,
        toVersion: CURRENT_SCHEMA_VERSION,
      },
      'Created pre-migration SQLite backup',
    );
  } catch (error) {
    try {
      probe?.close();
    } catch {
      // Preserve the original backup/validation error.
    }
    for (const candidate of [
      backupPath,
      `${backupPath}-wal`,
      `${backupPath}-shm`,
    ]) {
      try {
        fs.rmSync(candidate, { force: true });
      } catch {
        // Cleanup must not hide the backup failure that blocks migration.
      }
    }
    throw new Error(
      `Refusing database migration v${schemaVersion}→v${CURRENT_SCHEMA_VERSION}: pre-migration backup failed`,
      { cause: error },
    );
  }
}

function enforcePreMigrationBackup(dbPath: string): void {
  const rawVersion = getRouterStateInternal('schema_version');
  if (rawVersion === undefined) {
    // Pre-versioned installations (and partially damaged router_state rows)
    // can still carry the legacy memory chunk index. v67 drops those tables,
    // so treat their presence as an upgrade even without a version marker.
    // A genuinely fresh database has neither table and must not create an
    // empty, misleading migration backup.
    if (tableExists('memory_chunks') || tableExists('memory_chunks_fts')) {
      createPreMigrationBackup(dbPath, 0);
    }
    return;
  }

  const schemaVersion = Number(rawVersion);
  if (!Number.isInteger(schemaVersion) || schemaVersion < 0) {
    throw new Error(`Invalid database schema version: ${rawVersion}`);
  }
  if (schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Database schema v${schemaVersion} is newer than supported v${CURRENT_SCHEMA_VERSION}; refusing downgrade`,
    );
  }
  if (schemaVersion >= 39 && schemaVersion < CURRENT_SCHEMA_VERSION) {
    createPreMigrationBackup(dbPath, schemaVersion);
  }
}

export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  db = new Database(dbPath);

  db.exec('PRAGMA busy_timeout = 5000');
  const rawSchemaVersionBeforeInit =
    getRouterStateInternal('schema_version') ?? null;
  try {
    enforcePreMigrationBackup(dbPath);
  } catch (error) {
    db.close();
    throw error;
  }

  // Enable WAL mode for better concurrency and performance only after the
  // upgrade backup gate has completed without mutating the source schema.
  db.exec('PRAGMA journal_mode = WAL');
  // WAL + NORMAL is the documented safe pairing: commits stop fsyncing the
  // WAL on every transaction (measured 21x on this driver's synchronous
  // writes) while checkpoints still sync. Worst case on power loss is losing
  // the last instants of committed work, never corruption.
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA temp_store = MEMORY');
  reportKnownForeignKeyOrphans();
  // Enable foreign-key enforcement. SQLite defaults to OFF for backward
  // compatibility, so all FK declarations on existing schemas are silent
  // no-ops without this PRAGMA. `messages → chats` orphans are the residue of
  // an interrupted chat-deletion cascade, so completing that cascade here is
  // safe and keeps enforcement on. Any other violation class (e.g. billing
  // rows deliberately preserved for operator review) still resets enforcement
  // to OFF, because turning it on with violations would refuse the next write.
  try {
    db.exec('PRAGMA foreign_keys = ON');
    let violations = db.prepare('PRAGMA foreign_key_check').all() as Array<{
      table: string;
      rowid: number;
      parent: string;
      fkid: number;
    }>;
    const messageOrphans = violations.filter(
      (v) => v.table === 'messages' && v.parent === 'chats',
    );
    if (messageOrphans.length > 0 && tableExists('chats')) {
      const repaired = db
        .prepare(
          'DELETE FROM messages WHERE chat_jid NOT IN (SELECT jid FROM chats)',
        )
        .run().changes;
      logger.info(
        { repaired },
        'Removed orphaned messages left behind by an interrupted chat deletion',
      );
      violations = db
        .prepare('PRAGMA foreign_key_check')
        .all() as typeof violations;
    }
    if (violations.length > 0) {
      const summary = violations
        .slice(0, 10)
        .map((v) => `${v.table} → ${v.parent}`)
        .join(', ');
      logger.warn(
        { violationCount: violations.length, sample: summary },
        'Foreign-key violations detected; disabling enforcement to avoid blocking writes. Clean up orphans (PRAGMA foreign_key_check) and restart to re-enable.',
      );
      db.exec('PRAGMA foreign_keys = OFF');
    }
  } catch (err) {
    logger.error({ err }, 'Failed to enable foreign-key enforcement');
  }
  // 领域模块（src/db/*）经 bindDatabase() 取用同一连接；必须在迁移 ctx 与
  // ensure*Tables 之前绑定。
  bindDatabase(db);
  const ctx: DbMigrationContext = {
    db,
    rawSchemaVersionBeforeInit,
    ensureColumn,
    assertSchema,
    tableExists,
    hasColumn,
    getRouterStateInternal,
    migrateAgentProfileEffortPolicy,
    parseAgentProfileRuntimePolicy,
    computeAgentProfileIdentityHash,
    insertAgentProfilePromptVersionSnapshot,
    backfillAgentProfileDefaultsAndWorkspaceMappings,
    removeLegacyAgentToolPolicies,
    reconcileCanonicalRuntimeProjections,
    parseChannelTurnContext,
  };
  ensureCoreTables(ctx);

  // ── 以下进入逐版本迁移区（老库 → head）──
  // 门控为五种异构风格并存（`?? '0'` 新库视作 v0 执行 / `curVer &&` 新库
  // 跳过 / `!vXCheck ||` 新库执行 / 结构探测与版本号无关 / 无门控幂等操作
  // 每次启动重放），顺序即历史，不抽统一注册表——统一会改变全新安装行为。
  // 加列：PRAGMA table_info 判存在后 ALTER TABLE ... ADD COLUMN；
  // 改列结构：`_new` 表重建四步（CREATE _new → INSERT 携带数据 → DROP 旧表 →
  // RENAME 改名）。新增迁移必须追加在末尾并递增 CURRENT_SCHEMA_VERSION。

  // v64 -> v65: Workspace is the only durable memory continuity boundary.
  // Create and bind this before canonical projection reconciliation because
  // that pass can delete ghost workspaces and must also purge their memory
  // even when legacy FK violations forced foreign_keys=OFF.
  createWorkspaceMemorySchema(db);
  bindWorkspaceMemoryDatabase(db);

  ensureAuthTables(ctx);

  ensureAgentProfileTables(ctx);

  ensureTaskTableColumns(ctx);
  // 任务域访问器在 ./db/tasks.ts，迁移到 head 后注入连接与 messages 依赖。
  bindTasksDatabase(db, { ensureChatExists, storeMessageDirect });
  rebuildRegisteredGroupsFolder(ctx);
  ensureMessageDeliveryColumns(ctx);
  migrateLegacySchemaRebuilds(ctx);

  migrateAgentProfileColumns(ctx);

  reconcileChannelAccountsAndUsernames(ctx);

  // v59 -> v60: durable, provider-neutral channel inbox / Agent turn /
  // per-artifact outbox / streaming-card state. The store module owns the
  // schema and fenced APIs; db.ts only binds it to this process connection.
  createChannelReliabilitySchema(db);
  bindChannelReliabilityDatabase(db);

  cleanEmbeddedReferenceContent(ctx);

  trimRetiredSchemas(ctx);

  // 全部迁移完成后回写版本号；下次启动仅门控段按版本跳过，无门控幂等段
  // 照常重放（本函数不存在整体短路）。该值也作为「库版本 ≥ 程序要求」的
  // 降级判定依据。
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run('schema_version', String(CURRENT_SCHEMA_VERSION));
}

// ===================== Task domain (moved to ./db/tasks.ts) =====================
//
// 定时任务定义 / 运行 / 日志访问器在 `src/db/tasks.ts`（THESIS-32），
// 通知载荷与收据访问器在 `src/db/task-notifications.ts`（SLIM-06a）；
// 此处仅再导出：名称、签名与行为不变，`src/db.ts` 仍是生产代码的唯一入口。

export {
  createTask,
  getTaskById,
  getAllTasks,
  getDeletedTasks,
  pauseWorkspaceTasksForRebuild,
  restoreWorkspaceTasksAfterFailedRebuild,
  updateTask,
  updateTaskWithRevision,
  softDeleteTaskWithRevision,
  restoreTaskWithRevision,
  permanentlyDeleteTasksWithRevisions,
  getDueTaskDefinitionsV2,
  createTaskRun,
  materializeTaskOccurrence,
  recordTaskRunContinuationRequest,
  getTaskRunsPendingContinuation,
  createContinuationTaskRun,
  settleTaskRunNeedsHuman,
  settleTaskRunContinuationAbandoned,
  getTaskRunById,
  getActiveTaskRunForTask,
  getTaskRunsForTask,
  getTaskRunsByStatus,
  claimNextTaskRun,
  markTaskRunExecutionStarted,
  failExpiredStartedTaskRuns,
  renewTaskRunLease,
  releaseTaskRunForRetry,
  completeTaskRun,
  completeIsolatedTaskRunWithWorkspaceResultIntent,
  storeScheduledGroupPromptAndCompleteRun,
  finalizeDeliveredGroupTaskRun,
  storeScheduledGroupWorkspaceResultAndFinalize,
  cancelTaskRun,
  cancelDeliveredGroupTaskRunWithWorkspaceIntent,
  getNextTaskRunWakeAt,
  getNextScheduledTaskWakeAt,
  logTaskRun,
  logTaskRunStart,
  updateTaskRunLog,
  cleanupStaleRunningLogs,
  cleanupOldTaskRunLogs,
  getTaskRunLogs,
} from './db/tasks.js';

export {
  recordTaskRunNotificationReceipt,
  recordGroupWorkspaceProjectionFailureAndFinalize,
  replaceTaskRunNotificationReceipt,
  finalizeTaskRunNotificationIfPending,
  claimNextTaskRunNotification,
  finalizeExpiredTaskRunNotificationAttempts,
  renewTaskRunNotificationLease,
  completeTaskRunNotificationAttempt,
} from './db/task-notifications.js';

export type {
  TaskRunTextNotificationPayload,
  TaskRunAtomicNotificationPayload,
  TaskRunNotificationPayload,
  TaskRunNotificationReceipt,
  ClaimedTaskRunNotification,
} from './db/task-notifications.js';

// ===================== Domain re-exports (THESIS-33) =====================
//
// 领域访问器已搬到 `src/db/` 下；这里只再导出，名称、签名与行为不变，
// `src/db.ts` 仍是生产代码的唯一入口。

export {
  storeChatMetadata,
  updateChatName,
  getAllChats,
  getLastGroupSync,
  setLastGroupSync,
  ensureChatExists,
  storeMessageDirect,
  inboundMessageTimestamp,
  getMessageChannelTurnContext,
  setMessageFollowUp,
  listQueuedFollowUps,
  getQueuedFollowUp,
  getFollowUpDeliveryStatus,
  getQueuedFollowUpChatJids,
  prioritizeQueuedFollowUp,
  updateQueuedFollowUpContent,
  moveQueuedFollowUp,
  claimNextQueuedFollowUp,
  releaseQueuedFollowUp,
  restorePromotingFollowUp,
  cancelQueuedFollowUp,
  updateLatestMessageTokenUsage,
  getNewMessages,
  getMessagesSince,
  deleteChatHistory,
  deleteMessagesForChatJid,
  getMessage,
  getAgentBuilderInputMessage,
  deleteMessage,
} from './db/chats.js';

export {
  createChannelAccount,
  getChannelAccount,
  getDefaultChannelAccount,
  getLegacyChannelAccount,
  listChannelAccounts,
  listEnabledChannelAccounts,
  updateChannelAccount,
  updateChannelAccountStatus,
  updateChannelAccountAuthStatus,
  countChannelAccountBindings,
  deleteChannelAccount,
} from './db/channel-accounts.js';

export {
  createAgent,
  getAgent,
  listAgentsByJid,
  updateAgentStatus,
  updateAgentLastImJid,
  updateAgentInfo,
  updateAgentContextInfo,
  deleteCompletedAgents,
  archiveInactiveConversationAgents,
  getRunningTaskAgentsByChat,
  markRunningTaskAgentsAsError,
  markAllRunningTaskAgentsAsError,
  markStaleSpawnAgentsAsError,
  listActiveConversationAgents,
  deleteAgent,
} from './db/sub-agents.js';

export {
  getRouterState,
  setRouterState,
  setRouterStateBatch,
  getAllChatJids,
  deleteRouterState,
  getRouterStateByPrefix,
  getSession,
  getSessionChannelOwner,
  setSessionChannelOwnerOnce,
  setSession,
  deleteSession,
  clearSessionChannelOwner,
  deleteWorkspaceSessions,
  getSessionProviderId,
  setSessionProviderId,
  getSessionAgentIdentity,
  deleteSessionsByProviderIdAroundCommit,
  getAllSessions,
} from './db/sessions.js';

export {
  normalizeAgentProfileRuntimePolicy,
  mergeAgentProfileRuntimePolicy,
  migrateAgentProfileAutoCompactWindow,
  computeAgentProfileIdentityHash,
  listAgentProfilePromptVersions,
  getAgentProfilePromptVersion,
  getAgentProfile,
  getActiveAgentProfile,
  getAgentBuilderDraft,
  listReadyAgentBuilderDrafts,
  saveAgentBuilderDraft,
  discardAgentBuilderDraft,
  commitAgentBuilderDraft,
  getOrCreateDefaultAgentProfile,
  listAgentProfiles,
  createAgentProfile,
  updateAgentProfile,
  countAgentProfilesByModelConfigId,
  archiveAgentProfile,
  assignWorkspaceAgentProfile,
  getWorkspaceAgentProfileBinding,
  getWorkspaceAgentProfileId,
  getWorkspaceInteractionMode,
  setWorkspaceInteractionMode,
  deleteWorkspaceAgentProfile,
  countWorkspaceAgentProfileMappings,
  peekAgentProfileForWorkspace,
  getAgentProfileForWorkspace,
} from './db/agent-profiles.js';

export {
  getWorkspaceRecord,
  listWorkspaceRecords,
  getWorkspaceRuntimeSession,
  listWorkspaceRuntimeSessionsByWorkspace,
  listAgentChannelMountsForProfile,
  listAgentChannelMountsByWorkspace,
} from './db/workspaces.js';

export type {
  WorkspaceRecord,
  AgentChannelMountRecord,
} from './db/workspaces.js';

export {
  getRegisteredGroup,
  setRegisteredGroup,
  updateRegisteredGroupAvatar,
  deleteRegisteredGroup,
  backfillEmptyAllowlistsForChannelAccount,
  getJidsByFolder,
  hasContainerModeGroups,
  forceActiveAdminRuntimesToHost,
  getAllRegisteredGroups,
  getGroupsByTargetAgent,
  getGroupsByTargetMainJid,
  upsertChannelMount,
  getChannelMount,
  listChannelMountsByWorkspace,
  listChannelMountsBySession,
  getImContextBinding,
  getImContextBindingByRootMessageId,
  upsertImContextBinding,
  listImContextBindingsByWorkspace,
  listImContextBindingsByAgent,
  touchImContextBindingActivity,
  getHomeGroup,
  ensureUserHomeGroup,
  deleteImGroupRecord,
  VALID_ACTIVATION_MODES,
} from './db/group-registry.js';

export {
  getActiveAccount,
  createUser,
  createInitialAdminUser,
  getUserById,
  getUserByUsername,
  getUserCount,
  updateUserFields,
  createUserSession,
  getSessionWithUser,
  getUserSessions,
  deleteUserSession,
  deleteUserSessionsByUserId,
  updateSessionLastActive,
  getExpiredSessionIds,
  deleteExpiredSessions,
} from './db/accounts.js';

export {
  getPinnedGroups,
  pinGroup,
  unpinGroup,
  getMessagesPage,
  getMessagesAfter,
  getLatestMessagePreviewPerChat,
  getMessagesPageMulti,
  getMessagesAfterMulti,
} from './db/web-accessors.js';

export {
  rebuildWorkspacePersistentState,
  deleteGroupData,
} from './db/workspace-lifecycle.js';

/**
 * Close the database connection.
 * Should be called during graceful shutdown.
 */
export function closeDatabase(): void {
  bindTasksDatabase(null);
  resetChatStatementCaches();
  resetUserStatementCaches();
  bindChannelReliabilityDatabase(null);
  bindWorkspaceMemoryDatabase(null);
  bindOwnerProfileDatabase(null);
  if (db) {
    db.close();
  }
}
