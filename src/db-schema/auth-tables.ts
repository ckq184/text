import type { DbMigrationContext } from './context.js';
import { enforceCkqclawOwnerAddressCanonicalInvariant } from '../memory-store.js';
import {
  bindOwnerProfileDatabase,
  createOwnerProfileSchema,
  reconcileLegacyOwnerProfileMemory,
} from '../owner-profile-store.js';

// 认证表族（users/user_sessions/user_pinned_groups）与 Owner Profile 的创建/绑定。
// Owner Profile 只对 rawSchemaVersionBeforeInit < 66 的旧库补建；全新库走 else 分支。

export function ensureAuthTables(ctx: DbMigrationContext): void {
  const { db, rawSchemaVersionBeforeInit } = ctx;
  // Auth tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'admin',
      status TEXT NOT NULL DEFAULT 'active',
      permissions TEXT NOT NULL DEFAULT '[]',
      must_change_password INTEGER NOT NULL DEFAULT 0,
      disable_reason TEXT,
      notes TEXT,
      avatar_emoji TEXT,
      avatar_color TEXT,
      default_require_mention INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT,
      deleted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_users_status_role ON users(status, role);
    CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at);
  `);

  // User pinned groups (per-user workspace pinning)
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_pinned_groups (
      user_id TEXT NOT NULL,
      jid TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      PRIMARY KEY (user_id, jid)
    );
  `);

  // v65 -> v66: CKQClaw Owner Profile remains a reserved Workspace Memory
  // item; this table tracks only its one-shot onboarding lifecycle. Duplicate
  // legacy items must be reconciled before the reserved-key unique index is
  // installed.
  createOwnerProfileSchema(db);
  bindOwnerProfileDatabase(db);
  if (
    rawSchemaVersionBeforeInit !== null &&
    Number(rawSchemaVersionBeforeInit) < 66
  ) {
    reconcileLegacyOwnerProfileMemory();
  } else {
    // Fresh and already-v66 databases need the structural invariant, but must
    // not re-run legacy sentinel inference on every normal restart.
    enforceCkqclawOwnerAddressCanonicalInvariant();
  }
}
