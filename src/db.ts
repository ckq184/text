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
 *   workspaces / channel-accounts / registered-groups / workspace-lifecycle /
 *   web-accessors / users / sub-agents / tasks），本文件只负责连接与启动，
 *   并把它们的公开符号再导出（`Domain re-exports` 区块）。
 *
 * 迁移纪律（宪法第 2 条）：
 * - 原地升级、向后兼容；改列结构用「建 `_new` 表 → 携带数据 INSERT →
 *   DROP 旧表 → RENAME 改名」的重建法（见 registered_groups / sessions 的迁移）；
 *   加列用 `ALTER TABLE ... ADD COLUMN` 前先 PRAGMA table_info 判存在。
 * - 每次升级前强制备份（enforcePreMigrationBackup），拒绝降级打开。
 */
import crypto from 'crypto';
import Database from './sqlite-compat.js';
import fs from 'fs';
import path from 'path';

import { STORE_DIR } from './config.js';
import { normalizeAgentEffort } from './agent-effort.js';
import { logger } from './logger.js';
import {
  AgentProfile,
  AgentBuilderDefinition,
  AgentBuilderDraft,
  AgentProfilePromptMode,
  AgentProfilePrompts,
  AgentProfilePromptVersion,
  AgentProfileRuntimePolicy,
  AgentKind,
  AgentStatus,
  ChannelMount,
  ChannelTurnContext,
  ChannelAccount,
  ChannelProvider,
  ExecutionMode,
  InteractionMode,
  MessageFinalizationReason,
  FollowUpMode,
  FollowUpStatus,
  QueuedFollowUp,
  NewMessage,
  MessageCursor,
  MessageSourceKind,
  ImContextBinding,
  RegisteredGroup,
  SubAgent,
  User,
  UserStatus,
  UserRole,
  UserSession,
  UserSessionWithUser,
  WorkspaceAgentProfileBinding,
} from './types.js';
import { bindTasksDatabase } from './db/tasks.js';
import { bindDatabase } from './db/connection.js';
import {
  ensureChatExists,
  normalizeMessageRow,
  parseChannelTurnContext,
  resetChatStatementCaches,
  storeMessageDirect,
} from './db/chats.js';
import { getAgent } from './db/sub-agents.js';
import { toUtf8String } from './db/shared.js';
import { channelConversationJid } from './channel-address.js';
import { getChannelFromJid } from './channel-prefixes.js';
import { parseAudienceMode } from './im-audience-policy.js';
import { parseContainerConfig } from './mount-security.js';
import {
  includeClaudePresetForMode,
  normalizeAgentProfilePrompts,
  promptModeFromLegacyPreset,
} from './agent-profile-prompts.js';
import {
  bindChannelReliabilityDatabase,
  createChannelReliabilitySchema,
} from './channel-reliability-store.js';
import {
  bindWorkspaceMemoryDatabase,
  createWorkspaceMemorySchema,
  deleteWorkspaceMemoryData,
  resetWorkspaceMemoryData,
} from './memory-store.js';
import {
  bindOwnerProfileDatabase,
  CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY,
} from './owner-profile-store.js';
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

// Prepared statement cache — lazy-initialized on first use after initDatabase().
// 聊天/消息域语句缓存在 ./db/chats.ts（THESIS-33）；这里只剩用户会话语句。
let _stmts: {
  getSessionWithUser: any;
  deleteSession: any;
  updateSessionLastActive: any;
  getExpiredSessionIds: any;
} | null = null;

function stmts() {
  if (!_stmts) {
    _stmts = {
      getSessionWithUser: db.prepare(
        `SELECT s.*, u.username, u.role, u.status, u.display_name, u.must_change_password
         FROM user_sessions s
         JOIN users u ON s.user_id = u.id
         WHERE s.id = ?`,
      ),
      deleteSession: db.prepare('DELETE FROM user_sessions WHERE id = ?'),
      updateSessionLastActive: db.prepare(
        'UPDATE user_sessions SET last_active_at = ? WHERE id = ?',
      ),
      getExpiredSessionIds: db.prepare(
        'SELECT id FROM user_sessions WHERE expires_at < ?',
      ),
    };
  }
  return _stmts;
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
// 定时任务定义 / 运行 / 通知 / 日志访问器已搬到 `src/db/tasks.ts`（THESIS-32），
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
  recordTaskRunNotificationReceipt,
  recordGroupWorkspaceProjectionFailureAndFinalize,
  replaceTaskRunNotificationReceipt,
  finalizeTaskRunNotificationIfPending,
  claimNextTaskRunNotification,
  finalizeExpiredTaskRunNotificationAttempts,
  renewTaskRunNotificationLease,
  completeTaskRunNotificationAttempt,
  getNextTaskRunWakeAt,
  getNextScheduledTaskWakeAt,
  logTaskRun,
  logTaskRunStart,
  updateTaskRunLog,
  cleanupStaleRunningLogs,
  cleanupOldTaskRunLogs,
  getTaskRunLogs,
} from './db/tasks.js';

export type {
  TaskRunTextNotificationPayload,
  TaskRunAtomicNotificationPayload,
  TaskRunNotificationPayload,
  TaskRunNotificationReceipt,
  ClaimedTaskRunNotification,
} from './db/tasks.js';
// --- Router state accessors ---

export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

/**
 * Persist several router_state keys in one transaction. The cursor save path
 * runs on every processed message batch; four independent auto-committed
 * writes meant four WAL syncs where one suffices.
 */
export function setRouterStateBatch(
  entries: ReadonlyArray<readonly [key: string, value: string]>,
): void {
  if (entries.length === 0) return;
  const stmt = db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  );
  db.transaction(() => {
    for (const [key, value] of entries) stmt.run(key, value);
  })();
}

/** All chat JIDs currently present, for cursor-map pruning. */
export function getAllChatJids(): string[] {
  return (
    db.prepare('SELECT jid FROM chats').all() as Array<{ jid: string }>
  ).map((row) => row.jid);
}

export function deleteRouterState(key: string): void {
  db.prepare('DELETE FROM router_state WHERE key = ?').run(key);
}

export function getRouterStateByPrefix(
  prefix: string,
): Array<{ key: string; value: string }> {
  return db
    .prepare('SELECT key, value FROM router_state WHERE key LIKE ?')
    .all(`${prefix}%`) as Array<{ key: string; value: string }>;
}

// --- Session accessors ---

export function getSession(
  groupFolder: string,
  agentId?: string | null,
): string | undefined {
  const effectiveAgentId = agentId || '';
  const row = db
    .prepare(
      'SELECT session_id FROM sessions WHERE group_folder = ? AND agent_id = ?',
    )
    .get(groupFolder, effectiveAgentId) as { session_id: string } | undefined;
  return row?.session_id;
}

function sessionChannelOwnerKey(
  groupFolder: string,
  agentId?: string | null,
): string {
  return `channel_session_owner:${groupFolder}:${agentId || 'main'}`;
}

/** The first native transport that owns a logical warm Session. */
export function getSessionChannelOwner(
  groupFolder: string,
  agentId?: string | null,
): string | undefined {
  return getRouterState(sessionChannelOwnerKey(groupFolder, agentId));
}

/** Persist-once: later Web or sibling IM inputs cannot steal ownership. */
export function setSessionChannelOwnerOnce(
  groupFolder: string,
  agentId: string | null | undefined,
  sourceJid: string,
): string {
  const key = sessionChannelOwnerKey(groupFolder, agentId);
  db.prepare(
    'INSERT OR IGNORE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, sourceJid);
  return getRouterState(key) ?? sourceJid;
}

export function setSession(
  groupFolder: string,
  sessionId: string,
  agentId?: string | null,
  agentIdentity?: {
    agentProfileId?: string | null;
    agentProfileVersion?: number | null;
    identityHash?: string | null;
  },
): void {
  const effectiveAgentId = agentId || '';
  db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions (group_folder, session_id, agent_id) VALUES (?, ?, ?)
       ON CONFLICT(group_folder, agent_id) DO UPDATE SET session_id = excluded.session_id`,
    ).run(groupFolder, sessionId, effectiveAgentId);
    if (agentIdentity) {
      db.prepare(
        `UPDATE sessions
         SET agent_profile_id = ?, agent_profile_version = ?, identity_hash = ?
         WHERE group_folder = ? AND agent_id = ?`,
      ).run(
        agentIdentity.agentProfileId ?? null,
        agentIdentity.agentProfileVersion ?? null,
        agentIdentity.identityHash ?? null,
        groupFolder,
        effectiveAgentId,
      );
    }
    syncWorkspaceRuntimeSessionProjection(groupFolder, effectiveAgentId);
  })();
}

export function deleteSession(
  groupFolder: string,
  agentId?: string | null,
): void {
  const effectiveAgentId = agentId || '';
  db.transaction(() => {
    db.prepare(
      'DELETE FROM sessions WHERE group_folder = ? AND agent_id = ?',
    ).run(groupFolder, effectiveAgentId);
    db.prepare(
      'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
    ).run(groupFolder, effectiveAgentId);
  })();
}

/**
 * Forget the transport identity of a logical conversation. SDK/provider resume
 * resets must not call this: the first native channel remains the Session
 * owner across model/profile recovery. Only explicit conversation deletion or
 * user-requested reset starts a new channel-ownership lifecycle.
 */
export function clearSessionChannelOwner(
  groupFolder: string,
  agentId?: string | null,
): void {
  db.prepare('DELETE FROM router_state WHERE key = ?').run(
    sessionChannelOwnerKey(groupFolder, agentId),
  );
}

/** Invalidate every SDK resume token associated with a workspace. */
export function deleteWorkspaceSessions(groupFolder: string): void {
  db.transaction(() => {
    db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(groupFolder);
    db.prepare(
      'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
    ).run(groupFolder);
  })();
}

/**
 * Get the provider_id bound to a session (group_folder + agent_id).
 * Returns undefined if no row or no binding recorded.
 *
 * Used by ProviderPool sticky-selection: when resuming a Claude session that
 * already produced thinking blocks, route back to the same provider/account so
 * thinking-block signatures validate.
 */
export function getSessionProviderId(
  groupFolder: string,
  agentId?: string | null,
): string | undefined {
  const effectiveAgentId = agentId || '';
  const row = db
    .prepare(
      'SELECT provider_id FROM sessions WHERE group_folder = ? AND agent_id = ?',
    )
    .get(groupFolder, effectiveAgentId) as
    | { provider_id: string | null }
    | undefined;
  return row?.provider_id ?? undefined;
}

/**
 * Bind a session to a specific provider_id, or clear the binding (provider_id=null).
 * Upserts a sessions row if one does not yet exist (with empty session_id).
 */
export function setSessionProviderId(
  groupFolder: string,
  agentId: string | null | undefined,
  providerId: string | null,
): void {
  const effectiveAgentId = agentId || '';
  db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions (group_folder, session_id, agent_id, provider_id)
       VALUES (?, '', ?, ?)
       ON CONFLICT(group_folder, agent_id) DO UPDATE SET provider_id = excluded.provider_id`,
    ).run(groupFolder, effectiveAgentId, providerId);
    syncWorkspaceRuntimeSessionProjection(groupFolder, effectiveAgentId);
  })();
}

interface SessionAgentIdentity {
  agent_profile_id: string | null;
  agent_profile_version: number | null;
  identity_hash: string | null;
}

export function getSessionAgentIdentity(
  groupFolder: string,
  agentId?: string | null,
): SessionAgentIdentity | undefined {
  const effectiveAgentId = agentId || '';
  const row = db
    .prepare(
      `SELECT agent_profile_id, agent_profile_version, identity_hash
       FROM sessions
       WHERE group_folder = ? AND agent_id = ?`,
    )
    .get(groupFolder, effectiveAgentId) as SessionAgentIdentity | undefined;
  return row;
}

const DEFAULT_AGENT_PROFILE_RUNTIME_POLICY: AgentProfileRuntimePolicy = {
  reasoning: { effort: 'inherit' },
  context: {
    source: 'managed',
    auto_compact_window: 0,
    auto_compact_percentage: 0,
  },
  skills: { mode: 'inherit', ids: [] },
  mcp: { mode: 'inherit', ids: [] },
};

type RuntimePolicyInput = Partial<{
  reasoning: Partial<AgentProfileRuntimePolicy['reasoning']> | null;
  context: Partial<AgentProfileRuntimePolicy['context']> | null;
  skills:
    | (Partial<Omit<AgentProfileRuntimePolicy['skills'], 'host'>> & {
        host?: Partial<
          NonNullable<AgentProfileRuntimePolicy['skills']['host']>
        > | null;
      })
    | null;
  mcp: Partial<AgentProfileRuntimePolicy['mcp']> | null;
}>;

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeMode<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function normalizeAgentProfileRuntimePolicy(
  input?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): AgentProfileRuntimePolicy {
  const raw = (input ?? {}) as RuntimePolicyInput | AgentProfileRuntimePolicy;
  const normalized: AgentProfileRuntimePolicy = {
    reasoning: {
      effort: normalizeAgentEffort(raw.reasoning?.effort),
    },
    context: {
      source: normalizeMode(
        raw.context?.source,
        ['managed', 'host_claude'] as const,
        'managed',
      ),
      auto_compact_window: (() => {
        const value = raw.context?.auto_compact_window;
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        return Math.min(1_000_000, Math.max(100_000, Math.floor(value)));
      })(),
      auto_compact_percentage: (() => {
        const value = raw.context?.auto_compact_percentage;
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        return Math.min(90, Math.max(50, Math.floor(value)));
      })(),
    },
    skills: {
      mode: normalizeMode(
        raw.skills?.mode,
        ['inherit', 'custom', 'disabled'] as const,
        'inherit',
      ),
      ids: normalizeIdList(raw.skills?.ids),
      ...(raw.skills?.host
        ? {
            host: {
              mode: normalizeMode(
                raw.skills.host.mode,
                ['inherit', 'custom', 'disabled'] as const,
                'disabled',
              ),
              ids: normalizeIdList(raw.skills.host.ids),
            },
          }
        : {}),
    },
    mcp: {
      mode: normalizeMode(
        raw.mcp?.mode,
        ['inherit', 'custom', 'disabled'] as const,
        'inherit',
      ),
      ids: normalizeIdList(raw.mcp?.ids),
    },
  };
  if (normalized.context.auto_compact_percentage > 0) {
    normalized.context.auto_compact_window = 0;
  }
  return normalized;
}

/** Merge a PATCH-shaped policy without resetting omitted sibling fields. */
export function mergeAgentProfileRuntimePolicy(
  current: AgentProfileRuntimePolicy,
  patch: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): AgentProfileRuntimePolicy {
  if (patch === null) return normalizeAgentProfileRuntimePolicy();
  const has = (key: keyof RuntimePolicyInput) =>
    Object.prototype.hasOwnProperty.call(patch, key);
  const mergeCapability = <T extends 'skills' | 'mcp'>(key: T) => {
    const value = patch[key];
    if (value === null) return DEFAULT_AGENT_PROFILE_RUNTIME_POLICY[key];
    const merged = {
      mode: value?.mode ?? current[key].mode,
      ids: value?.ids ?? current[key].ids,
    };
    if (key !== 'skills') return merged;
    const skillsValue = value as RuntimePolicyInput['skills'];
    if (skillsValue?.host === null) return merged;
    const currentHost = current.skills.host;
    if (skillsValue?.host !== undefined) {
      return {
        ...merged,
        host: {
          mode: skillsValue.host.mode ?? currentHost?.mode ?? 'disabled',
          ids: skillsValue.host.ids ?? currentHost?.ids ?? [],
        },
      };
    }
    return currentHost ? { ...merged, host: currentHost } : merged;
  };

  return normalizeAgentProfileRuntimePolicy({
    reasoning: has('reasoning')
      ? patch.reasoning === null
        ? DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.reasoning
        : {
            effort: patch.reasoning?.effort ?? current.reasoning.effort,
          }
      : current.reasoning,
    context: has('context')
      ? patch.context === null
        ? DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.context
        : {
            source: patch.context?.source ?? current.context.source,
            auto_compact_window:
              patch.context?.auto_compact_window ??
              current.context.auto_compact_window,
            auto_compact_percentage:
              patch.context?.auto_compact_percentage ??
              current.context.auto_compact_percentage,
          }
      : current.context,
    skills: has('skills') ? mergeCapability('skills') : current.skills,
    mcp: has('mcp') ? mergeCapability('mcp') : current.mcp,
  });
}

function serializeAgentProfileRuntimePolicy(
  input?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): string {
  return JSON.stringify(normalizeAgentProfileRuntimePolicy(input));
}

/** Persist the v69 inherited effort default into legacy runtime-policy JSON. */
function migrateAgentProfileEffortPolicy(): number {
  const rows = db
    .prepare('SELECT id, runtime_policy FROM agent_profiles')
    .all() as Array<{ id: string; runtime_policy: unknown }>;
  const update = db.prepare(
    'UPDATE agent_profiles SET runtime_policy = ? WHERE id = ?',
  );
  let migrated = 0;
  db.transaction(() => {
    for (const row of rows) {
      let next: Record<string, unknown> | AgentProfileRuntimePolicy;
      try {
        const parsed =
          typeof row.runtime_policy === 'string'
            ? JSON.parse(row.runtime_policy)
            : row.runtime_policy;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Legacy Agent runtime policy is not an object');
        }
        const raw = parsed as Record<string, unknown>;
        const rawReasoning =
          raw.reasoning &&
          typeof raw.reasoning === 'object' &&
          !Array.isArray(raw.reasoning)
            ? (raw.reasoning as Record<string, unknown>)
            : {};
        next = {
          ...raw,
          reasoning: {
            ...rawReasoning,
            effort: normalizeAgentEffort(rawReasoning.effort),
          },
        };
      } catch {
        // Invalid legacy JSON is normalized to the safe inherited default.
        next = normalizeAgentProfileRuntimePolicy();
      }
      const serialized = JSON.stringify(next);
      if (serialized === row.runtime_policy) continue;
      update.run(serialized, row.id);
      migrated += 1;
    }
  })();
  return migrated;
}

/**
 * Remove the retired Agent-level tool boundary from persisted profiles.
 * Profiles that previously restricted tools receive a new identity version so
 * their next run cannot resume a session created under the old restriction.
 */
function removeLegacyAgentToolPolicies(): void {
  const rows = db.prepare('SELECT * FROM agent_profiles').all() as Array<
    Record<string, unknown>
  >;
  const legacyRows = rows.filter((row) => {
    try {
      const parsed =
        typeof row.runtime_policy === 'string'
          ? JSON.parse(row.runtime_policy)
          : row.runtime_policy;
      return (
        parsed !== null &&
        typeof parsed === 'object' &&
        Object.prototype.hasOwnProperty.call(parsed, 'tools')
      );
    } catch {
      return false;
    }
  });
  if (legacyRows.length === 0) return;

  const update = db.prepare(
    `UPDATE agent_profiles
     SET runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
     WHERE id = ?`,
  );
  const now = new Date().toISOString();
  db.transaction(() => {
    for (const row of legacyRows) {
      const profile = mapAgentProfileRow(row);
      const identityHash = computeAgentProfileIdentityHash(
        profile,
        profile.runtime_policy,
        profile.name,
      );
      const identityChanged = identityHash !== profile.identity_hash;
      update.run(
        serializeAgentProfileRuntimePolicy(profile.runtime_policy),
        identityHash,
        identityChanged ? profile.version + 1 : profile.version,
        identityChanged ? now : profile.updated_at,
        profile.id,
      );
    }
  })();
  logger.info(
    { rows: legacyRows.length },
    'Removed retired Agent tool policies from persisted profiles',
  );
}

export function migrateAgentProfileAutoCompactWindow(
  legacyValue: number | undefined,
): number {
  if (legacyValue === undefined) return 0;
  const value = Math.min(1_000_000, Math.max(100_000, Math.floor(legacyValue)));
  const rows = db
    .prepare(
      'SELECT id, runtime_policy FROM agent_profiles WHERE is_default = 0',
    )
    .all() as Array<{ id: string; runtime_policy: unknown }>;
  const update = db.prepare(
    'UPDATE agent_profiles SET runtime_policy = ? WHERE id = ?',
  );
  let migrated = 0;
  db.transaction(() => {
    for (const row of rows) {
      let raw: Record<string, unknown> = {};
      try {
        const parsed =
          typeof row.runtime_policy === 'string'
            ? JSON.parse(row.runtime_policy)
            : row.runtime_policy;
        if (parsed && typeof parsed === 'object') {
          raw = parsed as Record<string, unknown>;
        }
      } catch {
        // Invalid legacy policy is normalized below.
      }
      const rawContext =
        raw.context && typeof raw.context === 'object'
          ? (raw.context as Record<string, unknown>)
          : {};
      if (
        Object.prototype.hasOwnProperty.call(rawContext, 'auto_compact_window')
      ) {
        continue;
      }
      const normalized = normalizeAgentProfileRuntimePolicy(
        raw as RuntimePolicyInput,
      );
      normalized.context.auto_compact_window = value;
      update.run(JSON.stringify(normalized), row.id);
      migrated += 1;
    }
  })();
  return migrated;
}

function parseAgentProfileRuntimePolicy(
  raw: unknown,
): AgentProfileRuntimePolicy {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as RuntimePolicyInput;
      return normalizeAgentProfileRuntimePolicy(parsed);
    } catch {
      return normalizeAgentProfileRuntimePolicy();
    }
  }
  if (raw && typeof raw === 'object') {
    return normalizeAgentProfileRuntimePolicy(raw as RuntimePolicyInput);
  }
  return normalizeAgentProfileRuntimePolicy();
}

export function computeAgentProfileIdentityHash(
  identityPrompt: string,
  includeClaudePreset?: boolean,
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
  name?: string,
): string;
export function computeAgentProfileIdentityHash(
  prompts: AgentProfilePrompts,
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
  name?: string,
): string;
export function computeAgentProfileIdentityHash(
  promptsOrIdentity: string | AgentProfilePrompts,
  includeOrRuntime:
    | boolean
    | RuntimePolicyInput
    | AgentProfileRuntimePolicy
    | null = true,
  runtimeOrName?:
    | RuntimePolicyInput
    | AgentProfileRuntimePolicy
    | null
    | string,
  legacyName = '',
): string {
  const legacyCall = typeof promptsOrIdentity === 'string';
  const prompts = legacyCall
    ? normalizeAgentProfilePrompts({
        identity_prompt: promptsOrIdentity,
        prompt_mode: promptModeFromLegacyPreset(
          typeof includeOrRuntime === 'boolean' ? includeOrRuntime : true,
        ),
      })
    : normalizeAgentProfilePrompts(promptsOrIdentity);
  const runtimePolicy = legacyCall
    ? (runtimeOrName as
        | RuntimePolicyInput
        | AgentProfileRuntimePolicy
        | null
        | undefined)
    : (includeOrRuntime as
        | RuntimePolicyInput
        | AgentProfileRuntimePolicy
        | null
        | undefined);
  const name = legacyCall
    ? legacyName
    : typeof runtimeOrName === 'string'
      ? runtimeOrName
      : '';
  const normalizedPolicy = normalizeAgentProfileRuntimePolicy(runtimePolicy);
  const payload: {
    prompts: AgentProfilePrompts;
    runtimePolicy?: Record<string, unknown>;
    name?: string;
  } = { prompts };
  const identityPolicy = {
    ...(normalizedPolicy.reasoning.effort === 'inherit'
      ? {}
      : { reasoning: normalizedPolicy.reasoning }),
    context: { source: normalizedPolicy.context.source },
    skills: normalizedPolicy.skills,
    mcp: normalizedPolicy.mcp,
  };
  const defaultIdentityPolicy = {
    context: { source: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.context.source },
    skills: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.skills,
    mcp: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.mcp,
  };
  if (name) payload.name = name;
  if (
    JSON.stringify(identityPolicy) !== JSON.stringify(defaultIdentityPolicy)
  ) {
    payload.runtimePolicy = identityPolicy;
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

function mapAgentProfilePromptVersionRow(
  row: Record<string, unknown>,
): AgentProfilePromptVersion {
  return {
    id: String(row.id),
    agent_profile_id: String(row.agent_profile_id),
    version: Number(row.version),
    name: String(row.name),
    identity_prompt: String(row.identity_prompt ?? ''),
    soul_prompt: String(row.soul_prompt ?? ''),
    agents_prompt: String(row.agents_prompt ?? ''),
    tools_prompt: String(row.tools_prompt ?? ''),
    prompt_mode: row.prompt_mode === 'replace' ? 'replace' : 'append',
    identity_hash: String(row.identity_hash),
    change_source:
      row.change_source === 'create' ||
      row.change_source === 'restore' ||
      row.change_source === 'migration'
        ? row.change_source
        : 'update',
    restored_from_version:
      row.restored_from_version == null
        ? null
        : Number(row.restored_from_version),
    created_at: String(row.created_at),
  };
}

function insertAgentProfilePromptVersionSnapshot(input: {
  profileId: string;
  version: number;
  name: string;
  prompts: AgentProfilePrompts;
  identityHash: string;
  changeSource: AgentProfilePromptVersion['change_source'];
  restoredFromVersion?: number | null;
  createdAt?: string;
}): void {
  db.prepare(
    `INSERT OR IGNORE INTO agent_profile_prompt_versions (
      id, agent_profile_id, version, name,
      identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
      identity_hash, change_source, restored_from_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    crypto.randomUUID(),
    input.profileId,
    input.version,
    input.name,
    input.prompts.identity_prompt,
    input.prompts.soul_prompt,
    input.prompts.agents_prompt,
    input.prompts.tools_prompt,
    input.prompts.prompt_mode,
    input.identityHash,
    input.changeSource,
    input.restoredFromVersion ?? null,
    input.createdAt ?? new Date().toISOString(),
  );
}

export function listAgentProfilePromptVersions(
  profileId: string,
): AgentProfilePromptVersion[] {
  const profile = getActiveAgentProfile(profileId);
  if (!profile) return [];
  const rows = db
    .prepare(
      `SELECT * FROM agent_profile_prompt_versions
       WHERE agent_profile_id = ? ORDER BY version DESC`,
    )
    .all(profileId) as Array<Record<string, unknown>>;
  return rows.map(mapAgentProfilePromptVersionRow);
}

export function getAgentProfilePromptVersion(
  profileId: string,
  version: number,
): AgentProfilePromptVersion | undefined {
  const profile = getActiveAgentProfile(profileId);
  if (!profile) return undefined;
  const row = db
    .prepare(
      `SELECT * FROM agent_profile_prompt_versions
       WHERE agent_profile_id = ? AND version = ?`,
    )
    .get(profileId, version) as Record<string, unknown> | undefined;
  return row ? mapAgentProfilePromptVersionRow(row) : undefined;
}

function mapAgentProfileRow(row: Record<string, unknown>): AgentProfile {
  const name = String(row.name);
  const persistedIncludeClaudePreset =
    Number(row.include_claude_preset ?? 1) === 1;
  const prompts = normalizeAgentProfilePrompts({
    identity_prompt: String(row.identity_prompt ?? ''),
    soul_prompt: String(row.soul_prompt ?? ''),
    agents_prompt: String(row.agents_prompt ?? ''),
    tools_prompt: String(row.tools_prompt ?? ''),
    prompt_mode:
      row.prompt_mode === 'replace' || row.prompt_mode === 'append'
        ? row.prompt_mode
        : promptModeFromLegacyPreset(persistedIncludeClaudePreset),
  });
  const includeClaudePreset = includeClaudePresetForMode(prompts.prompt_mode);
  const runtimePolicy = parseAgentProfileRuntimePolicy(row.runtime_policy);
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    name,
    ...prompts,
    include_claude_preset: includeClaudePreset,
    avatar_emoji:
      typeof row.avatar_emoji === 'string' ? row.avatar_emoji : null,
    avatar_color:
      typeof row.avatar_color === 'string' ? row.avatar_color : null,
    avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
    model_config_id:
      typeof row.model_config_id === 'string' && row.model_config_id
        ? row.model_config_id
        : null,
    runtime_policy: runtimePolicy,
    identity_hash: String(
      row.identity_hash ??
        computeAgentProfileIdentityHash(prompts, runtimePolicy, name),
    ),
    version: Number(row.version ?? 1),
    is_default: Number(row.is_default ?? 0) === 1,
    status: row.status === 'archived' ? 'archived' : 'active',
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getAgentProfile(profileId: string): AgentProfile | undefined {
  const row = db
    .prepare('SELECT * FROM agent_profiles WHERE id = ?')
    .get(profileId) as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

/**
 * Active AgentProfile by id. The `owner_user_id` column is still written but
 * no longer read: a single-account install has one owner for every row.
 */
export function getActiveAgentProfile(
  profileId: string,
): AgentProfile | undefined {
  const row = db
    .prepare("SELECT * FROM agent_profiles WHERE id = ? AND status = 'active'")
    .get(profileId) as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

function mapAgentBuilderDraftRow(
  row: Record<string, unknown>,
): AgentBuilderDraft {
  let definition: AgentBuilderDefinition;
  let assumptions: string[];
  try {
    definition = JSON.parse(String(row.definition_json));
  } catch {
    throw new Error(
      `Invalid Agent Builder draft definition: ${String(row.id)}`,
    );
  }
  try {
    const parsed = JSON.parse(String(row.assumptions_json ?? '[]'));
    assumptions = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    assumptions = [];
  }
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    source_group: String(row.source_group),
    source_chat_jid: String(row.source_chat_jid),
    target_agent_profile_id:
      typeof row.target_agent_profile_id === 'string'
        ? row.target_agent_profile_id
        : null,
    base_agent_version:
      row.base_agent_version == null ? null : Number(row.base_agent_version),
    revision: Number(row.revision),
    state:
      row.state === 'published' || row.state === 'discarded'
        ? row.state
        : 'ready',
    definition,
    assumptions,
    prepared_turn_id:
      typeof row.prepared_turn_id === 'string' ? row.prepared_turn_id : null,
    confirmation_phrase:
      typeof row.confirmation_phrase === 'string'
        ? row.confirmation_phrase
        : '',
    published_agent_profile_id:
      typeof row.published_agent_profile_id === 'string'
        ? row.published_agent_profile_id
        : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getAgentBuilderDraft(
  draftId: string,
): AgentBuilderDraft | undefined {
  const row = db
    .prepare('SELECT * FROM agent_builder_drafts WHERE id = ?')
    .get(draftId) as Record<string, unknown> | undefined;
  return row ? mapAgentBuilderDraftRow(row) : undefined;
}

export function listReadyAgentBuilderDrafts(): AgentBuilderDraft[] {
  const rows = db
    .prepare(
      `SELECT * FROM agent_builder_drafts
       WHERE state = 'ready'
       ORDER BY updated_at DESC LIMIT 20`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapAgentBuilderDraftRow);
}

export function saveAgentBuilderDraft(input: {
  id?: string;
  ownerUserId: string;
  sourceGroup: string;
  sourceChatJid: string;
  targetAgentProfileId: string | null;
  baseAgentVersion: number | null;
  expectedRevision?: number;
  definition: AgentBuilderDefinition;
  assumptions?: string[];
  preparedTurnId?: string | null;
  confirmationPhrase: string;
}): AgentBuilderDraft | undefined {
  const now = new Date().toISOString();
  if (input.id) {
    const current = getAgentBuilderDraft(input.id);
    if (
      !current ||
      current.state !== 'ready' ||
      input.expectedRevision === undefined ||
      current.revision !== input.expectedRevision
    ) {
      return undefined;
    }
    const nextRevision = current.revision + 1;
    const result = db
      .prepare(
        `UPDATE agent_builder_drafts
         SET source_group = ?, source_chat_jid = ?, target_agent_profile_id = ?,
             base_agent_version = ?, revision = ?, definition_json = ?,
             assumptions_json = ?, prepared_turn_id = ?,
             confirmation_phrase = ?, updated_at = ?
         WHERE id = ? AND revision = ? AND state = 'ready'`,
      )
      .run(
        input.sourceGroup,
        input.sourceChatJid,
        input.targetAgentProfileId,
        input.baseAgentVersion,
        nextRevision,
        JSON.stringify(input.definition),
        JSON.stringify(input.assumptions ?? []),
        input.preparedTurnId ?? null,
        input.confirmationPhrase,
        now,
        input.id,
        current.revision,
      );
    if (result.changes === 0) return undefined;
    return getAgentBuilderDraft(input.id);
  }

  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO agent_builder_drafts (
      id, owner_user_id, source_group, source_chat_jid,
      target_agent_profile_id, base_agent_version, revision, state,
      definition_json, assumptions_json, prepared_turn_id,
      confirmation_phrase, published_agent_profile_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, 'ready', ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    id,
    input.ownerUserId,
    input.sourceGroup,
    input.sourceChatJid,
    input.targetAgentProfileId,
    input.baseAgentVersion,
    JSON.stringify(input.definition),
    JSON.stringify(input.assumptions ?? []),
    input.preparedTurnId ?? null,
    input.confirmationPhrase,
    now,
    now,
  );
  return getAgentBuilderDraft(id);
}

export function discardAgentBuilderDraft(
  draftId: string,
  expectedRevision: number,
): AgentBuilderDraft | undefined {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE agent_builder_drafts
       SET state = 'discarded', updated_at = ?
       WHERE id = ? AND revision = ? AND state = 'ready'`,
    )
    .run(now, draftId, expectedRevision);
  return result.changes > 0 ? getAgentBuilderDraft(draftId) : undefined;
}

export function commitAgentBuilderDraft(
  draftId: string,
  expectedRevision: number,
  commit: (draft: AgentBuilderDraft) => AgentProfile,
): { draft: AgentBuilderDraft; profile: AgentProfile } | undefined {
  return db.transaction(() => {
    const draft = getAgentBuilderDraft(draftId);
    if (
      !draft ||
      draft.state !== 'ready' ||
      draft.revision !== expectedRevision
    ) {
      return undefined;
    }
    const profile = commit(draft);
    const now = new Date().toISOString();
    const result = db
      .prepare(
        `UPDATE agent_builder_drafts
         SET state = 'published', published_agent_profile_id = ?, updated_at = ?
         WHERE id = ? AND revision = ? AND state = 'ready'`,
      )
      .run(profile.id, now, draftId, expectedRevision);
    if (result.changes === 0) throw new Error('Agent Builder draft changed');
    return {
      draft: getAgentBuilderDraft(draftId)!,
      profile,
    };
  })();
}

const DEFAULT_AGENT_PROFILE_NAME = 'CKQClaw';
const LEGACY_DEFAULT_AGENT_PROFILE_NAMES = ['Default Agent'];

function readDefaultAgentProfile(): AgentProfile | undefined {
  const row = db
    .prepare(
      "SELECT * FROM agent_profiles WHERE is_default = 1 AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

/**
 * The built-in CKQClaw profile. Its `owner_user_id` column is filled with the
 * unique account on first creation and never used to look the row up again.
 */
export function getOrCreateDefaultAgentProfile(): AgentProfile {
  const profile = readDefaultAgentProfile();
  if (profile) {
    const migrateName = LEGACY_DEFAULT_AGENT_PROFILE_NAMES.includes(
      profile.name,
    );
    if (!migrateName) return profile;

    const now = new Date().toISOString();
    const name = migrateName ? DEFAULT_AGENT_PROFILE_NAME : profile.name;
    const runtimePolicy = profile.runtime_policy;
    const identityHash = computeAgentProfileIdentityHash(
      profile,
      runtimePolicy,
      name,
    );
    const nextVersion = profile.version + 1;
    db.transaction(() => {
      db.prepare(
        `UPDATE agent_profiles
         SET name = ?, runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        name,
        serializeAgentProfileRuntimePolicy(runtimePolicy),
        identityHash,
        nextVersion,
        now,
        profile.id,
      );
    })();
    return getAgentProfile(profile.id)!;
  }

  const accountId = getActiveAccount()?.id;
  if (!accountId) {
    throw new Error(
      'Cannot create the built-in Agent without an active account',
    );
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const name = DEFAULT_AGENT_PROFILE_NAME;
  const prompts = normalizeAgentProfilePrompts();
  const runtimePolicy = normalizeAgentProfileRuntimePolicy();
  const identityHash = computeAgentProfileIdentityHash(
    prompts,
    runtimePolicy,
    name,
  );
  const runtimePolicyJson = serializeAgentProfileRuntimePolicy(runtimePolicy);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_profiles (
        id, owner_user_id, name,
        identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
        include_claude_preset, runtime_policy, identity_hash, version,
        is_default, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'active', ?, ?)`,
    ).run(
      id,
      accountId,
      name,
      prompts.identity_prompt,
      prompts.soul_prompt,
      prompts.agents_prompt,
      prompts.tools_prompt,
      prompts.prompt_mode,
      includeClaudePresetForMode(prompts.prompt_mode) ? 1 : 0,
      runtimePolicyJson,
      identityHash,
      now,
      now,
    );
    insertAgentProfilePromptVersionSnapshot({
      profileId: id,
      version: 1,
      name,
      prompts,
      identityHash,
      changeSource: 'create',
      createdAt: now,
    });
  })();
  return getAgentProfile(id)!;
}

export function listAgentProfiles(): AgentProfile[] {
  getOrCreateDefaultAgentProfile();
  const rows = db
    .prepare(
      `SELECT * FROM agent_profiles
       WHERE status = 'active'
       ORDER BY is_default DESC, updated_at DESC, created_at ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapAgentProfileRow);
}

export function createAgentProfile(input: {
  profileId?: string;
  ownerUserId: string;
  name: string;
  identityPrompt?: string;
  soulPrompt?: string;
  agentsPrompt?: string;
  toolsPrompt?: string;
  promptMode?: AgentProfilePromptMode;
  includeClaudePreset?: boolean;
  avatarEmoji?: string | null;
  avatarColor?: string | null;
  modelConfigId?: string | null;
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null;
}): AgentProfile {
  const now = new Date().toISOString();
  const id = input.profileId ?? crypto.randomUUID();
  const prompts = normalizeAgentProfilePrompts({
    identity_prompt: input.identityPrompt ?? '',
    soul_prompt: input.soulPrompt ?? '',
    agents_prompt: input.agentsPrompt ?? '',
    tools_prompt: input.toolsPrompt ?? '',
    prompt_mode:
      input.promptMode ??
      promptModeFromLegacyPreset(input.includeClaudePreset ?? true),
  });
  const runtimePolicy = normalizeAgentProfileRuntimePolicy(input.runtimePolicy);
  const runtimePolicyJson = serializeAgentProfileRuntimePolicy(runtimePolicy);
  const identityHash = computeAgentProfileIdentityHash(
    prompts,
    runtimePolicy,
    input.name,
  );
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_profiles (
        id, owner_user_id, name,
        identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
        include_claude_preset, avatar_emoji, avatar_color, model_config_id, runtime_policy, identity_hash, version,
        is_default, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'active', ?, ?)`,
    ).run(
      id,
      input.ownerUserId,
      input.name,
      prompts.identity_prompt,
      prompts.soul_prompt,
      prompts.agents_prompt,
      prompts.tools_prompt,
      prompts.prompt_mode,
      includeClaudePresetForMode(prompts.prompt_mode) ? 1 : 0,
      input.avatarEmoji ?? null,
      input.avatarColor ?? null,
      input.modelConfigId ?? null,
      runtimePolicyJson,
      identityHash,
      now,
      now,
    );
    insertAgentProfilePromptVersionSnapshot({
      profileId: id,
      version: 1,
      name: input.name,
      prompts,
      identityHash,
      changeSource: 'create',
      createdAt: now,
    });
  })();
  return getAgentProfile(id)!;
}

export function updateAgentProfile(
  profileId: string,
  updates: {
    name?: string;
    identityPrompt?: string;
    soulPrompt?: string;
    agentsPrompt?: string;
    toolsPrompt?: string;
    promptMode?: AgentProfilePromptMode;
    includeClaudePreset?: boolean;
    avatarEmoji?: string | null;
    avatarColor?: string | null;
    avatarUrl?: string | null;
    modelConfigId?: string | null;
    runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null;
    changeSource?: AgentProfilePromptVersion['change_source'];
    restoredFromVersion?: number | null;
  },
): AgentProfile | undefined {
  const existing = getActiveAgentProfile(profileId);
  if (!existing) return undefined;
  const nextName = updates.name ?? existing.name;
  const nextPromptMode =
    updates.promptMode ??
    (updates.includeClaudePreset === undefined
      ? existing.prompt_mode
      : promptModeFromLegacyPreset(updates.includeClaudePreset));
  const nextPrompts = normalizeAgentProfilePrompts({
    identity_prompt: updates.identityPrompt ?? existing.identity_prompt,
    soul_prompt: updates.soulPrompt ?? existing.soul_prompt,
    agents_prompt: updates.agentsPrompt ?? existing.agents_prompt,
    tools_prompt: updates.toolsPrompt ?? existing.tools_prompt,
    prompt_mode: nextPromptMode,
  });
  const nextRuntimePolicy =
    updates.runtimePolicy !== undefined
      ? mergeAgentProfileRuntimePolicy(
          existing.runtime_policy,
          updates.runtimePolicy,
        )
      : existing.runtime_policy;
  const nextAvatarEmoji =
    updates.avatarEmoji === undefined
      ? existing.avatar_emoji
      : updates.avatarEmoji;
  const nextAvatarColor =
    updates.avatarColor === undefined
      ? existing.avatar_color
      : updates.avatarColor;
  const nextAvatarUrl =
    updates.avatarUrl === undefined ? existing.avatar_url : updates.avatarUrl;
  const nextModelConfigId =
    updates.modelConfigId === undefined
      ? existing.model_config_id
      : updates.modelConfigId;
  const modelConfigChanged = nextModelConfigId !== existing.model_config_id;
  const nextHash = computeAgentProfileIdentityHash(
    nextPrompts,
    nextRuntimePolicy,
    nextName,
  );
  const identityChanged = nextHash !== existing.identity_hash;
  const promptChanged =
    nextPrompts.identity_prompt !== existing.identity_prompt ||
    nextPrompts.soul_prompt !== existing.soul_prompt ||
    nextPrompts.agents_prompt !== existing.agents_prompt ||
    nextPrompts.tools_prompt !== existing.tools_prompt ||
    nextPrompts.prompt_mode !== existing.prompt_mode;
  const nextVersion =
    identityChanged || modelConfigChanged
      ? existing.version + 1
      : existing.version;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `UPDATE agent_profiles
       SET name = ?, identity_prompt = ?, soul_prompt = ?, agents_prompt = ?, tools_prompt = ?,
           prompt_mode = ?, include_claude_preset = ?, avatar_emoji = ?, avatar_color = ?, avatar_url = ?, model_config_id = ?,
           runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
    ).run(
      nextName,
      nextPrompts.identity_prompt,
      nextPrompts.soul_prompt,
      nextPrompts.agents_prompt,
      nextPrompts.tools_prompt,
      nextPrompts.prompt_mode,
      includeClaudePresetForMode(nextPrompts.prompt_mode) ? 1 : 0,
      nextAvatarEmoji,
      nextAvatarColor,
      nextAvatarUrl,
      nextModelConfigId,
      serializeAgentProfileRuntimePolicy(nextRuntimePolicy),
      nextHash,
      nextVersion,
      now,
      profileId,
    );
    // Runtime identity versions intentionally also advance for name and
    // capability-policy changes so existing SDK sessions are invalidated.
    // Prompt history, however, is a history of the four prompt sections and
    // prompt mode only; recording unrelated identity versions here would show
    // duplicate prompt revisions in the editor.
    if (promptChanged) {
      insertAgentProfilePromptVersionSnapshot({
        profileId,
        version: nextVersion,
        name: nextName,
        prompts: nextPrompts,
        identityHash: nextHash,
        changeSource: updates.changeSource ?? 'update',
        restoredFromVersion: updates.restoredFromVersion,
        createdAt: now,
      });
    }
  })();
  return getAgentProfile(profileId);
}

export function countAgentProfilesByModelConfigId(
  modelConfigId: string,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
       FROM agent_profiles
       WHERE model_config_id = ? AND status = 'active'`,
    )
    .get(modelConfigId) as { count: number };
  return Number(row.count ?? 0);
}

export function archiveAgentProfile(
  profileId: string,
): 'ok' | 'not_found' | 'is_default' | 'has_workspaces' | 'has_mounts' {
  const existing = getActiveAgentProfile(profileId);
  if (!existing) return 'not_found';
  if (existing.is_default) return 'is_default';
  const count = countWorkspaceAgentProfileMappings(profileId);
  if (count > 0) return 'has_workspaces';
  if (countAgentChannelMountsForProfile(profileId) > 0) return 'has_mounts';
  db.prepare(
    "UPDATE agent_profiles SET status = 'archived', updated_at = ? WHERE id = ?",
  ).run(new Date().toISOString(), profileId);
  return 'ok';
}

/**
 * A Home workspace is always bound to the built-in CKQClaw profile. Which row
 * is Home is decided by `is_home` alone; `created_by` is not consulted.
 */
function isHomeWorkspaceFolder(groupFolder: string): boolean {
  const home = db
    .prepare(
      `SELECT 1
       FROM registered_groups
       WHERE folder = ? AND jid LIKE 'web:%' AND is_home = 1
       LIMIT 1`,
    )
    .get(groupFolder);
  return home !== undefined;
}

export function assignWorkspaceAgentProfile(
  groupFolder: string,
  profileId: string,
  interactionMode?: InteractionMode,
): void {
  const now = new Date().toISOString();
  db.transaction(() => {
    if (isHomeWorkspaceFolder(groupFolder)) {
      const defaultProfile = getOrCreateDefaultAgentProfile();
      if (profileId !== defaultProfile.id) {
        throw new Error(
          'Home Workspace must remain bound to the built-in CKQClaw Agent',
        );
      }
    }
    db.prepare(
      `INSERT INTO workspace_agent_profiles (
        group_folder, agent_profile_id, interaction_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_folder) DO UPDATE SET
        agent_profile_id = excluded.agent_profile_id,
        interaction_mode = CASE
          WHEN ? IS NULL THEN workspace_agent_profiles.interaction_mode
          ELSE excluded.interaction_mode
        END,
        updated_at = excluded.updated_at`,
    ).run(
      groupFolder,
      profileId,
      interactionMode ?? 'assistant',
      now,
      now,
      interactionMode ?? null,
    );
    syncAgentChannelMountsForWorkspaceFolder(groupFolder);
  })();
}

function parseInteractionMode(
  value: unknown,
  groupFolder: string,
): InteractionMode {
  if (value === 'proactive' || value === 'persona') return 'proactive';
  if (value !== 'assistant' && value != null && value !== '') {
    logger.warn(
      { groupFolder, interactionMode: value },
      'Invalid workspace interaction mode; falling back to assistant',
    );
  }
  return 'assistant';
}

export function getWorkspaceAgentProfileBinding(
  groupFolder: string,
): WorkspaceAgentProfileBinding | undefined {
  const row = db
    .prepare(
      `SELECT group_folder, agent_profile_id, interaction_mode, created_at, updated_at
       FROM workspace_agent_profiles
       WHERE group_folder = ?`,
    )
    .get(groupFolder) as
    | {
        group_folder: string;
        agent_profile_id: string;
        interaction_mode: unknown;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    group_folder: row.group_folder,
    agent_profile_id: row.agent_profile_id,
    interaction_mode: parseInteractionMode(
      row.interaction_mode,
      row.group_folder,
    ),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getWorkspaceAgentProfileId(
  groupFolder: string,
): string | undefined {
  return getWorkspaceAgentProfileBinding(groupFolder)?.agent_profile_id;
}

export function getWorkspaceInteractionMode(
  groupFolder: string,
): InteractionMode {
  return (
    getWorkspaceAgentProfileBinding(groupFolder)?.interaction_mode ??
    'assistant'
  );
}

export function setWorkspaceInteractionMode(
  groupFolder: string,
  interactionMode: InteractionMode,
): boolean {
  const result = db
    .prepare(
      `UPDATE workspace_agent_profiles
       SET interaction_mode = ?, updated_at = ?
       WHERE group_folder = ?`,
    )
    .run(interactionMode, new Date().toISOString(), groupFolder);
  return result.changes > 0;
}

export function deleteWorkspaceAgentProfile(groupFolder: string): void {
  db.transaction(() => {
    db.prepare(
      'DELETE FROM workspace_agent_profiles WHERE group_folder = ?',
    ).run(groupFolder);
    syncAgentChannelMountsForWorkspaceFolder(groupFolder);
  })();
}

export function countWorkspaceAgentProfileMappings(profileId: string): number {
  const row = db
    .prepare(
      'SELECT COUNT(*) as count FROM workspace_agent_profiles WHERE agent_profile_id = ?',
    )
    .get(profileId) as { count: number };
  return row.count;
}

/**
 * Read-only projection of getAgentProfileForWorkspace for list/GET endpoints.
 * The full resolver self-heals (materializes a default profile, repairs the
 * workspace binding) inside write transactions — correct for runtime paths,
 * but a GET such as /api/groups must never open a write transaction as a side
 * effect of listing. Startup backfill and runtime resolution keep ownership
 * of the repairs; this variant only reports current state.
 */
export function peekAgentProfileForWorkspace(
  groupFolder: string,
): AgentProfile | undefined {
  if (isHomeWorkspaceFolder(groupFolder)) return readDefaultAgentProfile();
  const mappedId = getWorkspaceAgentProfileId(groupFolder);
  if (mappedId) {
    const mapped = getAgentProfile(mappedId);
    if (mapped?.status === 'active') return mapped;
  }
  return readDefaultAgentProfile();
}

export function getAgentProfileForWorkspace(
  groupFolder: string,
): AgentProfile | undefined {
  if (isHomeWorkspaceFolder(groupFolder)) {
    const defaultProfile = getOrCreateDefaultAgentProfile();
    if (getWorkspaceAgentProfileId(groupFolder) !== defaultProfile.id) {
      assignWorkspaceAgentProfile(groupFolder, defaultProfile.id);
    }
    return defaultProfile;
  }
  const mappedId = getWorkspaceAgentProfileId(groupFolder);
  if (mappedId) {
    const mapped = getAgentProfile(mappedId);
    if (mapped?.status === 'active') return mapped;
  }
  const fallback = getOrCreateDefaultAgentProfile();
  // Runtime fallback may materialize a previously-unmapped default ownership,
  // but Agent PATCH snapshots use the same default fallback before this write.
  // Therefore the workspace is already included in the default profile lock's
  // quiesce set; it cannot appear as a new membership outside that snapshot.
  assignWorkspaceAgentProfile(groupFolder, fallback.id);
  return fallback;
}

function backfillAgentProfileDefaultsAndWorkspaceMappings(): void {
  // initDatabase invokes this before the web server publishes routes or starts
  // runners, so no process-local profile membership lock is necessary here.
  const tx = db.transaction(() => {
    // Before the first account exists there is nobody to own the built-in
    // profile; the first authenticated call creates it instead.
    if (!getActiveAccount()) return;
    const profile = getOrCreateDefaultAgentProfile();

    const webWorkspaces = db
      .prepare(
        `SELECT folder, MAX(is_home) AS is_home
         FROM registered_groups
         WHERE jid LIKE 'web:%'
         GROUP BY folder`,
      )
      .all() as Array<{
      folder: string;
      is_home: number;
    }>;
    for (const ws of webWorkspaces) {
      if (ws.is_home) {
        assignWorkspaceAgentProfile(ws.folder, profile.id);
        continue;
      }
      if (getWorkspaceAgentProfileId(ws.folder)) continue;
      assignWorkspaceAgentProfile(ws.folder, profile.id);
    }
  });
  tx();
}

/**
 * Delete all session rows bound to the given provider_id.
 *
 * Used when a provider's protocol-level fields (anthropicBaseUrl /
 * anthropicModel) change: any session whose history contains thinking blocks /
 * model-specific framing produced by this provider must restart fresh,
 * otherwise resuming under the new config can fail with "Invalid signature in
 * thinking block" or "model mismatch" errors. Sessions bound to *other*
 * providers are left intact so unrelated sticky bindings survive a partial
 * config update — see issue #476.
 *
 * Returns the affected `group_folder` values so callers can also evict the
 * in-memory sessions cache and the row count for telemetry.
 */
function deleteSessionsByProviderIdInCurrentTransaction(
  providerId: string,
  options?: { includeUnboundFolders?: string[] },
): {
  deletedCount: number;
  affectedFolders: string[];
} {
  const includeUnboundFolders = Array.from(
    new Set(
      (options?.includeUnboundFolders ?? []).filter(
        (folder): folder is string => typeof folder === 'string' && !!folder,
      ),
    ),
  );
  const placeholders = includeUnboundFolders.map(() => '?').join(', ');
  const unboundClause = includeUnboundFolders.length
    ? ` OR (provider_id IS NULL AND group_folder IN (${placeholders}))`
    : '';
  const params = [providerId, ...includeUnboundFolders];
  const rows = db
    .prepare(
      `SELECT DISTINCT group_folder FROM sessions WHERE provider_id = ?${unboundClause}`,
    )
    .all(...params) as Array<{ group_folder: string }>;
  db.prepare(
    `DELETE FROM workspace_runtime_sessions WHERE provider_id = ?${unboundClause}`,
  ).run(...params);
  const result = db
    .prepare(`DELETE FROM sessions WHERE provider_id = ?${unboundClause}`)
    .run(...params);
  return {
    deletedCount: result.changes,
    affectedFolders: rows.map((r) => r.group_folder),
  };
}

/**
 * Delete attributable provider sessions and execute a synchronous config
 * commit in one SQLite transaction. If config validation/persistence throws,
 * session deletion rolls back, so an invalid provider PATCH cannot destroy a
 * still-valid resume token.
 */
export function deleteSessionsByProviderIdAroundCommit<T>(
  providerId: string,
  options: { includeUnboundFolders?: string[] } | undefined,
  commit: () => T,
): {
  value: T;
  deletedCount: number;
  affectedFolders: string[];
} {
  return db.transaction(() => {
    const cleanup = deleteSessionsByProviderIdInCurrentTransaction(
      providerId,
      options,
    );
    const value = commit();
    return { value, ...cleanup };
  })();
}

export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare(
      "SELECT group_folder, session_id FROM sessions WHERE agent_id = ''",
    )
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// --- Registered group accessors ---

function parseExecutionMode(
  raw: string | null,
  context: string,
): ExecutionMode {
  if (raw === 'container' || raw === 'host') return raw;
  if (raw !== null && raw !== '') {
    console.warn(
      `Invalid execution_mode "${raw}" for ${context}, falling back to "container"`,
    );
  }
  return 'container';
}

/** Raw row shape from registered_groups table — single source of truth for column mapping. */
type RegisteredGroupRow = {
  jid: string;
  name: string;
  folder: string;
  added_at: string;
  avatar_url: string | null;
  container_config: string | null;
  execution_mode: string | null;
  custom_cwd: string | null;
  init_source_path: string | null;
  init_git_url: string | null;
  created_by: string | null;
  channel_account_id: string | null;
  is_home: number;
  target_agent_id: string | null;
  target_main_jid: string | null;
  reply_policy: string | null;
  require_mention: number;
  activation_mode: string | null;
  audience_mode: string | null;
  owner_im_id: string | null;
  owner_claim_source: string | null;
  conversation_source: string | null;
  conversation_nav_mode: string | null;
  binding_mode: string | null;
  native_context_type: string | null;
  feishu_chat_mode: string | null;
  feishu_group_message_type: string | null;
  sender_allowlist: string | null;
};

function parsePersistedContainerConfig(
  jid: string,
  raw: string | null,
): Pick<RegisteredGroup, 'containerConfig' | 'containerConfigError'> {
  if (!raw) return {};

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (err) {
    const containerConfigError = 'container_config contains malformed JSON';
    logger.warn(
      { jid, err, raw: raw.slice(0, 200) },
      'parseGroupRow: malformed container_config retained as a runtime safety block',
    );
    return { containerConfigError };
  }

  const parsed = parseContainerConfig(decoded);
  if (parsed.error) {
    logger.warn(
      { jid, error: parsed.error },
      'parseGroupRow: invalid container_config retained as a runtime safety block',
    );
    return { containerConfigError: parsed.error };
  }
  return parsed.config ? { containerConfig: parsed.config } : {};
}

/** Convert a raw DB row into a RegisteredGroup domain object. */
function parseGroupRow(
  row: RegisteredGroupRow,
): RegisteredGroup & { jid: string } {
  // Invalid container config must not be silently dropped: doing so could turn
  // a corrupt persisted authorization boundary into an apparently safe group.
  const parsedContainerConfig = parsePersistedContainerConfig(
    row.jid,
    row.container_config,
  );
  let senderAllowlist: string[] | undefined;
  if (row.sender_allowlist != null) {
    try {
      const parsed = JSON.parse(row.sender_allowlist) as unknown;
      if (Array.isArray(parsed) && parsed.every((v) => typeof v === 'string')) {
        senderAllowlist = parsed as string[];
      } else {
        // Fail-closed：semantics 层把 [] 视为「禁止所有发送者」。坏数据回退
        // 到 [] 比 undefined（=允许全部）更安全 —— 与 R0 的 owner-only 默认
        // 一致，不会把限制群默默改成开放群。
        senderAllowlist = [];
        logger.warn(
          { jid: row.jid },
          'parseGroupRow: sender_allowlist not a string[], falling back to [] (fail-closed)',
        );
      }
    } catch (err) {
      // 解析失败同样 fail-closed：[] = 禁止所有，等待运维修复。
      senderAllowlist = [];
      logger.warn(
        { jid: row.jid, err, raw: row.sender_allowlist.slice(0, 200) },
        'parseGroupRow: sender_allowlist JSON malformed, falling back to [] (fail-closed)',
      );
    }
  }
  return {
    jid: row.jid,
    name: row.name,
    folder: row.folder,
    added_at: row.added_at,
    avatar_url: row.avatar_url ?? undefined,
    ...parsedContainerConfig,
    executionMode: parseExecutionMode(row.execution_mode, `group ${row.jid}`),
    customCwd: row.custom_cwd ?? undefined,
    initSourcePath: row.init_source_path ?? undefined,
    initGitUrl: row.init_git_url ?? undefined,
    created_by: row.created_by ?? undefined,
    channel_account_id: row.channel_account_id ?? undefined,
    is_home: row.is_home === 1,
    target_agent_id: row.target_agent_id ?? undefined,
    target_main_jid: row.target_main_jid ?? undefined,
    reply_policy: row.reply_policy === 'mirror' ? 'mirror' : 'source_only',
    require_mention: row.require_mention === 1,
    activation_mode: parseActivationMode(row.activation_mode),
    audience_mode: parseAudienceMode(row.audience_mode),
    owner_im_id: row.owner_im_id ?? undefined,
    owner_claim_source:
      row.owner_claim_source === 'explicit' ||
      row.owner_claim_source === 'configured' ||
      row.owner_claim_source === 'trusted_direct' ||
      row.owner_claim_source === 'auto_feishu' ||
      row.owner_claim_source === 'transfer_reset'
        ? row.owner_claim_source
        : undefined,
    conversation_source:
      row.conversation_source === 'native_thread' ||
      row.conversation_source === 'feishu_thread'
        ? row.conversation_source
        : 'manual',
    conversation_nav_mode:
      row.conversation_nav_mode === 'vertical_threads'
        ? 'vertical_threads'
        : 'horizontal',
    binding_mode:
      row.binding_mode === 'thread_map' ? 'thread_map' : 'single_context',
    native_context_type:
      row.native_context_type === 'thread' ? 'thread' : 'none',
    feishu_chat_mode: row.feishu_chat_mode ?? undefined,
    feishu_group_message_type: row.feishu_group_message_type ?? undefined,
    sender_allowlist: senderAllowlist,
  };
}

export const VALID_ACTIVATION_MODES = new Set([
  'auto',
  'always',
  'when_mentioned',
  'owner_mentioned',
  'disabled',
]);

function parseActivationMode(
  raw: string | null,
): 'auto' | 'always' | 'when_mentioned' | 'owner_mentioned' | 'disabled' {
  if (raw && VALID_ACTIVATION_MODES.has(raw))
    return raw as
      | 'auto'
      | 'always'
      | 'when_mentioned'
      | 'owner_mentioned'
      | 'disabled';
  return 'auto';
}

export interface WorkspaceRecord {
  jid: string;
  folder: string;
  owner_user_id: string | null;
  name: string;
  status: 'active' | 'archived';
  is_home: boolean;
  created_at: string;
  updated_at: string;
}

/** SDK/provider resume state. This is not a user-visible product Session. */
interface WorkspaceRuntimeSessionRecord {
  group_folder: string;
  runtime_agent_id: string;
  workspace_jid: string;
  sdk_session_id: string;
  provider_id: string | null;
  agent_profile_id: string | null;
  agent_profile_version: number | null;
  identity_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentChannelMountRecord extends ChannelMount {
  agent_profile_id: string | null;
  owner_user_id: string | null;
  workspace_folder: string | null;
}

function parseWorkspaceRecord(row: Record<string, unknown>): WorkspaceRecord {
  return {
    jid: String(row.jid),
    folder: String(row.folder),
    owner_user_id:
      typeof row.owner_user_id === 'string' ? row.owner_user_id : null,
    name: String(row.name),
    status: row.status === 'archived' ? 'archived' : 'active',
    is_home: Number(row.is_home ?? 0) === 1,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function parseWorkspaceRuntimeSessionRecord(
  row: Record<string, unknown>,
): WorkspaceRuntimeSessionRecord {
  return {
    group_folder: String(row.group_folder),
    runtime_agent_id: String(row.runtime_agent_id ?? ''),
    workspace_jid: String(row.workspace_jid),
    sdk_session_id: String(row.sdk_session_id ?? ''),
    provider_id: typeof row.provider_id === 'string' ? row.provider_id : null,
    agent_profile_id:
      typeof row.agent_profile_id === 'string' ? row.agent_profile_id : null,
    agent_profile_version:
      typeof row.agent_profile_version === 'number'
        ? row.agent_profile_version
        : row.agent_profile_version == null
          ? null
          : Number(row.agent_profile_version),
    identity_hash:
      typeof row.identity_hash === 'string' ? row.identity_hash : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function parseAgentChannelMountRecord(
  row: ChannelMountRow & Record<string, unknown>,
): AgentChannelMountRecord {
  return {
    ...parseChannelMountRow(row),
    agent_profile_id:
      typeof row.agent_profile_id === 'string' ? row.agent_profile_id : null,
    owner_user_id:
      typeof row.owner_user_id === 'string' ? row.owner_user_id : null,
    workspace_folder:
      typeof row.workspace_folder === 'string' ? row.workspace_folder : null,
  };
}

function getWorkspaceJidForFolder(groupFolder: string): string | null {
  const row = db
    .prepare(
      "SELECT jid FROM registered_groups WHERE folder = ? AND jid LIKE 'web:%' ORDER BY is_home DESC, added_at ASC LIMIT 1",
    )
    .get(groupFolder) as { jid: string } | undefined;
  return row?.jid ?? null;
}

function syncWorkspaceFromRegisteredGroup(
  jid: string,
  group: RegisteredGroup,
): void {
  if (!jid.startsWith('web:')) return;
  const now = new Date().toISOString();
  const existing = getWorkspaceRecord(jid);
  db.prepare(
    `INSERT INTO workspaces (
      jid, folder, owner_user_id, name, status, is_home, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET
      folder = excluded.folder,
      owner_user_id = excluded.owner_user_id,
      name = excluded.name,
      status = 'active',
      is_home = excluded.is_home,
      updated_at = excluded.updated_at`,
  ).run(
    jid,
    group.folder,
    group.created_by ?? null,
    group.name,
    group.is_home ? 1 : 0,
    existing?.created_at ?? group.added_at ?? now,
    now,
  );
}

function deleteWorkspaceMirror(jid: string, folder?: string): void {
  deleteWorkspaceMemoryData(jid);
  db.prepare('DELETE FROM workspaces WHERE jid = ?').run(jid);
  db.prepare(
    'DELETE FROM workspace_runtime_sessions WHERE workspace_jid = ?',
  ).run(jid);
  db.prepare('DELETE FROM agent_channel_mounts WHERE workspace_jid = ?').run(
    jid,
  );
  db.prepare('DELETE FROM channel_mounts WHERE workspace_jid = ?').run(jid);
  if (folder) {
    const replacementJid = getWorkspaceJidForFolder(folder);
    if (replacementJid) {
      const rows = db
        .prepare('SELECT agent_id FROM sessions WHERE group_folder = ?')
        .all(folder) as Array<{ agent_id: string | null }>;
      for (const row of rows) {
        syncWorkspaceRuntimeSessionProjection(folder, row.agent_id ?? '');
      }
    } else {
      db.prepare(
        'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
      ).run(folder);
    }
  }
}

function syncWorkspaceRuntimeSessionProjection(
  groupFolder: string,
  agentId?: string | null,
): void {
  const effectiveAgentId = agentId || '';
  const row = db
    .prepare(
      `SELECT session_id, provider_id, agent_profile_id, agent_profile_version, identity_hash
       FROM sessions
       WHERE group_folder = ? AND agent_id = ?`,
    )
    .get(groupFolder, effectiveAgentId) as
    | {
        session_id: string;
        provider_id: string | null;
        agent_profile_id: string | null;
        agent_profile_version: number | null;
        identity_hash: string | null;
      }
    | undefined;
  if (!row) {
    db.prepare(
      'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
    ).run(groupFolder, effectiveAgentId);
    return;
  }
  const workspaceJid = getWorkspaceJidForFolder(groupFolder);
  if (!workspaceJid) {
    db.prepare(
      'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
    ).run(groupFolder, effectiveAgentId);
    return;
  }
  const now = new Date().toISOString();
  const existing = getWorkspaceRuntimeSession(groupFolder, effectiveAgentId);
  db.prepare(
    `INSERT INTO workspace_runtime_sessions (
      group_folder, runtime_agent_id, workspace_jid, sdk_session_id,
      provider_id, agent_profile_id, agent_profile_version, identity_hash,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(group_folder, runtime_agent_id) DO UPDATE SET
      workspace_jid = excluded.workspace_jid,
      sdk_session_id = excluded.sdk_session_id,
      provider_id = excluded.provider_id,
      agent_profile_id = excluded.agent_profile_id,
      agent_profile_version = excluded.agent_profile_version,
      identity_hash = excluded.identity_hash,
      updated_at = excluded.updated_at`,
  ).run(
    groupFolder,
    effectiveAgentId,
    workspaceJid,
    row.session_id,
    row.provider_id ?? null,
    row.agent_profile_id ?? null,
    row.agent_profile_version ?? null,
    row.identity_hash ?? null,
    existing?.created_at ?? now,
    now,
  );
}

function syncWorkspaceRuntimeSessionsForFolder(groupFolder: string): void {
  const rows = db
    .prepare('SELECT agent_id FROM sessions WHERE group_folder = ?')
    .all(groupFolder) as Array<{ agent_id: string | null }>;
  for (const row of rows) {
    syncWorkspaceRuntimeSessionProjection(groupFolder, row.agent_id ?? '');
  }
}

function syncAgentChannelMountFromMount(mount: ChannelMount): void {
  const workspace = getRegisteredGroup(mount.workspace_jid);
  const agentProfileId = workspace
    ? (getWorkspaceAgentProfileId(workspace.folder) ?? null)
    : null;
  db.prepare(
    `INSERT INTO agent_channel_mounts (
      channel_jid, channel_account_id, agent_profile_id, owner_user_id, channel_type,
      workspace_jid, workspace_folder, session_id, routing_mode, reply_policy,
      activation_mode, audience_mode, owner_im_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(channel_jid) DO UPDATE SET
      channel_account_id = excluded.channel_account_id,
      agent_profile_id = excluded.agent_profile_id,
      owner_user_id = excluded.owner_user_id,
      channel_type = excluded.channel_type,
      workspace_jid = excluded.workspace_jid,
      workspace_folder = excluded.workspace_folder,
      session_id = excluded.session_id,
      routing_mode = excluded.routing_mode,
      reply_policy = excluded.reply_policy,
      activation_mode = excluded.activation_mode,
      audience_mode = excluded.audience_mode,
      owner_im_id = excluded.owner_im_id,
      updated_at = excluded.updated_at`,
  ).run(
    mount.channel_jid,
    mount.channel_account_id ?? null,
    agentProfileId,
    workspace?.created_by ?? null,
    mount.channel_type,
    mount.workspace_jid,
    workspace?.folder ?? null,
    mount.session_id ?? null,
    mount.routing_mode,
    mount.reply_policy,
    mount.activation_mode,
    mount.audience_mode,
    mount.owner_im_id ?? null,
    mount.created_at,
    mount.updated_at,
  );
}

function syncAgentChannelMountsForWorkspaceFolder(groupFolder: string): void {
  const rows = db
    .prepare(
      "SELECT jid FROM registered_groups WHERE folder = ? AND jid LIKE 'web:%'",
    )
    .all(groupFolder) as Array<{ jid: string }>;
  for (const row of rows) {
    const mounts = listChannelMountsByWorkspace(row.jid);
    for (const mount of mounts) {
      syncAgentChannelMountFromMount(mount);
    }
  }
}

function syncAgentChannelMountsForWorkspaceJid(workspaceJid: string): void {
  for (const mount of listChannelMountsByWorkspace(workspaceJid)) {
    syncAgentChannelMountFromMount(mount);
  }
}

export function getWorkspaceRecord(jid: string): WorkspaceRecord | undefined {
  const row = db.prepare('SELECT * FROM workspaces WHERE jid = ?').get(jid) as
    | Record<string, unknown>
    | undefined;
  return row ? parseWorkspaceRecord(row) : undefined;
}

export function listWorkspaceRecords(): WorkspaceRecord[] {
  const rows = db
    .prepare('SELECT * FROM workspaces ORDER BY updated_at DESC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(parseWorkspaceRecord);
}

export function getWorkspaceRuntimeSession(
  groupFolder: string,
  agentId?: string | null,
): WorkspaceRuntimeSessionRecord | undefined {
  const row = db
    .prepare(
      'SELECT * FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
    )
    .get(groupFolder, agentId || '') as Record<string, unknown> | undefined;
  return row ? parseWorkspaceRuntimeSessionRecord(row) : undefined;
}

export function listWorkspaceRuntimeSessionsByWorkspace(
  workspaceJid: string,
): WorkspaceRuntimeSessionRecord[] {
  const rows = db
    .prepare(
      'SELECT * FROM workspace_runtime_sessions WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as Array<Record<string, unknown>>;
  return rows.map(parseWorkspaceRuntimeSessionRecord);
}

export function listAgentChannelMountsForProfile(
  agentProfileId: string,
): AgentChannelMountRecord[] {
  const rows = db
    .prepare(
      'SELECT * FROM agent_channel_mounts WHERE agent_profile_id = ? ORDER BY updated_at DESC',
    )
    .all(agentProfileId) as Array<ChannelMountRow & Record<string, unknown>>;
  return rows.map(parseAgentChannelMountRecord);
}

export function listAgentChannelMountsByWorkspace(
  workspaceJid: string,
): AgentChannelMountRecord[] {
  const rows = db
    .prepare(
      'SELECT * FROM agent_channel_mounts WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as Array<ChannelMountRow & Record<string, unknown>>;
  return rows.map(parseAgentChannelMountRecord);
}

function countAgentChannelMountsForProfile(agentProfileId: string): number {
  const row = db
    .prepare(
      'SELECT COUNT(*) as count FROM agent_channel_mounts WHERE agent_profile_id = ?',
    )
    .get(agentProfileId) as { count: number };
  return row.count;
}

function syncAllWorkspacesFromRegisteredGroups(): void {
  const rows = db
    .prepare("SELECT * FROM registered_groups WHERE jid LIKE 'web:%'")
    .all() as RegisteredGroupRow[];
  for (const row of rows) {
    syncWorkspaceFromRegisteredGroup(row.jid, parseGroupRow(row));
  }
}

function syncAllWorkspaceRuntimeSessionsFromSessions(): void {
  const rows = db
    .prepare('SELECT group_folder, agent_id FROM sessions')
    .all() as Array<{ group_folder: string; agent_id: string | null }>;
  for (const row of rows) {
    syncWorkspaceRuntimeSessionProjection(row.group_folder, row.agent_id ?? '');
  }
}

/**
 * Rebuild compatibility projections from their authoritative source tables.
 * The whole pass is atomic and removes projection-only ghosts left by crashes
 * or historical non-transactional dual writes.
 */
function reconcileCanonicalRuntimeProjections(): void {
  db.transaction(() => {
    const ghostWorkspaces = db
      .prepare(
        `SELECT jid FROM workspaces
         WHERE NOT EXISTS (
           SELECT 1 FROM registered_groups rg
           WHERE rg.jid = workspaces.jid AND rg.jid LIKE 'web:%'
         )`,
      )
      .all() as Array<{ jid: string }>;
    for (const workspace of ghostWorkspaces) {
      deleteWorkspaceMemoryData(workspace.jid);
    }
    db.exec(`
      DELETE FROM workspaces
      WHERE NOT EXISTS (
        SELECT 1 FROM registered_groups rg
        WHERE rg.jid = workspaces.jid AND rg.jid LIKE 'web:%'
      )
    `);
    syncAllWorkspacesFromRegisteredGroups();
    db.exec(`
      DELETE FROM workspace_agent_profiles
      WHERE NOT EXISTS (
        SELECT 1 FROM workspaces w
        WHERE w.folder = workspace_agent_profiles.group_folder
      )
    `);

    db.exec(`
      DELETE FROM workspace_runtime_sessions
      WHERE NOT EXISTS (
        SELECT 1 FROM sessions s
        WHERE s.group_folder = workspace_runtime_sessions.group_folder
          AND s.agent_id = workspace_runtime_sessions.runtime_agent_id
      )
      OR NOT EXISTS (
        SELECT 1 FROM registered_groups rg
        WHERE rg.jid = workspace_runtime_sessions.workspace_jid
          AND rg.jid LIKE 'web:%'
          AND rg.folder = workspace_runtime_sessions.group_folder
      )
    `);
    syncAllWorkspaceRuntimeSessionsFromSessions();

    // Channel projections are cheap to rebuild and their source can change
    // shape (workspace vs product Session target), so a full replace is safer
    // than trying to infer every stale-target case.
    syncAllChannelMountsFromRegisteredGroups();
  })();
}

export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = db
    .prepare('SELECT * FROM registered_groups WHERE jid = ?')
    .get(jid) as RegisteredGroupRow | undefined;
  if (!row) return undefined;
  return parseGroupRow(row);
}

export function setRegisteredGroup(jid: string, group: RegisteredGroup): void {
  if (group.containerConfigError) {
    throw new Error(
      `Refusing to persist group with invalid container config: ${group.containerConfigError}`,
    );
  }
  const parsedContainerConfig = parseContainerConfig(group.containerConfig);
  if (parsedContainerConfig.error) {
    throw new Error(
      `Invalid container config for group "${jid}": ${parsedContainerConfig.error}`,
    );
  }

  db.transaction(() => {
    const existing = getRegisteredGroup(jid);
    db.prepare(
      `INSERT INTO registered_groups (jid, name, folder, added_at, avatar_url, container_config, execution_mode, custom_cwd, init_source_path, init_git_url, created_by, channel_account_id, is_home, target_agent_id, target_main_jid, reply_policy, require_mention, activation_mode, audience_mode, owner_im_id, owner_claim_source, conversation_source, conversation_nav_mode, binding_mode, native_context_type, feishu_chat_mode, feishu_group_message_type, sender_allowlist)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(jid) DO UPDATE SET
         name = excluded.name,
         folder = excluded.folder,
         added_at = excluded.added_at,
         avatar_url = COALESCE(excluded.avatar_url, registered_groups.avatar_url),
         container_config = excluded.container_config,
         execution_mode = excluded.execution_mode,
         custom_cwd = excluded.custom_cwd,
         init_source_path = excluded.init_source_path,
         init_git_url = excluded.init_git_url,
         created_by = excluded.created_by,
         channel_account_id = excluded.channel_account_id,
         is_home = excluded.is_home,
         target_agent_id = excluded.target_agent_id,
         target_main_jid = excluded.target_main_jid,
         reply_policy = excluded.reply_policy,
         require_mention = excluded.require_mention,
         activation_mode = excluded.activation_mode,
         audience_mode = excluded.audience_mode,
         owner_im_id = excluded.owner_im_id,
         owner_claim_source = excluded.owner_claim_source,
         conversation_source = excluded.conversation_source,
         conversation_nav_mode = excluded.conversation_nav_mode,
         binding_mode = excluded.binding_mode,
         native_context_type = excluded.native_context_type,
         feishu_chat_mode = excluded.feishu_chat_mode,
         feishu_group_message_type = excluded.feishu_group_message_type,
         sender_allowlist = excluded.sender_allowlist`,
    ).run(
      jid,
      group.name,
      group.folder,
      group.added_at,
      group.avatar_url ?? null,
      parsedContainerConfig.config
        ? JSON.stringify(parsedContainerConfig.config)
        : null,
      group.executionMode ?? 'container',
      group.customCwd ?? null,
      group.initSourcePath ?? null,
      group.initGitUrl ?? null,
      group.created_by ?? null,
      group.channel_account_id ?? null,
      group.is_home ? 1 : 0,
      group.target_agent_id ?? null,
      group.target_main_jid ?? null,
      group.reply_policy ?? 'source_only',
      group.require_mention === true ? 1 : 0,
      group.activation_mode ?? 'auto',
      parseAudienceMode(group.audience_mode),
      group.owner_im_id ?? null,
      group.owner_claim_source ?? null,
      group.conversation_source ?? 'manual',
      group.conversation_nav_mode ?? 'horizontal',
      group.binding_mode ?? 'single_context',
      group.native_context_type ?? 'none',
      group.feishu_chat_mode ?? null,
      group.feishu_group_message_type ?? null,
      group.sender_allowlist != null
        ? JSON.stringify(group.sender_allowlist)
        : null,
    );
    syncWorkspaceFromRegisteredGroup(jid, group);
    syncChannelMountFromRegisteredGroup(jid, group);
    if (jid.startsWith('web:')) {
      if (existing?.folder && existing.folder !== group.folder) {
        syncWorkspaceRuntimeSessionsForFolder(existing.folder);
      }
      syncWorkspaceRuntimeSessionsForFolder(group.folder);
      syncAgentChannelMountsForWorkspaceJid(jid);
    }
  })();
}

/**
 * Refresh the provider-hosted avatar for an already registered external chat.
 * Discovery invokes onNewChat first, so a missing row means the chat was not
 * admitted and must not be created as a side effect of avatar synchronization.
 */
export function updateRegisteredGroupAvatar(
  jid: string,
  avatarUrl: string,
): boolean {
  const normalized = avatarUrl.trim();
  if (!normalized) return false;
  const result = db
    .prepare(
      `UPDATE registered_groups
       SET avatar_url = ?
       WHERE jid = ? AND COALESCE(avatar_url, '') <> ?`,
    )
    .run(normalized, jid, normalized);
  return result.changes > 0;
}

export function deleteRegisteredGroup(jid: string): void {
  db.transaction(() => {
    const existing = getRegisteredGroup(jid);
    deleteChannelMount(jid);
    db.prepare('DELETE FROM registered_groups WHERE jid = ?').run(jid);
    if (jid.startsWith('web:')) {
      db.prepare(
        `UPDATE registered_groups
         SET target_main_jid = NULL, binding_mode = 'single_context'
         WHERE target_main_jid = ? OR target_main_jid = ?`,
      ).run(jid, existing?.folder ? `web:${existing.folder}` : jid);
      deleteWorkspaceMirror(jid, existing?.folder);
      if (existing?.folder && !getWorkspaceJidForFolder(existing.folder)) {
        db.prepare(
          'DELETE FROM workspace_agent_profiles WHERE group_folder = ?',
        ).run(existing.folder);
      }
    }
  })();
}

/**
 * Persist owner learning through the canonical group writer so the legacy
 * group row and both channel-mount projections change together.
 */
function persistLearnedFeishuOwner(
  jids: string[],
  ownerOpenId: string,
): string[] {
  const normalizedOwner = ownerOpenId.trim();
  if (!normalizedOwner) return [];
  const changed: string[] = [];
  for (const jid of jids) {
    const group = getRegisteredGroup(jid);
    if (!group || group.owner_claim_source === 'transfer_reset') continue;
    const ownerMissing = !group.owner_im_id?.trim();
    const emptyAllowlist =
      Array.isArray(group.sender_allowlist) &&
      group.sender_allowlist.length === 0;
    if (!ownerMissing && !emptyAllowlist) continue;
    setRegisteredGroup(jid, {
      ...group,
      ...(ownerMissing
        ? {
            owner_im_id: normalizedOwner,
            owner_claim_source: 'auto_feishu' as const,
          }
        : {}),
      ...(emptyAllowlist ? { sender_allowlist: [normalizedOwner] } : {}),
    });
    changed.push(jid);
  }
  return changed;
}

/**
 * Backfill the owner learned from a trusted Feishu P2P DM into every chat of
 * one channel account that still needs owner learning: either the allowlist
 * is the empty-array "owner-locked trap", or `owner_im_id` was never
 * populated. Existing non-empty owner/allowlist values are not overwritten.
 * Returns all changed JIDs so the caller can refresh its cache.
 */
export function backfillEmptyAllowlistsForChannelAccount(
  channelAccountId: string,
  ownerOpenId: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT jid FROM registered_groups
       WHERE channel_account_id = ?
         AND jid LIKE 'feishu:%'
         AND COALESCE(owner_claim_source, '') <> 'transfer_reset'
         AND (sender_allowlist = '[]' OR owner_im_id IS NULL OR owner_im_id = '')`,
    )
    .all(channelAccountId) as Array<{ jid: string }>;
  if (!rows.length) return [];
  return persistLearnedFeishuOwner(
    rows.map((row) => row.jid),
    ownerOpenId,
  );
}

/** Get all JIDs that share the same folder (e.g., all JIDs with folder='main'). */
export function getJidsByFolder(folder: string): string[] {
  const rows = db
    .prepare('SELECT jid FROM registered_groups WHERE folder = ?')
    .all(folder) as Array<{ jid: string }>;
  return rows.map((r) => r.jid);
}

/** Check if any registered group uses container execution mode (efficient targeted query). */
export function hasContainerModeGroups(): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM registered_groups WHERE execution_mode = 'container' OR execution_mode IS NULL LIMIT 1",
    )
    .get();
  return row !== undefined;
}

interface AdminHostOnlyMigrationResult {
  affectedGroups: Array<{ jid: string; folder: string }>;
  affectedFolders: string[];
  migratedTaskIds: string[];
}

function forceRuntimesToHostForFolderQuery(
  folderQuery: string,
  params: unknown[] = [],
): AdminHostOnlyMigrationResult {
  const affectedGroups = db
    .prepare(
      `SELECT jid, folder
       FROM registered_groups
       WHERE folder IN (${folderQuery})
         AND COALESCE(execution_mode, 'container') <> 'host'
       ORDER BY jid`,
    )
    .all(...params) as Array<{ jid: string; folder: string }>;
  const affectedTasks = db
    .prepare(
      `SELECT id, group_folder
       FROM scheduled_tasks
       WHERE group_folder IN (${folderQuery})
         AND COALESCE(execution_mode, 'container') <> 'host'
       ORDER BY id`,
    )
    .all(...params) as Array<{ id: string; group_folder: string }>;
  const migratedTaskIds = affectedTasks.map((row) => row.id);
  const affectedFolders = Array.from(
    new Set([
      ...affectedGroups.map((group) => group.folder),
      ...affectedTasks.map((task) => task.group_folder),
    ]),
  ).sort();

  db.prepare(
    `UPDATE registered_groups
     SET execution_mode = 'host'
     WHERE folder IN (${folderQuery})
       AND COALESCE(execution_mode, 'container') <> 'host'`,
  ).run(...params);

  if (migratedTaskIds.length > 0) {
    db.prepare(
      `UPDATE scheduled_tasks
       SET execution_mode = 'host',
           revision = revision + 1,
           updated_at = ?
       WHERE group_folder IN (${folderQuery})
         AND COALESCE(execution_mode, 'container') <> 'host'`,
    ).run(new Date().toISOString(), ...params);
  }

  return { affectedGroups, affectedFolders, migratedTaskIds };
}

/**
 * Persist the admin host-only policy across every runtime record. Folder
 * matching intentionally includes legacy IM rows without created_by when they
 * share a Workspace folder; the ownership column is not consulted.
 *
 * The setting itself lives in system-settings.json; callers must quiesce the
 * returned folders before invoking this mutation and save the setting in the
 * same commit callback.
 */
export function forceActiveAdminRuntimesToHost(): AdminHostOnlyMigrationResult {
  return db
    .transaction(
      (): AdminHostOnlyMigrationResult =>
        forceRuntimesToHostForFolderQuery(
          'SELECT DISTINCT folder FROM registered_groups',
        ),
    )
    .immediate();
}

export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = db
    .prepare('SELECT * FROM registered_groups')
    .all() as RegisteredGroupRow[];
  const result: Record<string, RegisteredGroup> = {};
  for (const row of rows) {
    result[row.jid] = parseGroupRow(row);
  }
  return result;
}

/**
 * Get all registered groups that route to a specific conversation agent.
 * Returns array of { jid, group } for each IM group targeting the given agentId.
 */
export function getGroupsByTargetAgent(
  agentId: string,
): Array<{ jid: string; group: RegisteredGroup }> {
  const rows = db
    .prepare('SELECT * FROM registered_groups WHERE target_agent_id = ?')
    .all(agentId) as RegisteredGroupRow[];
  return rows.map((row) => ({ jid: row.jid, group: parseGroupRow(row) }));
}

/**
 * Get all registered groups that route to a specific workspace's main conversation.
 */
export function getGroupsByTargetMainJid(
  webJid: string,
): Array<{ jid: string; group: RegisteredGroup }> {
  const rows = db
    .prepare('SELECT * FROM registered_groups WHERE target_main_jid = ?')
    .all(webJid) as RegisteredGroupRow[];
  return rows.map((row) => ({ jid: row.jid, group: parseGroupRow(row) }));
}

type ChannelMountRow = {
  channel_jid: string;
  channel_account_id: string | null;
  channel_type: string;
  workspace_jid: string;
  session_id: string | null;
  routing_mode: string | null;
  reply_policy: string | null;
  activation_mode: string | null;
  audience_mode: string | null;
  owner_im_id: string | null;
  created_at: string;
  updated_at: string;
};

function parseChannelMountRow(row: ChannelMountRow): ChannelMount {
  return {
    channel_jid: row.channel_jid,
    channel_account_id: row.channel_account_id,
    channel_type: row.channel_type,
    workspace_jid: row.workspace_jid,
    session_id: row.session_id,
    routing_mode:
      row.routing_mode === 'thread_map' ? 'thread_map' : 'single_session',
    reply_policy: row.reply_policy === 'mirror' ? 'mirror' : 'source_only',
    activation_mode: parseActivationMode(row.activation_mode),
    audience_mode: parseAudienceMode(row.audience_mode),
    owner_im_id: row.owner_im_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function resolveWorkspaceJidForMount(targetMainJid?: string): string | null {
  if (!targetMainJid) return null;
  const exists = db
    .prepare('SELECT 1 FROM registered_groups WHERE jid = ?')
    .get(targetMainJid);
  if (exists) return targetMainJid;
  if (!targetMainJid.startsWith('web:')) return null;
  const folder = targetMainJid.slice(4);
  const row = db
    .prepare(
      "SELECT jid FROM registered_groups WHERE folder = ? AND jid LIKE 'web:%' ORDER BY is_home DESC, added_at ASC LIMIT 1",
    )
    .get(folder) as { jid: string } | undefined;
  return row?.jid ?? null;
}

function channelMountFromRegisteredGroup(
  channelJid: string,
  group: RegisteredGroup,
): Omit<ChannelMount, 'created_at' | 'updated_at'> | null {
  const channelType = getChannelFromJid(channelJid);
  if (channelType === 'web') return null;

  if (group.target_agent_id) {
    const agent = getAgent(group.target_agent_id);
    if (!agent?.chat_jid) return null;
    return {
      channel_jid: channelJid,
      channel_account_id: group.channel_account_id ?? null,
      channel_type: channelType,
      workspace_jid: agent.chat_jid,
      session_id: group.target_agent_id,
      routing_mode: 'single_session',
      reply_policy: group.reply_policy === 'mirror' ? 'mirror' : 'source_only',
      activation_mode: group.activation_mode ?? 'auto',
      audience_mode: parseAudienceMode(group.audience_mode),
      owner_im_id: group.owner_im_id ?? null,
    };
  }

  if (group.target_main_jid) {
    const workspaceJid = resolveWorkspaceJidForMount(group.target_main_jid);
    if (!workspaceJid) return null;
    return {
      channel_jid: channelJid,
      channel_account_id: group.channel_account_id ?? null,
      channel_type: channelType,
      workspace_jid: workspaceJid,
      session_id: null,
      routing_mode:
        group.binding_mode === 'thread_map' ? 'thread_map' : 'single_session',
      reply_policy: group.reply_policy === 'mirror' ? 'mirror' : 'source_only',
      activation_mode: group.activation_mode ?? 'auto',
      audience_mode: parseAudienceMode(group.audience_mode),
      owner_im_id: group.owner_im_id ?? null,
    };
  }

  return null;
}

export function upsertChannelMount(
  mount: Omit<ChannelMount, 'created_at' | 'updated_at'> &
    Partial<Pick<ChannelMount, 'created_at' | 'updated_at'>>,
): ChannelMount {
  return db.transaction(() => {
    const now = new Date().toISOString();
    const existing = getChannelMount(mount.channel_jid);
    const createdAt = mount.created_at ?? existing?.created_at ?? now;
    const updatedAt = mount.updated_at ?? now;
    db.prepare(
      `INSERT INTO channel_mounts (
        channel_jid, channel_account_id, channel_type, workspace_jid, session_id, routing_mode,
        reply_policy, activation_mode, audience_mode, owner_im_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_jid) DO UPDATE SET
        channel_account_id = excluded.channel_account_id,
        channel_type = excluded.channel_type,
        workspace_jid = excluded.workspace_jid,
        session_id = excluded.session_id,
        routing_mode = excluded.routing_mode,
        reply_policy = excluded.reply_policy,
        activation_mode = excluded.activation_mode,
        audience_mode = excluded.audience_mode,
        owner_im_id = excluded.owner_im_id,
        updated_at = excluded.updated_at`,
    ).run(
      mount.channel_jid,
      mount.channel_account_id ?? null,
      mount.channel_type,
      mount.workspace_jid,
      mount.session_id ?? null,
      mount.routing_mode,
      mount.reply_policy,
      mount.activation_mode,
      mount.audience_mode ?? 'everyone',
      mount.owner_im_id ?? null,
      createdAt,
      updatedAt,
    );
    const saved = getChannelMount(mount.channel_jid)!;
    syncAgentChannelMountFromMount(saved);
    return saved;
  })();
}

function deleteChannelMount(channelJid: string): void {
  if (!db) return;
  try {
    db.transaction(() => {
      db.prepare('DELETE FROM channel_mounts WHERE channel_jid = ?').run(
        channelJid,
      );
      db.prepare('DELETE FROM agent_channel_mounts WHERE channel_jid = ?').run(
        channelJid,
      );
    })();
  } catch {
    // Startup can call legacy group deletion paths before a pre-v42 DB has
    // created channel_mounts. The next init pass will create and backfill it.
  }
}

export function getChannelMount(channelJid: string): ChannelMount | undefined {
  const row = db
    .prepare('SELECT * FROM channel_mounts WHERE channel_jid = ?')
    .get(channelJid) as ChannelMountRow | undefined;
  return row ? parseChannelMountRow(row) : undefined;
}

export function listChannelMountsByWorkspace(
  workspaceJid: string,
): ChannelMount[] {
  const rows = db
    .prepare(
      'SELECT * FROM channel_mounts WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as ChannelMountRow[];
  return rows.map(parseChannelMountRow);
}

export function listChannelMountsBySession(sessionId: string): ChannelMount[] {
  const rows = db
    .prepare(
      'SELECT * FROM channel_mounts WHERE session_id = ? ORDER BY updated_at DESC',
    )
    .all(sessionId) as ChannelMountRow[];
  return rows.map(parseChannelMountRow);
}

function syncChannelMountFromRegisteredGroup(
  channelJid: string,
  group: RegisteredGroup,
): void {
  if (getChannelFromJid(channelJid) === 'web') {
    deleteChannelMount(channelJid);
    return;
  }
  const mount = channelMountFromRegisteredGroup(channelJid, group);
  if (!mount) {
    deleteChannelMount(channelJid);
    return;
  }
  upsertChannelMount(mount);
}

function syncAllChannelMountsFromRegisteredGroups(): void {
  db.prepare('DELETE FROM channel_mounts').run();
  db.prepare('DELETE FROM agent_channel_mounts').run();
  const rows = db
    .prepare('SELECT * FROM registered_groups')
    .all() as RegisteredGroupRow[];
  for (const row of rows) {
    syncChannelMountFromRegisteredGroup(row.jid, parseGroupRow(row));
  }
}

function mapImContextBindingRow(
  row: Record<string, unknown>,
): ImContextBinding {
  return {
    source_jid: String(row.source_jid),
    context_type: 'thread',
    context_id: String(row.context_id),
    workspace_jid: String(row.workspace_jid),
    agent_id: String(row.agent_id),
    root_message_id:
      typeof row.root_message_id === 'string' ? row.root_message_id : null,
    title: typeof row.title === 'string' ? row.title : null,
    last_active_at: String(row.last_active_at),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getImContextBinding(
  sourceJid: string,
  contextType: 'thread',
  contextId: string,
): ImContextBinding | undefined {
  const row = db
    .prepare(
      'SELECT * FROM im_context_bindings WHERE source_jid = ? AND context_type = ? AND context_id = ?',
    )
    .get(sourceJid, contextType, contextId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapImContextBindingRow(row) : undefined;
}

/**
 * Resolve a context whose canonical ID was created before Feishu returned a
 * thread_id. The root message remains stable across root and follow-up events.
 */
export function getImContextBindingByRootMessageId(
  sourceJid: string,
  contextType: 'thread',
  rootMessageId: string,
): ImContextBinding | undefined {
  const row = db
    .prepare(
      `SELECT * FROM im_context_bindings
       WHERE source_jid = ? AND context_type = ? AND root_message_id = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(sourceJid, contextType, rootMessageId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapImContextBindingRow(row) : undefined;
}

export function upsertImContextBinding(binding: ImContextBinding): void {
  db.prepare(
    `INSERT INTO im_context_bindings (
      source_jid, context_type, context_id, workspace_jid, agent_id,
      root_message_id, title, last_active_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_jid, context_type, context_id) DO UPDATE SET
      workspace_jid = excluded.workspace_jid,
      agent_id = excluded.agent_id,
      -- COALESCE: 首条消息设定 root_message_id/title 后，后续消息传 null 不会覆盖
      root_message_id = COALESCE(excluded.root_message_id, im_context_bindings.root_message_id),
      title = COALESCE(excluded.title, im_context_bindings.title),
      last_active_at = excluded.last_active_at,
      updated_at = excluded.updated_at`,
  ).run(
    binding.source_jid,
    binding.context_type,
    binding.context_id,
    binding.workspace_jid,
    binding.agent_id,
    binding.root_message_id,
    binding.title,
    binding.last_active_at,
    binding.created_at,
    binding.updated_at,
  );
}

export function listImContextBindingsByWorkspace(
  workspaceJid: string,
): ImContextBinding[] {
  const rows = db
    .prepare(
      'SELECT * FROM im_context_bindings WHERE workspace_jid = ? ORDER BY last_active_at DESC, created_at DESC',
    )
    .all(workspaceJid) as Record<string, unknown>[];
  return rows.map(mapImContextBindingRow);
}

export function listImContextBindingsByAgent(
  agentId: string,
): ImContextBinding[] {
  const rows = db
    .prepare(
      'SELECT * FROM im_context_bindings WHERE agent_id = ? ORDER BY last_active_at DESC, created_at DESC',
    )
    .all(agentId) as Record<string, unknown>[];
  return rows.map(mapImContextBindingRow);
}

/** Lightweight update: only touch last_active_at + updated_at on an existing binding. */
export function touchImContextBindingActivity(
  sourceJid: string,
  contextType: 'thread',
  contextId: string,
  lastActiveAt: string,
): void {
  db.prepare(
    'UPDATE im_context_bindings SET last_active_at = ?, updated_at = ? WHERE source_jid = ? AND context_type = ? AND context_id = ?',
  ).run(lastActiveAt, lastActiveAt, sourceJid, contextType, contextId);
}

/**
 * The unique Home workspace (is_home = 1). A Web JID wins over any other row
 * carrying the flag, and the oldest row breaks ties, so the result is stable
 * on databases that still hold more than one Home.
 */
export function getHomeGroup():
  | (RegisteredGroup & { jid: string })
  | undefined {
  const row = db
    .prepare(
      `SELECT * FROM registered_groups
       WHERE is_home = 1
       ORDER BY (jid LIKE 'web:%') DESC, added_at ASC
       LIMIT 1`,
    )
    .get() as RegisteredGroupRow | undefined;
  if (!row) return undefined;
  return parseGroupRow(row);
}

/**
 * Ensure the Home workspace exists, creating it for `userId` when it does not.
 * The first Home keeps the legacy `web:main` directory; a later one gets an
 * owner-specific directory. Home workspaces use host execution.
 * Returns the JID of the Home group.
 */
export function ensureUserHomeGroup(userId: string, username?: string): string {
  const existing = getHomeGroup();
  if (existing) {
    if (!existing.created_by) {
      // A legacy ownerless Home is claimed by the account, as web:main was
      // before the single Home lookup.
      const { jid: existingJid, ...row } = existing;
      setRegisteredGroup(existingJid, { ...row, created_by: userId });
    }
    assignWorkspaceAgentProfile(
      existing.folder,
      getOrCreateDefaultAgentProfile().id,
    );
    return existing.jid;
  }

  const now = new Date().toISOString();
  const useLegacyMain = !getRegisteredGroup('web:main');
  const jid = useLegacyMain ? 'web:main' : `web:home-${userId}`;
  const folder = useLegacyMain ? 'main' : `home-${userId}`;

  const name = username ? `${username} Home` : 'Main';

  const group: RegisteredGroup = {
    name,
    folder,
    added_at: now,
    executionMode: 'host',
    created_by: userId,
    is_home: true,
  };

  setRegisteredGroup(jid, group);
  assignWorkspaceAgentProfile(folder, getOrCreateDefaultAgentProfile().id);

  // Ensure chat row exists
  ensureChatExists(jid);

  return jid;
}

/**
 * Clear all knowledge owned by a retained workspace during a content rebuild.
 * The generic Memory lineage and the hidden Home Owner Profile lifecycle are
 * reset atomically, while the workspace identity/configuration remains intact.
 */
function resetWorkspaceKnowledgeForRebuild(workspaceJid: string): void {
  db.transaction(() => {
    const workspace = db
      .prepare('SELECT is_home FROM workspaces WHERE jid = ?')
      .get(workspaceJid) as { is_home: number } | undefined;
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceJid}`);
    }

    resetWorkspaceMemoryData(workspaceJid);
    db.prepare(
      `DELETE FROM workspace_onboarding_states
       WHERE workspace_jid = ? AND flow_key = ?`,
    ).run(workspaceJid, CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY);

    if (workspace.is_home === 1) {
      const at = new Date().toISOString();
      db.prepare(
        `INSERT INTO workspace_onboarding_states (
          workspace_jid, flow_key, state, revision, lease_owner, lease_token,
          lease_expires_at, first_wake_at, completed_at, skipped_at,
          created_at, updated_at
        ) VALUES (?, ?, 'pending', 0, NULL, 0, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run(workspaceJid, CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY, at, at);
    }
  })();
}

class WorkspaceRebuildPersistentStateError extends Error {
  constructor(
    public readonly code: 'workspace_missing' | 'active_task_runs',
    message: string,
    public readonly activeRunIds: string[] = [],
  ) {
    super(message);
    this.name = 'WorkspaceRebuildPersistentStateError';
  }
}

interface WorkspaceRebuildPersistentStateResult {
  deletedAgentIds: string[];
  recycledTaskIds: string[];
}

/**
 * Commit every SQLite-owned part of a workspace rebuild as one transaction.
 * Filesystem staging is handled by the route before this call; throwing here
 * leaves all database state untouched so the route can restore staged files.
 */
export function rebuildWorkspacePersistentState(input: {
  groupFolder: string;
  workspaceJids: string[];
  siblingJids: string[];
}): WorkspaceRebuildPersistentStateResult {
  return db
    .transaction((): WorkspaceRebuildPersistentStateResult => {
      const workspaceJids = [...new Set(input.workspaceJids)];
      const siblingJids = [...new Set(input.siblingJids)];
      for (const workspaceJid of workspaceJids) {
        const workspace = db
          .prepare('SELECT folder FROM workspaces WHERE jid = ?')
          .get(workspaceJid) as { folder: string } | undefined;
        if (!workspace || workspace.folder !== input.groupFolder) {
          throw new WorkspaceRebuildPersistentStateError(
            'workspace_missing',
            `Workspace changed while rebuilding: ${workspaceJid}`,
          );
        }
      }

      const activeRunIds = (
        db
          .prepare(
            `SELECT tr.id
             FROM task_runs tr
             JOIN scheduled_tasks st ON st.id = tr.task_id
             WHERE st.group_folder = ?
               AND (
                 tr.status IN ('queued','running','retry_wait')
                 OR (
                   tr.status = 'delivered'
                   AND json_valid(tr.definition_snapshot)
                   AND json_extract(
                     tr.definition_snapshot,
                     '$.context_mode'
                   ) = 'group'
                 )
               )
             ORDER BY tr.created_at, tr.id`,
          )
          .all(input.groupFolder) as Array<{ id: string }>
      ).map((row) => row.id);
      if (activeRunIds.length > 0) {
        throw new WorkspaceRebuildPersistentStateError(
          'active_task_runs',
          'Scheduled task runs are still active during workspace rebuild',
          activeRunIds,
        );
      }

      const recycledTaskIds = (
        db
          .prepare(
            `SELECT id FROM scheduled_tasks
             WHERE group_folder = ? AND deleted_at IS NULL
             ORDER BY id`,
          )
          .all(input.groupFolder) as Array<{ id: string }>
      ).map((row) => row.id);
      if (recycledTaskIds.length > 0) {
        const now = new Date().toISOString();
        db.prepare(
          `UPDATE task_run_logs
           SET status = 'error',
               error = COALESCE(error, 'Workspace rebuilt while task was running')
           WHERE status = 'running'
             AND task_id IN (
               SELECT id FROM scheduled_tasks
               WHERE group_folder = ? AND deleted_at IS NULL
             )`,
        ).run(input.groupFolder);
        db.prepare(
          `UPDATE scheduled_tasks
           SET deleted_at = ?, status = 'paused', next_run = NULL,
               workspace_jid = NULL, workspace_folder = NULL,
               revision = revision + 1, updated_at = ?
           WHERE group_folder = ? AND deleted_at IS NULL`,
        ).run(now, now, input.groupFolder);
      }

      const agents = db
        .prepare(
          `SELECT id, chat_jid FROM agents
             WHERE group_folder = ?
             ORDER BY id`,
        )
        .all(input.groupFolder) as Array<{
        id: string;
        chat_jid: string;
      }>;
      const deletedAgentIds = agents.map((agent) => agent.id);

      db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(
        input.groupFolder,
      );
      db.prepare(
        'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
      ).run(input.groupFolder);
      db.prepare('DELETE FROM router_state WHERE key = ?').run(
        sessionChannelOwnerKey(input.groupFolder),
      );
      for (const agentId of deletedAgentIds) {
        db.prepare('DELETE FROM router_state WHERE key = ?').run(
          sessionChannelOwnerKey(input.groupFolder, agentId),
        );
      }

      for (const workspaceJid of workspaceJids) {
        resetWorkspaceKnowledgeForRebuild(workspaceJid);
        db.prepare(
          'DELETE FROM im_context_bindings WHERE workspace_jid = ?',
        ).run(workspaceJid);
      }

      for (const siblingJid of siblingJids) {
        db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(siblingJid);
        db.prepare('DELETE FROM chats WHERE jid = ?').run(siblingJid);
      }
      for (const agent of agents) {
        const virtualJid = `${agent.chat_jid}#agent:${agent.id}`;
        db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(virtualJid);
        db.prepare('DELETE FROM chats WHERE jid = ?').run(virtualJid);
      }

      if (deletedAgentIds.length > 0) {
        const placeholders = deletedAgentIds.map(() => '?').join(', ');
        db.prepare(
          `UPDATE registered_groups
           SET target_agent_id = NULL, binding_mode = 'single_context'
           WHERE target_agent_id IN (${placeholders})`,
        ).run(...deletedAgentIds);
        db.prepare(
          `DELETE FROM channel_mounts
           WHERE session_id IN (${placeholders})`,
        ).run(...deletedAgentIds);
        db.prepare(
          `DELETE FROM agent_channel_mounts
           WHERE session_id IN (${placeholders})`,
        ).run(...deletedAgentIds);
        db.prepare(
          `DELETE FROM im_context_bindings
           WHERE agent_id IN (${placeholders})`,
        ).run(...deletedAgentIds);
      }
      db.prepare('DELETE FROM agents WHERE group_folder = ?').run(
        input.groupFolder,
      );

      for (const siblingJid of siblingJids) {
        ensureChatExists(siblingJid);
      }
      return { deletedAgentIds, recycledTaskIds };
    })
    .immediate();
}

/**
 * Delete an IM group's registered_groups entry and all jid-scoped data
 * (messages, chat record, pinned references). Does NOT touch folder-scoped
 * data (sessions, scheduled_tasks) because IM groups typically
 * share their folder with the owner's home workspace.
 *
 * Used when an IM group is detected as dead (bot removed, group disbanded,
 * health-check unreachable, or repeated send failures) and for the manual
 * "delete this IM binding" UI button.
 */
export function deleteImGroupRecord(jid: string): void {
  const tx = db.transaction(() => {
    const conversationJid = channelConversationJid(jid);
    const replyAgents = db
      .prepare(
        'SELECT id, last_im_jid FROM agents WHERE last_im_jid IS NOT NULL',
      )
      .all() as Array<{ id: string; last_im_jid: string }>;
    const clearLastImJid = db.prepare(
      'UPDATE agents SET last_im_jid = NULL WHERE id = ?',
    );
    for (const agent of replyAgents) {
      if (channelConversationJid(agent.last_im_jid) === conversationJid) {
        clearLastImJid.run(agent.id);
      }
    }
    db.prepare('DELETE FROM channel_mounts WHERE channel_jid = ?').run(jid);
    db.prepare('DELETE FROM agent_channel_mounts WHERE channel_jid = ?').run(
      jid,
    );
    db.prepare('DELETE FROM registered_groups WHERE jid = ?').run(jid);
    db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(jid);
    db.prepare('DELETE FROM chats WHERE jid = ?').run(jid);
    db.prepare('DELETE FROM user_pinned_groups WHERE jid = ?').run(jid);
    db.prepare('DELETE FROM im_context_bindings WHERE source_jid = ?').run(jid);
    // Feishu thread agents (source_kind='feishu_thread') and other chat-scoped
    // agents reference this jid via agents.chat_jid — without this, deleting
    // an IM group leaves orphan agent rows visible in the agents list.
    db.prepare(
      `DELETE FROM workspace_runtime_sessions
       WHERE runtime_agent_id IN (SELECT id FROM agents WHERE chat_jid = ?)`,
    ).run(jid);
    db.prepare(
      `DELETE FROM sessions
       WHERE agent_id IN (SELECT id FROM agents WHERE chat_jid = ?)`,
    ).run(jid);
    db.prepare('DELETE FROM agents WHERE chat_jid = ?').run(jid);
    db.prepare(
      'UPDATE scheduled_tasks SET workspace_jid = NULL, workspace_folder = NULL WHERE workspace_jid = ?',
    ).run(jid);
  });
  tx();
}

export function deleteGroupData(
  jid: string,
  folder: string,
  options: {
    /**
     * Channel reroutes committed atomically with the workspace deletion.
     * Callers update their live routing cache only after this transaction
     * succeeds.
     */
    channelUpdates?: Array<{ jid: string; group: RegisteredGroup }>;
  } = {},
): void {
  const tx = db.transaction(() => {
    const legacyMainJid = `web:${folder}`;
    for (const update of options.channelUpdates ?? []) {
      setRegisteredGroup(update.jid, update.group);
    }
    db.prepare(
      `UPDATE channel_accounts
       SET default_workspace_jid = (
             SELECT home.jid
             FROM registered_groups AS home
             WHERE home.is_home = 1
               AND home.jid != ?
             ORDER BY (home.jid LIKE 'web:%') DESC, home.added_at ASC
             LIMIT 1
           ),
           updated_at = ?
       WHERE default_workspace_jid = ? OR default_workspace_jid = ?`,
    ).run(jid, new Date().toISOString(), jid, legacyMainJid);
    db.prepare(
      `UPDATE registered_groups
       SET target_main_jid = NULL, binding_mode = 'single_context'
       WHERE target_main_jid = ? OR target_main_jid = ?`,
    ).run(jid, legacyMainJid);
    db.prepare(
      `UPDATE registered_groups
       SET target_agent_id = NULL, binding_mode = 'single_context'
       WHERE target_agent_id IN (
         SELECT id FROM agents WHERE group_folder = ? OR chat_jid = ?
       )`,
    ).run(folder, jid);
    db.prepare('DELETE FROM channel_mounts WHERE workspace_jid = ?').run(jid);
    db.prepare('DELETE FROM agent_channel_mounts WHERE workspace_jid = ?').run(
      jid,
    );
    db.prepare('DELETE FROM im_context_bindings WHERE workspace_jid = ?').run(
      jid,
    );
    // 1. 删除定时任务运行日志 + 定时任务
    db.prepare(
      'DELETE FROM task_runs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE group_folder = ?)',
    ).run(folder);
    db.prepare(
      'DELETE FROM task_run_logs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE group_folder = ?)',
    ).run(folder);
    db.prepare('DELETE FROM scheduled_tasks WHERE group_folder = ?').run(
      folder,
    );
    // 2. 删除 workspace -> AgentProfile 归属映射
    db.prepare(
      'DELETE FROM workspace_agent_profiles WHERE group_folder = ?',
    ).run(folder);
    // 3b. 删除 canonical workspace/session 镜像
    deleteWorkspaceMemoryData(jid);
    db.prepare('DELETE FROM workspaces WHERE jid = ?').run(jid);
    db.prepare(
      'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
    ).run(folder);
    // 4. 删除注册信息
    db.prepare('DELETE FROM registered_groups WHERE jid = ?').run(jid);
    // 5. 删除会话与 workspace-owned agents
    db.prepare('DELETE FROM sessions WHERE group_folder = ?').run(folder);
    db.prepare('DELETE FROM agents WHERE group_folder = ? OR chat_jid = ?').run(
      folder,
      jid,
    );
    // 6. 删除聊天记录
    db.prepare('DELETE FROM messages WHERE chat_jid = ?').run(jid);
    db.prepare('DELETE FROM messages WHERE chat_jid LIKE ?').run(
      `${jid}#agent:%`,
    );
    db.prepare('DELETE FROM chats WHERE jid = ?').run(jid);
    db.prepare('DELETE FROM chats WHERE jid LIKE ?').run(`${jid}#agent:%`);
    // 7. 删除 pin 记录
    db.prepare('DELETE FROM user_pinned_groups WHERE jid = ?').run(jid);
    // 8. 清除定时任务的工作区关联（任务本身不删，只断开绑定）
    db.prepare(
      'UPDATE scheduled_tasks SET workspace_jid = NULL, workspace_folder = NULL WHERE workspace_jid = ?',
    ).run(jid);
  });
  tx();
}

// --- User pinned groups ---

/**
 * All pinned workspaces. `user_pinned_groups.user_id` is still written (the
 * table key is user + jid) but pins are no longer filtered by it.
 */
export function getPinnedGroups(): Record<string, string> {
  const rows = db
    .prepare('SELECT jid, pinned_at FROM user_pinned_groups')
    .all() as Array<{ jid: string; pinned_at: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) result[row.jid] = row.pinned_at;
  return result;
}

export function pinGroup(userId: string, jid: string): string {
  const pinned_at = new Date().toISOString();
  db.prepare(
    'INSERT OR REPLACE INTO user_pinned_groups (user_id, jid, pinned_at) VALUES (?, ?, ?)',
  ).run(userId, jid, pinned_at);
  return pinned_at;
}

export function unpinGroup(jid: string): void {
  db.prepare('DELETE FROM user_pinned_groups WHERE jid = ?').run(jid);
}

// --- Web API accessors ---

/**
 * Get paginated messages for a chat, cursor-based pagination.
 * Returns messages in descending timestamp order (newest first).
 */
export function getMessagesPage(
  chatJid: string,
  before?: string,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  const sql = before
    ? `
      SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
             turn_id, session_id, source_kind, finalization_reason,
             delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
      FROM messages
      WHERE chat_jid = ? AND timestamp < ?
      ORDER BY timestamp DESC
      LIMIT ?
    `
    : `
      SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
             turn_id, session_id, source_kind, finalization_reason,
             delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
      FROM messages
      WHERE chat_jid = ?
      ORDER BY timestamp DESC
      LIMIT ?
    `;

  const params = before ? [chatJid, before, limit] : [chatJid, limit];
  const rows = db.prepare(sql).all(...params) as Array<
    NewMessage & { is_from_me: number }
  >;

  return rows.map((row) => normalizeMessageRow(row));
}

/**
 * Get messages after a given timestamp (for polling new messages).
 * Returns in ASC order (oldest first).
 */
export function getMessagesAfter(
  chatJid: string,
  after: string,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  const rows = db
    .prepare(
      `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
              turn_id, session_id, source_kind, finalization_reason,
              delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
       FROM messages
       WHERE chat_jid = ? AND timestamp > ?
       ORDER BY timestamp ASC
       LIMIT ?`,
    )
    .all(chatJid, after, limit) as Array<NewMessage & { is_from_me: number }>;

  return rows.map((row) => normalizeMessageRow(row));
}

/**
 * 多 JID 分页查询（用于主容器合并 web:main + feishu:xxx 消息）。
 */
/**
 * Latest-message preview per chat. Callers previously shared one global
 * top-N window over all requested chats, which a single busy chat exhausts —
 * 13 of 18 production workspaces silently lost their sidebar preview.
 * Partitioning by chat fixes that, and previews deliberately skip the
 * attachments column: it is irrelevant for a preview yet dominated row bytes
 * in production (single rows up to 6.4MB of embedded attachment JSON).
 */
export function getLatestMessagePreviewPerChat(
  chatJids: string[],
): Map<string, { content: string; timestamp: string }> {
  const result = new Map<string, { content: string; timestamp: string }>();
  if (chatJids.length === 0) return result;
  const placeholders = chatJids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT chat_jid, content, timestamp FROM (
         SELECT chat_jid, content, timestamp,
                ROW_NUMBER() OVER (
                  PARTITION BY chat_jid ORDER BY timestamp DESC, id DESC
                ) AS rn
         FROM messages
         WHERE chat_jid IN (${placeholders})
       ) WHERE rn = 1`,
    )
    .all(...chatJids) as Array<{
    chat_jid: string;
    content: unknown;
    timestamp: string;
  }>;
  for (const row of rows) {
    result.set(row.chat_jid, {
      content: toUtf8String(row.content),
      timestamp: row.timestamp,
    });
  }
  return result;
}

export function getMessagesPageMulti(
  chatJids: string[],
  before?: string,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  if (chatJids.length === 0) return [];
  if (chatJids.length === 1) return getMessagesPage(chatJids[0], before, limit);

  const placeholders = chatJids.map(() => '?').join(',');
  const sql = before
    ? `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
              turn_id, session_id, source_kind, finalization_reason,
              delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
       FROM messages
       WHERE chat_jid IN (${placeholders}) AND timestamp < ?
       ORDER BY timestamp DESC
       LIMIT ?`
    : `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
              turn_id, session_id, source_kind, finalization_reason,
              delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
       FROM messages
       WHERE chat_jid IN (${placeholders})
       ORDER BY timestamp DESC
       LIMIT ?`;

  const params = before ? [...chatJids, before, limit] : [...chatJids, limit];
  const rows = db.prepare(sql).all(...params) as Array<
    NewMessage & { is_from_me: number }
  >;

  return rows.map((row) => normalizeMessageRow(row));
}

/**
 * 多 JID 增量查询（用于主容器轮询合并消息）。
 */
export function getMessagesAfterMulti(
  chatJids: string[],
  after: string,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  if (chatJids.length === 0) return [];
  if (chatJids.length === 1) return getMessagesAfter(chatJids[0], after, limit);

  const placeholders = chatJids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
              turn_id, session_id, source_kind, finalization_reason,
              delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
       FROM messages
       WHERE chat_jid IN (${placeholders}) AND timestamp > ?
       ORDER BY timestamp ASC
       LIMIT ?`,
    )
    .all(...chatJids, after, limit) as Array<
    NewMessage & { is_from_me: number }
  >;

  return rows.map((row) => normalizeMessageRow(row));
}

// ===================== Auth CRUD =====================

/**
 * The single CKQClaw account, for callers outside a request (IM, IPC,
 * scheduler, startup) that have no session to read it from. Ordered by
 * creation so the result stays stable on a database that still holds more
 * than one account. `undefined` before setup and while the account is not
 * active.
 */
export function getActiveAccount(): User | undefined {
  const row = db
    .prepare(
      "SELECT * FROM users WHERE status = 'active' ORDER BY created_at ASC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : undefined;
}

function parseUserRole(_value: unknown): UserRole {
  // Single-role install: legacy non-admin rows (if any) are interpreted as
  // admin. The role column stays for upgrade compatibility.
  return 'admin';
}

function parseUserStatus(value: unknown): UserStatus {
  if (value === 'deleted') return 'deleted';
  if (value === 'disabled') return 'disabled';
  return 'active';
}

function mapUserRow(row: Record<string, unknown>): User {
  const role = parseUserRole(row.role);
  const status = parseUserStatus(row.status);
  return {
    id: String(row.id),
    username: String(row.username),
    password_hash: String(row.password_hash),
    display_name: String(row.display_name ?? ''),
    role,
    status,
    must_change_password: !!row.must_change_password,
    disable_reason:
      typeof row.disable_reason === 'string' ? row.disable_reason : null,
    notes: typeof row.notes === 'string' ? row.notes : null,
    avatar_emoji:
      typeof row.avatar_emoji === 'string' ? row.avatar_emoji : null,
    avatar_color:
      typeof row.avatar_color === 'string' ? row.avatar_color : null,
    avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
    default_require_mention: !!row.default_require_mention,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    last_login_at:
      typeof row.last_login_at === 'string' ? row.last_login_at : null,
    deleted_at: typeof row.deleted_at === 'string' ? row.deleted_at : null,
  };
}

// --- Users ---

interface CreateUserInput {
  id: string;
  username: string;
  password_hash: string;
  display_name: string;
  role: UserRole;
  status: UserStatus;
  created_at: string;
  updated_at: string;
  must_change_password?: boolean;
  disable_reason?: string | null;
  notes?: string | null;
  last_login_at?: string | null;
  deleted_at?: string | null;
}

export function createUser(user: CreateUserInput): void {
  db.prepare(
    `INSERT INTO users (
      id, username, password_hash, display_name, role, status, must_change_password,
      disable_reason, notes, created_at, updated_at, last_login_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    user.id,
    user.username,
    user.password_hash,
    user.display_name,
    user.role,
    user.status,
    user.must_change_password ? 1 : 0,
    user.disable_reason ?? null,
    user.notes ?? null,
    user.created_at,
    user.updated_at,
    user.last_login_at ?? null,
    user.deleted_at ?? null,
  );
  // The built-in Agent's owner column is filled from the active account, so
  // it can only be created once one exists (a first account that is not
  // active gets it when an active account appears).
  if (getActiveAccount()) getOrCreateDefaultAgentProfile();
}

type CreateInitialAdminResult =
  | { ok: true }
  | { ok: false; reason: 'already_initialized' | 'username_taken' };

export function createInitialAdminUser(
  user: CreateUserInput,
): CreateInitialAdminResult {
  const tx = db.transaction(
    (input: CreateUserInput): CreateInitialAdminResult => {
      const row = db.prepare('SELECT COUNT(*) as count FROM users').get() as {
        count: number;
      };
      if (row.count > 0) return { ok: false, reason: 'already_initialized' };
      createUser(input);
      return { ok: true };
    },
  );

  try {
    return tx(user);
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes('UNIQUE constraint failed: users.username')
    ) {
      return { ok: false, reason: 'username_taken' };
    }
    throw err;
  }
}

export function getUserById(id: string): User | undefined {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapUserRow(row) : undefined;
}

export function getUserByUsername(username: string): User | undefined {
  const row = db
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username) as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : undefined;
}

export function getUserCount(includeDeleted = false): number {
  const row = includeDeleted
    ? (db.prepare('SELECT COUNT(*) as count FROM users').get() as {
        count: number;
      })
    : (db
        .prepare('SELECT COUNT(*) as count FROM users WHERE status != ?')
        .get('deleted') as { count: number });
  return row.count;
}

type UserFieldUpdates = Partial<
  Pick<
    User,
    | 'username'
    | 'display_name'
    | 'role'
    | 'status'
    | 'password_hash'
    | 'last_login_at'
    | 'must_change_password'
    | 'disable_reason'
    | 'notes'
    | 'avatar_emoji'
    | 'avatar_color'
    | 'avatar_url'
    | 'default_require_mention'
    | 'deleted_at'
  >
>;

export function updateUserFields(id: string, updates: UserFieldUpdates): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.username !== undefined) {
    fields.push('username = ?');
    values.push(updates.username);
  }
  if (updates.display_name !== undefined) {
    fields.push('display_name = ?');
    values.push(updates.display_name);
  }
  if (updates.role !== undefined) {
    fields.push('role = ?');
    values.push(updates.role);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.password_hash !== undefined) {
    fields.push('password_hash = ?');
    values.push(updates.password_hash);
  }
  if (updates.last_login_at !== undefined) {
    fields.push('last_login_at = ?');
    values.push(updates.last_login_at);
  }
  if (updates.must_change_password !== undefined) {
    fields.push('must_change_password = ?');
    values.push(updates.must_change_password ? 1 : 0);
  }
  if (updates.disable_reason !== undefined) {
    fields.push('disable_reason = ?');
    values.push(updates.disable_reason);
  }
  if (updates.notes !== undefined) {
    fields.push('notes = ?');
    values.push(updates.notes);
  }
  if (updates.avatar_emoji !== undefined) {
    fields.push('avatar_emoji = ?');
    values.push(updates.avatar_emoji);
  }
  if (updates.avatar_color !== undefined) {
    fields.push('avatar_color = ?');
    values.push(updates.avatar_color);
  }
  if (updates.avatar_url !== undefined) {
    fields.push('avatar_url = ?');
    values.push(updates.avatar_url);
  }
  if (updates.default_require_mention !== undefined) {
    fields.push('default_require_mention = ?');
    values.push(updates.default_require_mention ? 1 : 0);
  }
  if (updates.deleted_at !== undefined) {
    fields.push('deleted_at = ?');
    values.push(updates.deleted_at);
  }

  if (fields.length === 0) return;

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(
    ...values,
  );
}

// --- User Sessions ---

export function createUserSession(session: UserSession): void {
  db.prepare(
    `INSERT INTO user_sessions (id, user_id, ip_address, user_agent, created_at, expires_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.user_id,
    session.ip_address,
    session.user_agent,
    session.created_at,
    session.expires_at,
    session.last_active_at,
  );
}

export function getSessionWithUser(
  sessionId: string,
): UserSessionWithUser | undefined {
  const row = stmts().getSessionWithUser.get(sessionId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  const role = parseUserRole(row.role);
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    ip_address: typeof row.ip_address === 'string' ? row.ip_address : null,
    user_agent: typeof row.user_agent === 'string' ? row.user_agent : null,
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    last_active_at: String(row.last_active_at),
    username: String(row.username),
    role,
    status: parseUserStatus(row.status),
    display_name: String(row.display_name ?? ''),
    must_change_password: !!row.must_change_password,
  };
}

export function getUserSessions(userId: string): UserSession[] {
  return db
    .prepare(
      `SELECT * FROM user_sessions WHERE user_id = ? ORDER BY last_active_at DESC`,
    )
    .all(userId) as UserSession[];
}

export function deleteUserSession(sessionId: string): void {
  stmts().deleteSession.run(sessionId);
}

export function deleteUserSessionsByUserId(userId: string): void {
  db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(userId);
}

export function updateSessionLastActive(sessionId: string): void {
  stmts().updateSessionLastActive.run(new Date().toISOString(), sessionId);
}

export function getExpiredSessionIds(): string[] {
  const now = new Date().toISOString();
  return (stmts().getExpiredSessionIds.all(now) as { id: string }[]).map(
    (r) => r.id,
  );
}

export function deleteExpiredSessions(): number {
  const now = new Date().toISOString();
  const result = db
    .prepare('DELETE FROM user_sessions WHERE expires_at < ?')
    .run(now);
  return result.changes;
}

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
  getMessageChannelTurnContext,
  setMessageFollowUp,
  listQueuedFollowUps,
  getQueuedFollowUp,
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

/**
 * Close the database connection.
 * Should be called during graceful shutdown.
 */
export function closeDatabase(): void {
  bindTasksDatabase(null);
  bindDatabase(null);
  _stmts = null;
  resetChatStatementCaches();
  bindChannelReliabilityDatabase(null);
  bindWorkspaceMemoryDatabase(null);
  bindOwnerProfileDatabase(null);
  if (db) {
    db.close();
  }
}
