/**
 * 路由状态与会话领域访问器：router_state、sessions、provider 会话清理。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import { syncWorkspaceRuntimeSessionProjection } from './workspaces.js';
import path from 'path';

export function getRouterState(key: string): string | undefined {
  const row = getDatabase()
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function setRouterState(key: string, value: string): void {
  getDatabase()
    .prepare('INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)')
    .run(key, value);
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
  const stmt = getDatabase().prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  );
  getDatabase().transaction(() => {
    for (const [key, value] of entries) stmt.run(key, value);
  })();
}

/** All chat JIDs currently present, for cursor-map pruning. */
export function getAllChatJids(): string[] {
  return (
    getDatabase().prepare('SELECT jid FROM chats').all() as Array<{
      jid: string;
    }>
  ).map((row) => row.jid);
}

export function deleteRouterState(key: string): void {
  getDatabase().prepare('DELETE FROM router_state WHERE key = ?').run(key);
}

export function getRouterStateByPrefix(
  prefix: string,
): Array<{ key: string; value: string }> {
  return getDatabase()
    .prepare('SELECT key, value FROM router_state WHERE key LIKE ?')
    .all(`${prefix}%`) as Array<{ key: string; value: string }>;
}

export function getSession(
  groupFolder: string,
  agentId?: string | null,
): string | undefined {
  const effectiveAgentId = agentId || '';
  const row = getDatabase()
    .prepare(
      'SELECT session_id FROM sessions WHERE group_folder = ? AND agent_id = ?',
    )
    .get(groupFolder, effectiveAgentId) as { session_id: string } | undefined;
  return row?.session_id;
}

export function sessionChannelOwnerKey(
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
  getDatabase()
    .prepare('INSERT OR IGNORE INTO router_state (key, value) VALUES (?, ?)')
    .run(key, sourceJid);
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
  getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        `INSERT INTO sessions (group_folder, session_id, agent_id) VALUES (?, ?, ?)
       ON CONFLICT(group_folder, agent_id) DO UPDATE SET session_id = excluded.session_id`,
      )
      .run(groupFolder, sessionId, effectiveAgentId);
    if (agentIdentity) {
      getDatabase()
        .prepare(
          `UPDATE sessions
         SET agent_profile_id = ?, agent_profile_version = ?, identity_hash = ?
         WHERE group_folder = ? AND agent_id = ?`,
        )
        .run(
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
  getDatabase().transaction(() => {
    getDatabase()
      .prepare('DELETE FROM sessions WHERE group_folder = ? AND agent_id = ?')
      .run(groupFolder, effectiveAgentId);
    getDatabase()
      .prepare(
        'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
      )
      .run(groupFolder, effectiveAgentId);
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
  getDatabase()
    .prepare('DELETE FROM router_state WHERE key = ?')
    .run(sessionChannelOwnerKey(groupFolder, agentId));
}

/** Invalidate every SDK resume token associated with a workspace. */
export function deleteWorkspaceSessions(groupFolder: string): void {
  getDatabase().transaction(() => {
    getDatabase()
      .prepare('DELETE FROM sessions WHERE group_folder = ?')
      .run(groupFolder);
    getDatabase()
      .prepare('DELETE FROM workspace_runtime_sessions WHERE group_folder = ?')
      .run(groupFolder);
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
  const row = getDatabase()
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
  getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        `INSERT INTO sessions (group_folder, session_id, agent_id, provider_id)
       VALUES (?, '', ?, ?)
       ON CONFLICT(group_folder, agent_id) DO UPDATE SET provider_id = excluded.provider_id`,
      )
      .run(groupFolder, effectiveAgentId, providerId);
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
  const row = getDatabase()
    .prepare(
      `SELECT agent_profile_id, agent_profile_version, identity_hash
       FROM sessions
       WHERE group_folder = ? AND agent_id = ?`,
    )
    .get(groupFolder, effectiveAgentId) as SessionAgentIdentity | undefined;
  return row;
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
  const rows = getDatabase()
    .prepare(
      `SELECT DISTINCT group_folder FROM sessions WHERE provider_id = ?${unboundClause}`,
    )
    .all(...params) as Array<{ group_folder: string }>;
  getDatabase()
    .prepare(
      `DELETE FROM workspace_runtime_sessions WHERE provider_id = ?${unboundClause}`,
    )
    .run(...params);
  const result = getDatabase()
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
  return getDatabase().transaction(() => {
    const cleanup = deleteSessionsByProviderIdInCurrentTransaction(
      providerId,
      options,
    );
    const value = commit();
    return { value, ...cleanup };
  })();
}

export function getAllSessions(): Record<string, string> {
  const rows = getDatabase()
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
