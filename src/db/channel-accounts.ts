/**
 * 渠道账号领域访问器：渠道账号 CRUD 与行映射。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */

import crypto from 'crypto';
import { ChannelAccount, ChannelProvider } from '../types.js';
import { getDatabase } from './connection.js';

type ChannelAccountRow = {
  id: string;
  owner_user_id: string;
  provider: string;
  name: string;
  secret_ref: string;
  enabled: number;
  is_default: number;
  is_legacy_default: number;
  auth_mode: string;
  auth_status: string;
  transport_status: string;
  status: string;
  default_workspace_jid: string | null;
  last_error: string | null;
  connected_at: string | null;
  created_at: string;
  updated_at: string;
};

function parseChannelAccountRow(row: ChannelAccountRow): ChannelAccount {
  const transportStatus = [
    'connecting',
    'reconnecting',
    'connected',
    'error',
  ].includes(row.transport_status || row.status)
    ? ((row.transport_status ||
        row.status) as ChannelAccount['transport_status'])
    : 'disconnected';
  const authMode = ['bot_token', 'qr_session'].includes(row.auth_mode)
    ? (row.auth_mode as ChannelAccount['auth_mode'])
    : 'credentials';
  const authStatus = [
    'awaiting_scan',
    'authorized',
    'revoked',
    'error',
  ].includes(row.auth_status)
    ? (row.auth_status as ChannelAccount['auth_status'])
    : 'draft';
  return {
    id: row.id,
    owner_user_id: row.owner_user_id,
    provider: row.provider as ChannelProvider,
    name: row.name,
    secret_ref: row.secret_ref,
    enabled: row.enabled === 1,
    is_default: row.is_default === 1,
    is_legacy_default: row.is_legacy_default === 1,
    auth_mode: authMode,
    auth_status: authStatus,
    transport_status: transportStatus,
    status: transportStatus,
    default_workspace_jid: row.default_workspace_jid,
    last_error: row.last_error,
    connected_at: row.connected_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function createChannelAccount(input: {
  id?: string;
  owner_user_id: string;
  provider: ChannelProvider;
  name: string;
  secret_ref: string;
  enabled?: boolean;
  is_default?: boolean;
  is_legacy_default?: boolean;
  auth_mode?: ChannelAccount['auth_mode'];
  auth_status?: ChannelAccount['auth_status'];
  default_workspace_jid?: string | null;
}): ChannelAccount {
  return getDatabase().transaction(() => {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const wantsDefault = input.is_default === true;
    const existingCount = getDatabase()
      .prepare(
        'SELECT COUNT(*) AS count FROM channel_accounts WHERE provider = ?',
      )
      .get(input.provider) as { count: number };
    const isDefault = wantsDefault || existingCount.count === 0;
    if (isDefault) {
      getDatabase()
        .prepare(
          'UPDATE channel_accounts SET is_default = 0, updated_at = ? WHERE provider = ?',
        )
        .run(now, input.provider);
    }
    getDatabase()
      .prepare(
        `INSERT INTO channel_accounts (
        id, owner_user_id, provider, name, secret_ref, enabled, is_default, is_legacy_default,
        auth_mode, auth_status, transport_status, status, default_workspace_jid,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'disconnected', 'disconnected', ?, ?, ?)`,
      )
      .run(
        id,
        input.owner_user_id,
        input.provider,
        input.name.trim(),
        input.secret_ref,
        input.enabled === false ? 0 : 1,
        isDefault ? 1 : 0,
        input.is_legacy_default === true ? 1 : 0,
        input.auth_mode ?? 'credentials',
        input.auth_status ?? 'draft',
        input.default_workspace_jid ?? null,
        now,
        now,
      );
    return getChannelAccount(id)!;
  })();
}

export function getChannelAccount(id: string): ChannelAccount | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM channel_accounts WHERE id = ?')
    .get(id) as ChannelAccountRow | undefined;
  return row ? parseChannelAccountRow(row) : undefined;
}

export function getDefaultChannelAccount(
  provider: ChannelProvider,
): ChannelAccount | undefined {
  const row = getDatabase()
    .prepare(
      'SELECT * FROM channel_accounts WHERE provider = ? ORDER BY is_default DESC, created_at ASC LIMIT 1',
    )
    .get(provider) as ChannelAccountRow | undefined;
  return row ? parseChannelAccountRow(row) : undefined;
}

/** The account that owns historical unscoped JIDs, independent of UI default. */
export function getLegacyChannelAccount(
  provider: ChannelProvider,
): ChannelAccount | undefined {
  const row = getDatabase()
    .prepare(
      'SELECT * FROM channel_accounts WHERE provider = ? AND is_legacy_default = 1 ORDER BY created_at ASC LIMIT 1',
    )
    .get(provider) as ChannelAccountRow | undefined;
  return row ? parseChannelAccountRow(row) : undefined;
}

export function listChannelAccounts(): ChannelAccount[] {
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM channel_accounts ORDER BY provider, is_default DESC, created_at ASC',
    )
    .all() as ChannelAccountRow[];
  return rows.map(parseChannelAccountRow);
}

export function listEnabledChannelAccounts(): ChannelAccount[] {
  return (
    getDatabase()
      .prepare(
        'SELECT * FROM channel_accounts WHERE enabled = 1 ORDER BY provider, created_at',
      )
      .all() as ChannelAccountRow[]
  ).map(parseChannelAccountRow);
}

export function updateChannelAccount(
  id: string,
  patch: Partial<
    Pick<
      ChannelAccount,
      'name' | 'enabled' | 'is_default' | 'default_workspace_jid'
    >
  >,
): ChannelAccount | undefined {
  return getDatabase().transaction(() => {
    const current = getChannelAccount(id);
    if (!current) return undefined;
    const now = new Date().toISOString();
    if (patch.is_default === true) {
      getDatabase()
        .prepare(
          'UPDATE channel_accounts SET is_default = 0, updated_at = ? WHERE provider = ? AND id != ?',
        )
        .run(now, current.provider, id);
    }
    getDatabase()
      .prepare(
        `UPDATE channel_accounts SET
        name = ?, enabled = ?, is_default = ?,
        default_workspace_jid = ?, updated_at = ?
       WHERE id = ?`,
      )
      .run(
        patch.name?.trim() ?? current.name,
        (patch.enabled ?? current.enabled) ? 1 : 0,
        (patch.is_default ?? current.is_default) ? 1 : 0,
        patch.default_workspace_jid === undefined
          ? current.default_workspace_jid
          : patch.default_workspace_jid,
        now,
        id,
      );
    if (current.is_default && patch.is_default === false) {
      const replacement = getDatabase()
        .prepare(
          'SELECT id FROM channel_accounts WHERE provider = ? AND id != ? ORDER BY created_at ASC LIMIT 1',
        )
        .get(current.provider, id) as { id: string } | undefined;
      if (replacement) {
        getDatabase()
          .prepare(
            'UPDATE channel_accounts SET is_default = 1, updated_at = ? WHERE id = ?',
          )
          .run(now, replacement.id);
      } else {
        getDatabase()
          .prepare(
            'UPDATE channel_accounts SET is_default = 1, updated_at = ? WHERE id = ?',
          )
          .run(now, id);
      }
    }
    return getChannelAccount(id);
  })();
}

export function updateChannelAccountStatus(
  id: string,
  status: ChannelAccount['status'],
  error?: string | null,
): void {
  const now = new Date().toISOString();
  getDatabase()
    .prepare(
      `UPDATE channel_accounts SET
       transport_status = ?, status = ?, last_error = ?,
       connected_at = CASE
         WHEN ? = 'connected' THEN ?
         WHEN ? = 'reconnecting' THEN connected_at
         ELSE NULL
       END,
       updated_at = ?
     WHERE id = ?`,
    )
    .run(status, status, error ?? null, status, now, status, now, id);
}

export function updateChannelAccountAuthStatus(
  id: string,
  authStatus: ChannelAccount['auth_status'],
  error?: string | null,
): void {
  const now = new Date().toISOString();
  getDatabase()
    .prepare(
      `UPDATE channel_accounts SET auth_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
    )
    .run(authStatus, error ?? null, now, id);
}

export function countChannelAccountBindings(id: string): number {
  const row = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS count FROM (
        SELECT jid AS key FROM registered_groups WHERE channel_account_id = ?
        UNION SELECT channel_jid AS key FROM channel_mounts WHERE channel_account_id = ?
        UNION SELECT channel_jid AS key FROM agent_channel_mounts WHERE channel_account_id = ?
      )`,
    )
    .get(id, id, id) as { count: number };
  return row.count;
}

export function deleteChannelAccount(id: string): boolean {
  return getDatabase().transaction(() => {
    const current = getChannelAccount(id);
    if (!current) return false;
    const result = getDatabase()
      .prepare('DELETE FROM channel_accounts WHERE id = ?')
      .run(id);
    if (result.changes > 0 && current.is_default) {
      const replacement = getDatabase()
        .prepare(
          'SELECT id FROM channel_accounts WHERE provider = ? ORDER BY created_at ASC LIMIT 1',
        )
        .get(current.provider) as { id: string } | undefined;
      if (replacement) {
        getDatabase()
          .prepare(
            'UPDATE channel_accounts SET is_default = 1, updated_at = ? WHERE id = ?',
          )
          .run(new Date().toISOString(), replacement.id);
      }
    }
    return result.changes > 0;
  })();
}
