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

const MESSAGE_COLUMNS = `id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me, attachments, token_usage, channel_context,
             turn_id, session_id, source_kind, finalization_reason,
             delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at`;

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
 * 翻页游标。只给 `timestamp` 是旧语义（整个时间戳跳过）；带 `id` 后按
 * (timestamp, id, chat_jid) 定位，同一时间戳跨页不丢不重。
 */
export interface MessageCursor {
  timestamp: string;
  id?: string;
  /** 合并多聊天时用于区分不同聊天里相同的 id。 */
  chatJid?: string;
}

function queryMessages(
  chatJids: string[],
  direction: 'ASC' | 'DESC',
  cursor: string | MessageCursor | undefined,
  limit: number,
): Array<NewMessage & { is_from_me: boolean }> {
  if (chatJids.length === 0) return [];
  const where = ['chat_jid = ?'];
  const params: string[] = [];
  if (cursor) {
    const { timestamp, id, chatJid } =
      typeof cursor === 'string'
        ? ({ timestamp: cursor } as MessageCursor)
        : cursor;
    const columns = ['timestamp'];
    const values = [timestamp];
    if (id) {
      columns.push('id');
      values.push(id);
      if (chatJid) {
        columns.push('chat_jid');
        values.push(chatJid);
      }
    }
    where.push(
      `(${columns.join(', ')}) ${direction === 'DESC' ? '<' : '>'} (${values.map(() => '?').join(', ')})`,
    );
    params.push(...values);
  }
  // 每个聊天单独查：沿 (chat_jid, timestamp) 索引取够 limit 即停。写成
  // chat_jid IN (...) 会读完全部历史再排序，耗时随消息量线性增长。
  const statement = getDatabase().prepare(
    `SELECT ${MESSAGE_COLUMNS}
     FROM messages
     WHERE ${where.join(' AND ')}
     ORDER BY timestamp ${direction}, id ${direction}
     LIMIT ?`,
  );
  const rows = chatJids.flatMap(
    (jid) =>
      statement.all(jid, ...params, limit) as Array<
        NewMessage & { is_from_me: number }
      >,
  );
  if (chatJids.length > 1) {
    const sign = direction === 'ASC' ? 1 : -1;
    // 二进制序，与 SQL 的 ORDER BY 和游标比较一致（不能用 localeCompare）。
    const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    rows.sort(
      (a, b) =>
        sign *
        (compare(a.timestamp, b.timestamp) ||
          compare(a.id, b.id) ||
          compare(a.chat_jid, b.chat_jid)),
    );
  }

  return rows.slice(0, limit).map((row) => normalizeMessageRow(row));
}

/**
 * Get paginated messages for a chat, cursor-based pagination.
 * Returns messages in descending timestamp order (newest first).
 */
export function getMessagesPage(
  chatJid: string,
  before?: string | MessageCursor,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  return queryMessages([chatJid], 'DESC', before, limit);
}

/**
 * Get messages after a given cursor (for polling new messages).
 * Returns in ASC order (oldest first).
 */
export function getMessagesAfter(
  chatJid: string,
  after: string | MessageCursor,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  return queryMessages([chatJid], 'ASC', after, limit);
}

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

/**
 * 多 JID 分页查询（用于主容器合并 web:main + feishu:xxx 消息）。
 */
export function getMessagesPageMulti(
  chatJids: string[],
  before?: string | MessageCursor,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  return queryMessages(chatJids, 'DESC', before, limit);
}

/**
 * 多 JID 增量查询（用于主容器轮询合并消息）。
 */
export function getMessagesAfterMulti(
  chatJids: string[],
  after: string | MessageCursor,
  limit = 50,
): Array<NewMessage & { is_from_me: boolean }> {
  return queryMessages(chatJids, 'ASC', after, limit);
}
