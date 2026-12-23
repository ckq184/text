/**
 * 子 Agent 领域访问器：Agent 记录的 CRUD 与状态迁移。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。`deleteImContextBindingsByAgent`
 * 是 `deleteAgent` 的私有级联依赖（IM 上下文绑定），随领域一并搬入。
 * 连接由 `src/db.ts` 绑定，本模块经 `getDatabase()` 取用；`src/db.ts`
 * 是唯一对外入口。
 */

import { AgentKind, AgentStatus, SubAgent } from '../types.js';
import { getDatabase } from './connection.js';

function deleteImContextBindingsByAgent(agentId: string): void {
  getDatabase()
    .prepare('DELETE FROM im_context_bindings WHERE agent_id = ?')
    .run(agentId);
}

export function createAgent(agent: SubAgent): void {
  getDatabase()
    .prepare(
      `INSERT INTO agents (id, group_folder, chat_jid, name, prompt, status, kind, created_by, created_at, completed_at, result_summary, spawned_from_jid, source_kind, thread_id, root_message_id, title_source, last_active_at, last_im_jid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      agent.id,
      agent.group_folder,
      agent.chat_jid,
      agent.name,
      agent.prompt,
      agent.status,
      agent.kind || 'task',
      agent.created_by ?? null,
      agent.created_at,
      agent.completed_at ?? null,
      agent.result_summary ?? null,
      agent.spawned_from_jid ?? null,
      agent.source_kind ?? null,
      agent.thread_id ?? null,
      agent.root_message_id ?? null,
      agent.title_source ?? null,
      agent.last_active_at ?? null,
      agent.last_im_jid ?? null,
    );
}

export function getAgent(id: string): SubAgent | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM agents WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return undefined;
  return mapAgentRow(row);
}

export function listAgentsByJid(chatJid: string): SubAgent[] {
  const rows = getDatabase()
    .prepare('SELECT * FROM agents WHERE chat_jid = ? ORDER BY created_at DESC')
    .all(chatJid) as Array<Record<string, unknown>>;
  return rows.map(mapAgentRow);
}

export function updateAgentStatus(
  id: string,
  status: AgentStatus,
  resultSummary?: string,
): void {
  const completedAt =
    status !== 'running' && status !== 'idle' ? new Date().toISOString() : null;
  getDatabase()
    .prepare(
      'UPDATE agents SET status = ?, completed_at = ?, result_summary = ? WHERE id = ?',
    )
    .run(status, completedAt, resultSummary ?? null, id);
}

/** 把 ids 里仍在运行的任务记录收尾，返回收尾后的记录供调用方广播。 */
export function closeRunningTaskAgents(
  ids: Iterable<string>,
  chatJid: string,
  status: 'completed' | 'error',
  fallbackSummary: string,
): SubAgent[] {
  const closed: SubAgent[] = [];
  for (const id of ids) {
    const agent = getAgent(id);
    if (
      agent?.kind !== 'task' ||
      agent.chat_jid !== chatJid ||
      agent.status !== 'running'
    )
      continue;
    const summary = agent.result_summary || fallbackSummary;
    updateAgentStatus(id, status, summary);
    closed.push({ ...agent, status, result_summary: summary });
  }
  return closed;
}

export function updateAgentLastImJid(
  id: string,
  lastImJid: string | null,
): void {
  getDatabase()
    .prepare('UPDATE agents SET last_im_jid = ? WHERE id = ?')
    .run(lastImJid, id);
}

export function updateAgentInfo(
  id: string,
  name: string,
  prompt: string,
): void {
  getDatabase()
    .prepare('UPDATE agents SET name = ?, prompt = ? WHERE id = ?')
    .run(name, prompt, id);
}

export function updateAgentContextInfo(
  id: string,
  updates: Partial<
    Pick<
      SubAgent,
      | 'name'
      | 'source_kind'
      | 'thread_id'
      | 'root_message_id'
      | 'title_source'
      | 'last_active_at'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];
  if (updates.name !== undefined) {
    fields.push('name = ?');
    values.push(updates.name);
  }
  if (updates.source_kind !== undefined) {
    fields.push('source_kind = ?');
    values.push(updates.source_kind);
  }
  if (updates.thread_id !== undefined) {
    fields.push('thread_id = ?');
    values.push(updates.thread_id);
  }
  if (updates.root_message_id !== undefined) {
    fields.push('root_message_id = ?');
    values.push(updates.root_message_id);
  }
  if (updates.title_source !== undefined) {
    fields.push('title_source = ?');
    values.push(updates.title_source);
  }
  if (updates.last_active_at !== undefined) {
    fields.push('last_active_at = ?');
    values.push(updates.last_active_at);
  }
  if (fields.length === 0) return;
  values.push(id);
  getDatabase()
    .prepare(`UPDATE agents SET ${fields.join(', ')} WHERE id = ?`)
    .run(...values);
}

export function deleteCompletedAgents(beforeTimestamp: string): number {
  const result = getDatabase()
    .prepare(
      "DELETE FROM agents WHERE kind IN ('task', 'spawn') AND status IN ('completed', 'error') AND completed_at IS NOT NULL AND completed_at < ?",
    )
    .run(beforeTimestamp);
  return result.changes;
}

/**
 * Archive conversation/spawn sessions with no activity since the cutoff.
 * Rows stay resolvable (thread bindings keep pointing at them), so a new
 * message in an old topic still revives the same session; archived rows just
 * stop participating in startup recovery, which otherwise grows unboundedly.
 */
export function archiveInactiveConversationAgents(
  beforeTimestamp: string,
): number {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare(
      `UPDATE agents SET status = 'completed', completed_at = ?
       WHERE kind IN ('conversation', 'spawn') AND status IN ('running', 'idle')
         AND COALESCE(last_active_at, created_at) < ?`,
    )
    .run(now, beforeTimestamp);
  return result.changes;
}

export function getRunningTaskAgentsByChat(chatJid: string): SubAgent[] {
  const rows = getDatabase()
    .prepare(
      "SELECT * FROM agents WHERE chat_jid = ? AND kind = 'task' AND status = 'running'",
    )
    .all(chatJid) as Array<Record<string, unknown>>;
  return rows.map(mapAgentRow);
}

export function markRunningTaskAgentsAsError(chatJid: string): number {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare(
      "UPDATE agents SET status = 'error', completed_at = ? WHERE chat_jid = ? AND kind = 'task' AND status = 'running'",
    )
    .run(now, chatJid);
  return result.changes;
}

export function markAllRunningTaskAgentsAsError(
  summary = '进程重启，任务中断',
): number {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare(
      "UPDATE agents SET status = 'error', completed_at = ?, result_summary = COALESCE(result_summary, ?) WHERE kind = 'task' AND status = 'running'",
    )
    .run(now, summary);
  return result.changes;
}

/**
 * Mark stale spawn agents (idle/running) as error at startup.
 * After a process restart, spawn agents that were idle or running can never
 * resume — their in-memory task callbacks are lost. Mark them as error so
 * they don't render as "正在思考..." in the frontend.
 */
export function markStaleSpawnAgentsAsError(
  summary = '进程重启，并行任务中断',
): number {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare(
      "UPDATE agents SET status = 'error', completed_at = ?, result_summary = COALESCE(result_summary, ?) WHERE kind = 'spawn' AND status IN ('idle', 'running')",
    )
    .run(now, summary);
  return result.changes;
}

export function listActiveConversationAgents(): SubAgent[] {
  return (
    getDatabase()
      .prepare(
        "SELECT * FROM agents WHERE kind IN ('conversation', 'spawn') AND status IN ('running', 'idle')",
      )
      .all() as Record<string, unknown>[]
  ).map(mapAgentRow);
}

export function deleteAgent(id: string): void {
  getDatabase().transaction(() => {
    // A product Session can own an SDK runtime resume row and channel mounts;
    // clear all three projections together so direct DB callers cannot leave
    // routable ghosts behind.
    getDatabase()
      .prepare(
        `UPDATE registered_groups
       SET target_agent_id = NULL, binding_mode = 'single_context'
       WHERE target_agent_id = ?`,
      )
      .run(id);
    getDatabase()
      .prepare('DELETE FROM channel_mounts WHERE session_id = ?')
      .run(id);
    getDatabase()
      .prepare('DELETE FROM agent_channel_mounts WHERE session_id = ?')
      .run(id);
    getDatabase()
      .prepare(
        'DELETE FROM workspace_runtime_sessions WHERE runtime_agent_id = ?',
      )
      .run(id);
    getDatabase().prepare('DELETE FROM sessions WHERE agent_id = ?').run(id);
    deleteImContextBindingsByAgent(id);
    getDatabase().prepare('DELETE FROM agents WHERE id = ?').run(id);
  })();
}

function mapAgentRow(row: Record<string, unknown>): SubAgent {
  return {
    id: String(row.id),
    group_folder: String(row.group_folder),
    chat_jid: String(row.chat_jid),
    name: String(row.name),
    prompt: String(row.prompt),
    status: (row.status as AgentStatus) || 'running',
    kind: (row.kind as AgentKind) || 'task',
    created_by: typeof row.created_by === 'string' ? row.created_by : null,
    created_at: String(row.created_at),
    completed_at:
      typeof row.completed_at === 'string' ? row.completed_at : null,
    result_summary:
      typeof row.result_summary === 'string' ? row.result_summary : null,
    last_im_jid: typeof row.last_im_jid === 'string' ? row.last_im_jid : null,
    spawned_from_jid:
      typeof row.spawned_from_jid === 'string' ? row.spawned_from_jid : null,
    source_kind:
      typeof row.source_kind === 'string'
        ? (row.source_kind as
            | 'manual'
            | 'native_thread'
            | 'feishu_thread'
            | 'auto_im')
        : null,
    thread_id: typeof row.thread_id === 'string' ? row.thread_id : null,
    root_message_id:
      typeof row.root_message_id === 'string' ? row.root_message_id : null,
    title_source:
      typeof row.title_source === 'string'
        ? (row.title_source as
            | 'manual'
            | 'native_root'
            | 'feishu_root'
            | 'auto'
            | 'auto_pending')
        : null,
    last_active_at:
      typeof row.last_active_at === 'string' ? row.last_active_at : null,
  };
}
