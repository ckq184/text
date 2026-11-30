/**
 * Web 读取领域访问器：用户置顶、消息分页/增量/预览。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import { NewMessage } from '../types.js';
import { normalizeMessageRow } from '../db/chats.js';
import { toUtf8String } from '../db/shared.js';

/**
 * All pinned workspaces. `user_pinned_groups.user_id` is still written (the
 * table key is user + jid) but pins are no longer filtered by it.
 */
export function getPinnedGroups(): Record<string, string> {
  const rows = getDatabase()
    .prepare('SELECT jid, pinned_at FROM user_pinned_groups')
    .all() as Array<{ jid: string; pinned_at: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) result[row.jid] = row.pinned_at;
  return result;
}

export function pinGroup(userId: string, jid: string): string {
  const pinned_at = new Date().toISOString();
  getDatabase()
    .prepare(
      'INSERT OR REPLACE INTO user_pinned_groups (user_id, jid, pinned_at) VALUES (?, ?, ?)',
    )
    .run(userId, jid, pinned_at);
  return pinned_at;
}

export function unpinGroup(jid: string): void {
  getDatabase()
    .prepare('DELETE FROM user_pinned_groups WHERE jid = ?')
    .run(jid);
}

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
  const rows = getDatabase()
    .prepare(sql)
    .all(...params) as Array<NewMessage & { is_from_me: number }>;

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
  const rows = getDatabase()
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
  const rows = getDatabase()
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
  const rows = getDatabase()
    .prepare(sql)
    .all(...params) as Array<NewMessage & { is_from_me: number }>;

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
  const rows = getDatabase()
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
