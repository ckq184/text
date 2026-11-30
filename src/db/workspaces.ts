/**
 * 工作区领域访问器：工作区记录、运行会话投影、Agent 挂载投影与全量对账。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import {
  getRegisteredGroup,
  listChannelMountsByWorkspace,
  parseChannelMountRow,
  parseGroupRow,
  syncAllChannelMountsFromRegisteredGroups,
  ChannelMountRow,
  RegisteredGroupRow,
} from './group-registry.js';
import { getWorkspaceAgentProfileId } from './agent-profiles.js';
import { ChannelMount, RegisteredGroup } from '../types.js';
import { deleteWorkspaceMemoryData } from '../memory-store.js';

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

export function getWorkspaceJidForFolder(groupFolder: string): string | null {
  const row = getDatabase()
    .prepare(
      "SELECT jid FROM registered_groups WHERE folder = ? AND jid LIKE 'web:%' ORDER BY is_home DESC, added_at ASC LIMIT 1",
    )
    .get(groupFolder) as { jid: string } | undefined;
  return row?.jid ?? null;
}

export function syncWorkspaceFromRegisteredGroup(
  jid: string,
  group: RegisteredGroup,
): void {
  if (!jid.startsWith('web:')) return;
  const now = new Date().toISOString();
  const existing = getWorkspaceRecord(jid);
  getDatabase()
    .prepare(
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
    )
    .run(
      jid,
      group.folder,
      group.created_by ?? null,
      group.name,
      group.is_home ? 1 : 0,
      existing?.created_at ?? group.added_at ?? now,
      now,
    );
}

export function deleteWorkspaceMirror(jid: string, folder?: string): void {
  deleteWorkspaceMemoryData(jid);
  getDatabase().prepare('DELETE FROM workspaces WHERE jid = ?').run(jid);
  getDatabase()
    .prepare('DELETE FROM workspace_runtime_sessions WHERE workspace_jid = ?')
    .run(jid);
  getDatabase()
    .prepare('DELETE FROM agent_channel_mounts WHERE workspace_jid = ?')
    .run(jid);
  getDatabase()
    .prepare('DELETE FROM channel_mounts WHERE workspace_jid = ?')
    .run(jid);
  if (folder) {
    const replacementJid = getWorkspaceJidForFolder(folder);
    if (replacementJid) {
      const rows = getDatabase()
        .prepare('SELECT agent_id FROM sessions WHERE group_folder = ?')
        .all(folder) as Array<{ agent_id: string | null }>;
      for (const row of rows) {
        syncWorkspaceRuntimeSessionProjection(folder, row.agent_id ?? '');
      }
    } else {
      getDatabase()
        .prepare(
          'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
        )
        .run(folder);
    }
  }
}

export function syncWorkspaceRuntimeSessionProjection(
  groupFolder: string,
  agentId?: string | null,
): void {
  const effectiveAgentId = agentId || '';
  const row = getDatabase()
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
    getDatabase()
      .prepare(
        'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
      )
      .run(groupFolder, effectiveAgentId);
    return;
  }
  const workspaceJid = getWorkspaceJidForFolder(groupFolder);
  if (!workspaceJid) {
    getDatabase()
      .prepare(
        'DELETE FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
      )
      .run(groupFolder, effectiveAgentId);
    return;
  }
  const now = new Date().toISOString();
  const existing = getWorkspaceRuntimeSession(groupFolder, effectiveAgentId);
  getDatabase()
    .prepare(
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
    )
    .run(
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

export function syncWorkspaceRuntimeSessionsForFolder(
  groupFolder: string,
): void {
  const rows = getDatabase()
    .prepare('SELECT agent_id FROM sessions WHERE group_folder = ?')
    .all(groupFolder) as Array<{ agent_id: string | null }>;
  for (const row of rows) {
    syncWorkspaceRuntimeSessionProjection(groupFolder, row.agent_id ?? '');
  }
}

export function syncAgentChannelMountFromMount(mount: ChannelMount): void {
  const workspace = getRegisteredGroup(mount.workspace_jid);
  const agentProfileId = workspace
    ? (getWorkspaceAgentProfileId(workspace.folder) ?? null)
    : null;
  getDatabase()
    .prepare(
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
    )
    .run(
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

export function syncAgentChannelMountsForWorkspaceFolder(
  groupFolder: string,
): void {
  const rows = getDatabase()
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

export function syncAgentChannelMountsForWorkspaceJid(
  workspaceJid: string,
): void {
  for (const mount of listChannelMountsByWorkspace(workspaceJid)) {
    syncAgentChannelMountFromMount(mount);
  }
}

export function getWorkspaceRecord(jid: string): WorkspaceRecord | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM workspaces WHERE jid = ?')
    .get(jid) as Record<string, unknown> | undefined;
  return row ? parseWorkspaceRecord(row) : undefined;
}

export function listWorkspaceRecords(): WorkspaceRecord[] {
  const rows = getDatabase()
    .prepare('SELECT * FROM workspaces ORDER BY updated_at DESC')
    .all() as Array<Record<string, unknown>>;
  return rows.map(parseWorkspaceRecord);
}

export function getWorkspaceRuntimeSession(
  groupFolder: string,
  agentId?: string | null,
): WorkspaceRuntimeSessionRecord | undefined {
  const row = getDatabase()
    .prepare(
      'SELECT * FROM workspace_runtime_sessions WHERE group_folder = ? AND runtime_agent_id = ?',
    )
    .get(groupFolder, agentId || '') as Record<string, unknown> | undefined;
  return row ? parseWorkspaceRuntimeSessionRecord(row) : undefined;
}

export function listWorkspaceRuntimeSessionsByWorkspace(
  workspaceJid: string,
): WorkspaceRuntimeSessionRecord[] {
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM workspace_runtime_sessions WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as Array<Record<string, unknown>>;
  return rows.map(parseWorkspaceRuntimeSessionRecord);
}

export function listAgentChannelMountsForProfile(
  agentProfileId: string,
): AgentChannelMountRecord[] {
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM agent_channel_mounts WHERE agent_profile_id = ? ORDER BY updated_at DESC',
    )
    .all(agentProfileId) as Array<ChannelMountRow & Record<string, unknown>>;
  return rows.map(parseAgentChannelMountRecord);
}

export function listAgentChannelMountsByWorkspace(
  workspaceJid: string,
): AgentChannelMountRecord[] {
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM agent_channel_mounts WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as Array<ChannelMountRow & Record<string, unknown>>;
  return rows.map(parseAgentChannelMountRecord);
}

export function countAgentChannelMountsForProfile(
  agentProfileId: string,
): number {
  const row = getDatabase()
    .prepare(
      'SELECT COUNT(*) as count FROM agent_channel_mounts WHERE agent_profile_id = ?',
    )
    .get(agentProfileId) as { count: number };
  return row.count;
}

function syncAllWorkspacesFromRegisteredGroups(): void {
  const rows = getDatabase()
    .prepare("SELECT * FROM registered_groups WHERE jid LIKE 'web:%'")
    .all() as RegisteredGroupRow[];
  for (const row of rows) {
    syncWorkspaceFromRegisteredGroup(row.jid, parseGroupRow(row));
  }
}

function syncAllWorkspaceRuntimeSessionsFromSessions(): void {
  const rows = getDatabase()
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
export function reconcileCanonicalRuntimeProjections(): void {
  getDatabase().transaction(() => {
    const ghostWorkspaces = getDatabase()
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
    getDatabase().exec(`
      DELETE FROM workspaces
      WHERE NOT EXISTS (
        SELECT 1 FROM registered_groups rg
        WHERE rg.jid = workspaces.jid AND rg.jid LIKE 'web:%'
      )
    `);
    syncAllWorkspacesFromRegisteredGroups();
    getDatabase().exec(`
      DELETE FROM workspace_agent_profiles
      WHERE NOT EXISTS (
        SELECT 1 FROM workspaces w
        WHERE w.folder = workspace_agent_profiles.group_folder
      )
    `);

    getDatabase().exec(`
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
