/**
 * 工作区重建与删除领域访问器：rebuildWorkspacePersistentState / deleteGroupData。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import { AgentProfile, RegisteredGroup } from '../types.js';
import { ensureChatExists } from '../db/chats.js';
import { sessionChannelOwnerKey } from '../db/sessions.js';
import { setRegisteredGroup } from '../db/group-registry.js';
import {
  deleteWorkspaceMemoryData,
  resetWorkspaceMemoryData,
} from '../memory-store.js';
import { CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY } from '../owner-profile-store.js';

/**
 * Clear all knowledge owned by a retained workspace during a content rebuild.
 * The generic Memory lineage and the hidden Home Owner Profile lifecycle are
 * reset atomically, while the workspace identity/configuration remains intact.
 */
function resetWorkspaceKnowledgeForRebuild(workspaceJid: string): void {
  getDatabase().transaction(() => {
    const workspace = getDatabase()
      .prepare('SELECT is_home FROM workspaces WHERE jid = ?')
      .get(workspaceJid) as { is_home: number } | undefined;
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceJid}`);
    }

    resetWorkspaceMemoryData(workspaceJid);
    getDatabase()
      .prepare(
        `DELETE FROM workspace_onboarding_states
       WHERE workspace_jid = ? AND flow_key = ?`,
      )
      .run(workspaceJid, CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY);

    if (workspace.is_home === 1) {
      const at = new Date().toISOString();
      getDatabase()
        .prepare(
          `INSERT INTO workspace_onboarding_states (
          workspace_jid, flow_key, state, revision, lease_owner, lease_token,
          lease_expires_at, first_wake_at, completed_at, skipped_at,
          created_at, updated_at
        ) VALUES (?, ?, 'pending', 0, NULL, 0, NULL, NULL, NULL, NULL, ?, ?)`,
        )
        .run(workspaceJid, CKQCLAW_OWNER_INTRODUCTION_FLOW_KEY, at, at);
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
  return getDatabase()
    .transaction((): WorkspaceRebuildPersistentStateResult => {
      const workspaceJids = [...new Set(input.workspaceJids)];
      const siblingJids = [...new Set(input.siblingJids)];
      for (const workspaceJid of workspaceJids) {
        const workspace = getDatabase()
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
        getDatabase()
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
        getDatabase()
          .prepare(
            `SELECT id FROM scheduled_tasks
             WHERE group_folder = ? AND deleted_at IS NULL
             ORDER BY id`,
          )
          .all(input.groupFolder) as Array<{ id: string }>
      ).map((row) => row.id);
      if (recycledTaskIds.length > 0) {
        const now = new Date().toISOString();
        getDatabase()
          .prepare(
            `UPDATE task_run_logs
           SET status = 'error',
               error = COALESCE(error, 'Workspace rebuilt while task was running')
           WHERE status = 'running'
             AND task_id IN (
               SELECT id FROM scheduled_tasks
               WHERE group_folder = ? AND deleted_at IS NULL
             )`,
          )
          .run(input.groupFolder);
        getDatabase()
          .prepare(
            `UPDATE scheduled_tasks
           SET deleted_at = ?, status = 'paused', next_run = NULL,
               workspace_jid = NULL, workspace_folder = NULL,
               revision = revision + 1, updated_at = ?
           WHERE group_folder = ? AND deleted_at IS NULL`,
          )
          .run(now, now, input.groupFolder);
      }

      const agents = getDatabase()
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

      getDatabase()
        .prepare('DELETE FROM sessions WHERE group_folder = ?')
        .run(input.groupFolder);
      getDatabase()
        .prepare(
          'DELETE FROM workspace_runtime_sessions WHERE group_folder = ?',
        )
        .run(input.groupFolder);
      getDatabase()
        .prepare('DELETE FROM router_state WHERE key = ?')
        .run(sessionChannelOwnerKey(input.groupFolder));
      for (const agentId of deletedAgentIds) {
        getDatabase()
          .prepare('DELETE FROM router_state WHERE key = ?')
          .run(sessionChannelOwnerKey(input.groupFolder, agentId));
      }

      for (const workspaceJid of workspaceJids) {
        resetWorkspaceKnowledgeForRebuild(workspaceJid);
        getDatabase()
          .prepare('DELETE FROM im_context_bindings WHERE workspace_jid = ?')
          .run(workspaceJid);
      }

      for (const siblingJid of siblingJids) {
        getDatabase()
          .prepare('DELETE FROM messages WHERE chat_jid = ?')
          .run(siblingJid);
        getDatabase()
          .prepare('DELETE FROM chats WHERE jid = ?')
          .run(siblingJid);
      }
      for (const agent of agents) {
        const virtualJid = `${agent.chat_jid}#agent:${agent.id}`;
        getDatabase()
          .prepare('DELETE FROM messages WHERE chat_jid = ?')
          .run(virtualJid);
        getDatabase()
          .prepare('DELETE FROM chats WHERE jid = ?')
          .run(virtualJid);
      }

      if (deletedAgentIds.length > 0) {
        const placeholders = deletedAgentIds.map(() => '?').join(', ');
        getDatabase()
          .prepare(
            `UPDATE registered_groups
           SET target_agent_id = NULL, binding_mode = 'single_context'
           WHERE target_agent_id IN (${placeholders})`,
          )
          .run(...deletedAgentIds);
        getDatabase()
          .prepare(
            `DELETE FROM channel_mounts
           WHERE session_id IN (${placeholders})`,
          )
          .run(...deletedAgentIds);
        getDatabase()
          .prepare(
            `DELETE FROM agent_channel_mounts
           WHERE session_id IN (${placeholders})`,
          )
          .run(...deletedAgentIds);
        getDatabase()
          .prepare(
            `DELETE FROM im_context_bindings
           WHERE agent_id IN (${placeholders})`,
          )
          .run(...deletedAgentIds);
      }
      getDatabase()
        .prepare('DELETE FROM agents WHERE group_folder = ?')
        .run(input.groupFolder);

      for (const siblingJid of siblingJids) {
        ensureChatExists(siblingJid);
      }
      return { deletedAgentIds, recycledTaskIds };
    })
    .immediate();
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
  const tx = getDatabase().transaction(() => {
    const legacyMainJid = `web:${folder}`;
    for (const update of options.channelUpdates ?? []) {
      setRegisteredGroup(update.jid, update.group);
    }
    getDatabase()
      .prepare(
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
      )
      .run(jid, new Date().toISOString(), jid, legacyMainJid);
    getDatabase()
      .prepare(
        `UPDATE registered_groups
       SET target_main_jid = NULL, binding_mode = 'single_context'
       WHERE target_main_jid = ? OR target_main_jid = ?`,
      )
      .run(jid, legacyMainJid);
    getDatabase()
      .prepare(
        `UPDATE registered_groups
       SET target_agent_id = NULL, binding_mode = 'single_context'
       WHERE target_agent_id IN (
         SELECT id FROM agents WHERE group_folder = ? OR chat_jid = ?
       )`,
      )
      .run(folder, jid);
    getDatabase()
      .prepare('DELETE FROM channel_mounts WHERE workspace_jid = ?')
      .run(jid);
    getDatabase()
      .prepare('DELETE FROM agent_channel_mounts WHERE workspace_jid = ?')
      .run(jid);
    getDatabase()
      .prepare('DELETE FROM im_context_bindings WHERE workspace_jid = ?')
      .run(jid);
    // 1. 删除定时任务运行日志 + 定时任务
    getDatabase()
      .prepare(
        'DELETE FROM task_runs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE group_folder = ?)',
      )
      .run(folder);
    getDatabase()
      .prepare(
        'DELETE FROM task_run_logs WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE group_folder = ?)',
      )
      .run(folder);
    getDatabase()
      .prepare('DELETE FROM scheduled_tasks WHERE group_folder = ?')
      .run(folder);
    // 2. 删除 workspace -> AgentProfile 归属映射
    getDatabase()
      .prepare('DELETE FROM workspace_agent_profiles WHERE group_folder = ?')
      .run(folder);
    // 3b. 删除 canonical workspace/session 镜像
    deleteWorkspaceMemoryData(jid);
    getDatabase().prepare('DELETE FROM workspaces WHERE jid = ?').run(jid);
    getDatabase()
      .prepare('DELETE FROM workspace_runtime_sessions WHERE group_folder = ?')
      .run(folder);
    // 4. 删除注册信息
    getDatabase()
      .prepare('DELETE FROM registered_groups WHERE jid = ?')
      .run(jid);
    // 5. 删除会话与 workspace-owned agents
    getDatabase()
      .prepare('DELETE FROM sessions WHERE group_folder = ?')
      .run(folder);
    getDatabase()
      .prepare('DELETE FROM agents WHERE group_folder = ? OR chat_jid = ?')
      .run(folder, jid);
    // 6. 删除聊天记录
    getDatabase().prepare('DELETE FROM messages WHERE chat_jid = ?').run(jid);
    getDatabase()
      .prepare('DELETE FROM messages WHERE chat_jid LIKE ?')
      .run(`${jid}#agent:%`);
    getDatabase().prepare('DELETE FROM chats WHERE jid = ?').run(jid);
    getDatabase()
      .prepare('DELETE FROM chats WHERE jid LIKE ?')
      .run(`${jid}#agent:%`);
    // 7. 删除 pin 记录
    getDatabase()
      .prepare('DELETE FROM user_pinned_groups WHERE jid = ?')
      .run(jid);
    // 8. 清除定时任务的工作区关联（任务本身不删，只断开绑定）
    getDatabase()
      .prepare(
        'UPDATE scheduled_tasks SET workspace_jid = NULL, workspace_folder = NULL WHERE workspace_jid = ?',
      )
      .run(jid);
  });
  tx();
}
