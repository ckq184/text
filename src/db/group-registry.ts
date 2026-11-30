/**
 * 注册群领域访问器：注册群/白名单、渠道挂载、IM 上下文绑定与 Home 组。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import {
  assignWorkspaceAgentProfile,
  getOrCreateDefaultAgentProfile,
} from './agent-profiles.js';
import {
  deleteWorkspaceMirror,
  getWorkspaceJidForFolder,
  syncAgentChannelMountFromMount,
  syncAgentChannelMountsForWorkspaceJid,
  syncWorkspaceFromRegisteredGroup,
  syncWorkspaceRuntimeSessionsForFolder,
} from './workspaces.js';
import { logger } from '../logger.js';
import {
  ChannelMount,
  ExecutionMode,
  ImContextBinding,
  RegisteredGroup,
} from '../types.js';
import { ensureChatExists } from '../db/chats.js';
import { getAgent } from '../db/sub-agents.js';
import { channelConversationJid } from '../channel-address.js';
import { getChannelFromJid } from '../channel-prefixes.js';
import { parseAudienceMode } from '../im-audience-policy.js';
import { parseContainerConfig } from '../mount-security.js';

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
export type RegisteredGroupRow = {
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
export function parseGroupRow(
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

export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = getDatabase()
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

  getDatabase().transaction(() => {
    const existing = getRegisteredGroup(jid);
    getDatabase()
      .prepare(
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
      )
      .run(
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
  const result = getDatabase()
    .prepare(
      `UPDATE registered_groups
       SET avatar_url = ?
       WHERE jid = ? AND COALESCE(avatar_url, '') <> ?`,
    )
    .run(normalized, jid, normalized);
  return result.changes > 0;
}

export function deleteRegisteredGroup(jid: string): void {
  getDatabase().transaction(() => {
    const existing = getRegisteredGroup(jid);
    deleteChannelMount(jid);
    getDatabase()
      .prepare('DELETE FROM registered_groups WHERE jid = ?')
      .run(jid);
    if (jid.startsWith('web:')) {
      getDatabase()
        .prepare(
          `UPDATE registered_groups
         SET target_main_jid = NULL, binding_mode = 'single_context'
         WHERE target_main_jid = ? OR target_main_jid = ?`,
        )
        .run(jid, existing?.folder ? `web:${existing.folder}` : jid);
      deleteWorkspaceMirror(jid, existing?.folder);
      if (existing?.folder && !getWorkspaceJidForFolder(existing.folder)) {
        getDatabase()
          .prepare(
            'DELETE FROM workspace_agent_profiles WHERE group_folder = ?',
          )
          .run(existing.folder);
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
  const rows = getDatabase()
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
  const rows = getDatabase()
    .prepare('SELECT jid FROM registered_groups WHERE folder = ?')
    .all(folder) as Array<{ jid: string }>;
  return rows.map((r) => r.jid);
}

/** Check if any registered group uses container execution mode (efficient targeted query). */
export function hasContainerModeGroups(): boolean {
  const row = getDatabase()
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
  const affectedGroups = getDatabase()
    .prepare(
      `SELECT jid, folder
       FROM registered_groups
       WHERE folder IN (${folderQuery})
         AND COALESCE(execution_mode, 'container') <> 'host'
       ORDER BY jid`,
    )
    .all(...params) as Array<{ jid: string; folder: string }>;
  const affectedTasks = getDatabase()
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

  getDatabase()
    .prepare(
      `UPDATE registered_groups
     SET execution_mode = 'host'
     WHERE folder IN (${folderQuery})
       AND COALESCE(execution_mode, 'container') <> 'host'`,
    )
    .run(...params);

  if (migratedTaskIds.length > 0) {
    getDatabase()
      .prepare(
        `UPDATE scheduled_tasks
       SET execution_mode = 'host',
           revision = revision + 1,
           updated_at = ?
       WHERE group_folder IN (${folderQuery})
         AND COALESCE(execution_mode, 'container') <> 'host'`,
      )
      .run(new Date().toISOString(), ...params);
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
  return getDatabase()
    .transaction(
      (): AdminHostOnlyMigrationResult =>
        forceRuntimesToHostForFolderQuery(
          'SELECT DISTINCT folder FROM registered_groups',
        ),
    )
    .immediate();
}

export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = getDatabase()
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
  const rows = getDatabase()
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
  const rows = getDatabase()
    .prepare('SELECT * FROM registered_groups WHERE target_main_jid = ?')
    .all(webJid) as RegisteredGroupRow[];
  return rows.map((row) => ({ jid: row.jid, group: parseGroupRow(row) }));
}

export type ChannelMountRow = {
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

export function parseChannelMountRow(row: ChannelMountRow): ChannelMount {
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
  const exists = getDatabase()
    .prepare('SELECT 1 FROM registered_groups WHERE jid = ?')
    .get(targetMainJid);
  if (exists) return targetMainJid;
  if (!targetMainJid.startsWith('web:')) return null;
  const folder = targetMainJid.slice(4);
  const row = getDatabase()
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
  return getDatabase().transaction(() => {
    const now = new Date().toISOString();
    const existing = getChannelMount(mount.channel_jid);
    const createdAt = mount.created_at ?? existing?.created_at ?? now;
    const updatedAt = mount.updated_at ?? now;
    getDatabase()
      .prepare(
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
      )
      .run(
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
  if (!getDatabase()) return;
  try {
    getDatabase().transaction(() => {
      getDatabase()
        .prepare('DELETE FROM channel_mounts WHERE channel_jid = ?')
        .run(channelJid);
      getDatabase()
        .prepare('DELETE FROM agent_channel_mounts WHERE channel_jid = ?')
        .run(channelJid);
    })();
  } catch {
    // Startup can call legacy group deletion paths before a pre-v42 DB has
    // created channel_mounts. The next init pass will create and backfill it.
  }
}

export function getChannelMount(channelJid: string): ChannelMount | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM channel_mounts WHERE channel_jid = ?')
    .get(channelJid) as ChannelMountRow | undefined;
  return row ? parseChannelMountRow(row) : undefined;
}

export function listChannelMountsByWorkspace(
  workspaceJid: string,
): ChannelMount[] {
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM channel_mounts WHERE workspace_jid = ? ORDER BY updated_at DESC',
    )
    .all(workspaceJid) as ChannelMountRow[];
  return rows.map(parseChannelMountRow);
}

export function listChannelMountsBySession(sessionId: string): ChannelMount[] {
  const rows = getDatabase()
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

export function syncAllChannelMountsFromRegisteredGroups(): void {
  getDatabase().prepare('DELETE FROM channel_mounts').run();
  getDatabase().prepare('DELETE FROM agent_channel_mounts').run();
  const rows = getDatabase()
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
  const row = getDatabase()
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
  const row = getDatabase()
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
  getDatabase()
    .prepare(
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
    )
    .run(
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
  const rows = getDatabase()
    .prepare(
      'SELECT * FROM im_context_bindings WHERE workspace_jid = ? ORDER BY last_active_at DESC, created_at DESC',
    )
    .all(workspaceJid) as Record<string, unknown>[];
  return rows.map(mapImContextBindingRow);
}

export function listImContextBindingsByAgent(
  agentId: string,
): ImContextBinding[] {
  const rows = getDatabase()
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
  getDatabase()
    .prepare(
      'UPDATE im_context_bindings SET last_active_at = ?, updated_at = ? WHERE source_jid = ? AND context_type = ? AND context_id = ?',
    )
    .run(lastActiveAt, lastActiveAt, sourceJid, contextType, contextId);
}

/**
 * The unique Home workspace (is_home = 1). A Web JID wins over any other row
 * carrying the flag, and the oldest row breaks ties, so the result is stable
 * on databases that still hold more than one Home.
 */
export function getHomeGroup():
  | (RegisteredGroup & { jid: string })
  | undefined {
  const row = getDatabase()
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
  const tx = getDatabase().transaction(() => {
    const conversationJid = channelConversationJid(jid);
    const replyAgents = getDatabase()
      .prepare(
        'SELECT id, last_im_jid FROM agents WHERE last_im_jid IS NOT NULL',
      )
      .all() as Array<{ id: string; last_im_jid: string }>;
    const clearLastImJid = getDatabase().prepare(
      'UPDATE agents SET last_im_jid = NULL WHERE id = ?',
    );
    for (const agent of replyAgents) {
      if (channelConversationJid(agent.last_im_jid) === conversationJid) {
        clearLastImJid.run(agent.id);
      }
    }
    getDatabase()
      .prepare('DELETE FROM channel_mounts WHERE channel_jid = ?')
      .run(jid);
    getDatabase()
      .prepare('DELETE FROM agent_channel_mounts WHERE channel_jid = ?')
      .run(jid);
    getDatabase()
      .prepare('DELETE FROM registered_groups WHERE jid = ?')
      .run(jid);
    getDatabase().prepare('DELETE FROM messages WHERE chat_jid = ?').run(jid);
    getDatabase().prepare('DELETE FROM chats WHERE jid = ?').run(jid);
    getDatabase()
      .prepare('DELETE FROM user_pinned_groups WHERE jid = ?')
      .run(jid);
    getDatabase()
      .prepare('DELETE FROM im_context_bindings WHERE source_jid = ?')
      .run(jid);
    // Feishu thread agents (source_kind='feishu_thread') and other chat-scoped
    // agents reference this jid via agents.chat_jid — without this, deleting
    // an IM group leaves orphan agent rows visible in the agents list.
    getDatabase()
      .prepare(
        `DELETE FROM workspace_runtime_sessions
       WHERE runtime_agent_id IN (SELECT id FROM agents WHERE chat_jid = ?)`,
      )
      .run(jid);
    getDatabase()
      .prepare(
        `DELETE FROM sessions
       WHERE agent_id IN (SELECT id FROM agents WHERE chat_jid = ?)`,
      )
      .run(jid);
    getDatabase().prepare('DELETE FROM agents WHERE chat_jid = ?').run(jid);
    getDatabase()
      .prepare(
        'UPDATE scheduled_tasks SET workspace_jid = NULL, workspace_folder = NULL WHERE workspace_jid = ?',
      )
      .run(jid);
  });
  tx();
}
