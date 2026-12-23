/**
 * 聊天与消息领域访问器：聊天元数据、消息读写、追问队列、消息删除/查询。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。本模块不打开连接：连接由
 * `src/db.ts` 在 `initDatabase()` 中经 `bindDatabase()` 注入，本模块经
 * `getDatabase()` 取用。`src/db.ts` 是唯一对外入口，生产代码不得直接
 * 导入本模块。
 */

import {
  ChannelTurnContext,
  MessageFinalizationReason,
  FollowUpMode,
  FollowUpStatus,
  QueuedFollowUp,
  NewMessage,
  MessageCursor,
  MessageSourceKind,
} from '../types.js';
import { toUtf8String } from '../db/shared.js';
import { getDatabase } from './connection.js';

/**
 * 本领域用到的预编译语句缓存（THESIS-33 从 db.ts 原样搬出；SQL 未改）。
 * `closeDatabase()` 调 `resetChatStatementCaches()`，避免重开库后复用旧语句。
 */
let _stmts: {
  storeMessageSelect: any;
  storeMessageInsert: any;
  updateTokenUsageById: any;
  updateTokenUsageLatest: any;
  getMessagesSince: any;
} | null = null;

const _newMsgStmtCache = new Map<number, any>();

function stmts() {
  if (!_stmts) {
    _stmts = {
      storeMessageSelect: getDatabase().prepare(
        `SELECT id FROM messages
         WHERE chat_jid = ? AND turn_id = ?
           AND source_kind IN ('sdk_final','truncation_continue','scheduled_task_result')
         ORDER BY timestamp DESC LIMIT 1`,
      ),
      storeMessageInsert: getDatabase().prepare(
        `INSERT OR REPLACE INTO messages (
          id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me,
          attachments, token_usage, channel_context, turn_id, session_id, source_kind, finalization_reason, task_id,
          delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      updateTokenUsageById: getDatabase().prepare(
        `UPDATE messages SET token_usage = ? WHERE id = ? AND chat_jid = ?`,
      ),
      updateTokenUsageLatest: getDatabase().prepare(
        `UPDATE messages SET token_usage = ?
         WHERE rowid = (
           SELECT rowid FROM messages
           WHERE chat_jid = ? AND is_from_me = 1 AND token_usage IS NULL
             AND COALESCE(source_kind, 'legacy') != 'sdk_send_message'
           ORDER BY timestamp DESC LIMIT 1
         )`,
      ),
      getMessagesSince: getDatabase().prepare(
        `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, attachments, channel_context, source_kind, task_id,
                delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
         FROM messages
         WHERE chat_jid = ? AND (timestamp > ? OR (timestamp = ? AND id > ?)) AND is_from_me = 0
           AND COALESCE(delivery_status, '') NOT IN ('queued', 'promoting', 'cancelled')
         ORDER BY timestamp ASC, id ASC`,
      ),
    };
  }
  return _stmts;
}

function getNewMessagesStmt(jidCount: number): any {
  let s = _newMsgStmtCache.get(jidCount);
  if (!s) {
    const placeholders = Array(jidCount).fill('?').join(',');
    s = getDatabase().prepare(
      `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, attachments, channel_context, source_kind, task_id,
              delivery_mode, delivery_status, delivery_run_id, delivery_priority, delivery_updated_at
       FROM messages
       WHERE (timestamp > ? OR (timestamp = ? AND id > ?))
         AND chat_jid IN (${placeholders})
         AND is_from_me = 0
         AND COALESCE(source_kind, '') NOT IN ('user_command', 'scheduled_task_prompt')
         AND COALESCE(delivery_status, '') NOT IN ('queued', 'promoting', 'cancelled')
       ORDER BY timestamp ASC, id ASC`,
    );
    // Cap cache size to avoid unbounded growth in deployments where the
    // distinct jidCount values shift over time. better-sqlite3 does not
    // explicitly require finalization for prepared statements (it relies on
    // GC), so dropping the reference is safe. 64 entries covers any plausible
    // workload (the cache key is # of jids polled in one batch, normally 1..32).
    if (_newMsgStmtCache.size >= 64) {
      const firstKey = _newMsgStmtCache.keys().next().value as
        | number
        | undefined;
      if (firstKey !== undefined) _newMsgStmtCache.delete(firstKey);
    }
    _newMsgStmtCache.set(jidCount, s);
  } else {
    // touch — LRU: re-insert to move to end (Map preserves insertion order).
    _newMsgStmtCache.delete(jidCount);
    _newMsgStmtCache.set(jidCount, s);
  }
  return s;
}

const FOLLOW_UP_SELECT = `
  SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp,
         attachments, channel_context, delivery_mode, delivery_status, delivery_run_id,
         delivery_priority
  FROM messages
`;

/** `closeDatabase()` 调用：清空本领域语句缓存。 */
export function resetChatStatementCaches(): void {
  _stmts = null;
  _newMsgStmtCache.clear();
}

interface StoredMessageMeta {
  turnId?: string | null;
  sessionId?: string | null;
  sourceKind?: MessageSourceKind | null;
  finalizationReason?: MessageFinalizationReason | null;
  deliveryMode?: FollowUpMode | null;
  deliveryStatus?: FollowUpStatus | null;
  deliveryRunId?: string | null;
  deliveryPriority?: number | null;
  deliveryUpdatedAt?: string | null;
  taskId?: string | null;
}

/**
 * Store chat metadata only (no message content).
 * Used for all chats to enable group discovery without storing sensitive content.
 */
export function storeChatMetadata(
  chatJid: string,
  timestamp: string,
  name?: string,
): void {
  if (name) {
    // Update with name, preserving existing timestamp if newer
    getDatabase()
      .prepare(
        `
      INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time)
    `,
      )
      .run(chatJid, name, timestamp);
  } else {
    // Update timestamp only, preserve existing name if any
    getDatabase()
      .prepare(
        `
      INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time)
    `,
      )
      .run(chatJid, chatJid, timestamp);
  }
}

/**
 * Update chat name without changing timestamp for existing chats.
 * New chats get the current time as their initial timestamp.
 * Used during group metadata sync.
 */
export function updateChatName(chatJid: string, name: string): void {
  getDatabase()
    .prepare(
      `
    INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET name = excluded.name
  `,
    )
    .run(chatJid, name, new Date().toISOString());
}

interface ChatInfo {
  jid: string;
  name: string;
  last_message_time: string;
}

/**
 * Get all known chats, ordered by most recent activity.
 */
export function getAllChats(): ChatInfo[] {
  return getDatabase()
    .prepare(
      `
    SELECT jid, name, last_message_time
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

/**
 * Get timestamp of last group metadata sync.
 */
export function getLastGroupSync(): string | null {
  // Store sync time in a special chat entry
  const row = getDatabase()
    .prepare(`SELECT last_message_time FROM chats WHERE jid = '__group_sync__'`)
    .get() as { last_message_time: string } | undefined;
  return row?.last_message_time || null;
}

/**
 * Record that group metadata was synced.
 */
export function setLastGroupSync(): void {
  const now = new Date().toISOString();
  getDatabase()
    .prepare(
      `INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES ('__group_sync__', '__group_sync__', ?)`,
    )
    .run(now);
}

/** Normalize a raw message row from sqlite: decode content + boolify is_from_me.
 *  The is_from_me overload must come first — TS overload resolution stops at
 *  the first match and `NewMessage & { is_from_me: number }` is a subtype of
 *  `NewMessage`. */
type RawMessageRow = Omit<NewMessage, 'channel_context'> & {
  channel_context?: unknown;
  is_from_me?: number;
};

export function parseChannelTurnContext(
  value: unknown,
): ChannelTurnContext | undefined {
  if (!value) return undefined;
  if (typeof value === 'object') return value as ChannelTurnContext;
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object'
      ? (parsed as ChannelTurnContext)
      : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeMessageRow(
  row: RawMessageRow & { is_from_me: number },
): NewMessage & { is_from_me: boolean };

export function normalizeMessageRow(row: RawMessageRow): NewMessage;

export function normalizeMessageRow(
  row: RawMessageRow,
): NewMessage & { is_from_me?: boolean } {
  const { is_from_me, content, channel_context, ...rest } = row;
  const parsedChannelContext = parseChannelTurnContext(channel_context);
  const out: NewMessage & { is_from_me?: boolean } = {
    ...rest,
    content: toUtf8String(content),
    ...(parsedChannelContext ? { channel_context: parsedChannelContext } : {}),
  };
  if (typeof is_from_me === 'number') {
    out.is_from_me = is_from_me === 1;
  }
  return out;
}

/**
 * Ensure a chat row exists in the chats table (avoids FK violation on messages insert).
 */
export function ensureChatExists(chatJid: string): void {
  getDatabase()
    .prepare(
      `INSERT OR IGNORE INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)`,
    )
    .run(chatJid, chatJid, new Date().toISOString());
}

/**
 * Store a message with full content (channel-agnostic).
 * Only call this for registered groups where message history is needed.
 */
export function storeMessageDirect(
  msgId: string,
  chatJid: string,
  sender: string,
  senderName: string,
  content: string,
  timestamp: string,
  isFromMe: boolean,
  opts?: {
    attachments?: string;
    tokenUsage?: string;
    sourceJid?: string;
    channelContext?: ChannelTurnContext;
    meta?: StoredMessageMeta;
  },
): string {
  const { attachments, tokenUsage, sourceJid, channelContext, meta } =
    opts ?? {};
  // SDK/continuation/scheduled terminals share one logical final-answer row.
  // A scheduled terminal must upgrade an earlier held sdk_final checkpoint,
  // while replay of scheduled_task_result must remain idempotent.
  const existingFinalRow =
    (meta?.sourceKind === 'sdk_final' ||
      meta?.sourceKind === 'truncation_continue' ||
      meta?.sourceKind === 'scheduled_task_result') &&
    meta.turnId
      ? (stmts().storeMessageSelect.get(chatJid, meta.turnId) as
          | { id: string }
          | undefined)
      : undefined;
  const effectiveMsgId = existingFinalRow?.id || msgId;
  stmts().storeMessageInsert.run(
    effectiveMsgId,
    chatJid,
    sourceJid ?? chatJid,
    sender,
    senderName,
    toUtf8String(content, 'messages.content'),
    timestamp,
    isFromMe ? 1 : 0,
    attachments ?? null,
    tokenUsage ?? null,
    channelContext ? JSON.stringify(channelContext) : null,
    meta?.turnId ?? null,
    meta?.sessionId ?? null,
    meta?.sourceKind ?? null,
    meta?.finalizationReason ?? null,
    meta?.taskId ?? null,
    meta?.deliveryMode ?? null,
    meta?.deliveryStatus ?? null,
    meta?.deliveryRunId ?? null,
    meta?.deliveryPriority ?? 0,
    meta?.deliveryUpdatedAt ?? null,
  );
  return effectiveMsgId;
}

/** Return the sanitized provider context bound to one exact persisted turn. */
export function getMessageChannelTurnContext(
  chatJid: string,
  messageId: string,
): ChannelTurnContext | null {
  const row = getDatabase()
    .prepare(
      `SELECT channel_context FROM messages
       WHERE id = ? AND chat_jid = ? LIMIT 1`,
    )
    .get(messageId, chatJid) as { channel_context?: unknown } | undefined;
  return parseChannelTurnContext(row?.channel_context) ?? null;
}

function normalizeQueuedFollowUpRow(
  row: Record<string, unknown>,
): QueuedFollowUp {
  return {
    id: String(row.id),
    chat_jid: String(row.chat_jid),
    source_jid: row.source_jid ? String(row.source_jid) : undefined,
    sender: String(row.sender ?? ''),
    sender_name: String(row.sender_name ?? ''),
    content: toUtf8String(row.content, 'messages.content'),
    timestamp: String(row.timestamp),
    attachments: row.attachments ? String(row.attachments) : undefined,
    channel_context: parseChannelTurnContext(row.channel_context),
    delivery_mode: (row.delivery_mode === 'steer'
      ? 'steer'
      : 'queue') as FollowUpMode,
    delivery_status:
      row.delivery_status === 'promoting' ? 'promoting' : 'queued',
    delivery_run_id: row.delivery_run_id ? String(row.delivery_run_id) : null,
    delivery_priority: Number(row.delivery_priority ?? 0),
  };
}

export function setMessageFollowUp(
  chatJid: string,
  messageId: string,
  input: {
    mode: FollowUpMode;
    status: FollowUpStatus;
    runId?: string | null;
    priority?: number;
  },
): boolean {
  const result = getDatabase()
    .prepare(
      `UPDATE messages
       SET delivery_mode = ?, delivery_status = ?, delivery_run_id = ?,
           delivery_priority = ?, delivery_updated_at = ?
       WHERE chat_jid = ? AND id = ? AND is_from_me = 0`,
    )
    .run(
      input.mode,
      input.status,
      input.runId ?? null,
      input.priority ?? 0,
      new Date().toISOString(),
      chatJid,
      messageId,
    );
  return result.changes === 1;
}

export function listQueuedFollowUps(chatJid: string): QueuedFollowUp[] {
  const rows = getDatabase()
    .prepare(
      `${FOLLOW_UP_SELECT}
       WHERE chat_jid = ? AND delivery_status IN ('queued', 'promoting')
       ORDER BY delivery_priority ASC, timestamp ASC, id ASC`,
    )
    .all(chatJid) as Array<Record<string, unknown>>;
  return rows.map(normalizeQueuedFollowUpRow);
}

export function getQueuedFollowUp(
  chatJid: string,
  messageId: string,
): QueuedFollowUp | null {
  const row = getDatabase()
    .prepare(
      `${FOLLOW_UP_SELECT}
       WHERE chat_jid = ? AND id = ?
         AND delivery_status IN ('queued', 'promoting')
       LIMIT 1`,
    )
    .get(chatJid, messageId) as Record<string, unknown> | undefined;
  return row ? normalizeQueuedFollowUpRow(row) : null;
}

/** Delivery status of one follow-up message, whatever its state. */
export function getFollowUpDeliveryStatus(
  chatJid: string,
  messageId: string,
): FollowUpStatus | null {
  const row = getDatabase()
    .prepare(
      `SELECT delivery_status FROM messages WHERE chat_jid = ? AND id = ? LIMIT 1`,
    )
    .get(chatJid, messageId) as
    | { delivery_status: FollowUpStatus | null }
    | undefined;
  return row?.delivery_status ?? null;
}

export function getQueuedFollowUpChatJids(): string[] {
  const rows = getDatabase()
    .prepare(
      `SELECT DISTINCT chat_jid FROM messages
       WHERE delivery_status IN ('queued', 'promoting')
       ORDER BY chat_jid`,
    )
    .all() as Array<{ chat_jid: string }>;
  return rows.map((row) => row.chat_jid);
}

/**
 * Move a queued message to the front as an explicit steer request.
 *
 * Steering is deliberately represented as a durable queued row until the
 * active SDK query has acknowledged its interrupt.  This avoids injecting the
 * message as a weak `queued_command` attachment into the turn being stopped,
 * and also makes the hand-off recoverable if the host or runner exits between
 * the interrupt request and the next query.
 */
export function prioritizeQueuedFollowUp(
  chatJid: string,
  messageId: string,
  runId: string,
): QueuedFollowUp | null {
  const select = getDatabase().prepare(
    `${FOLLOW_UP_SELECT}
     WHERE chat_jid = ? AND id = ? AND delivery_status = 'queued'
     LIMIT 1`,
  );
  const selectMinPriority = getDatabase().prepare(
    `SELECT MIN(delivery_priority) AS min_priority
     FROM messages
     WHERE chat_jid = ? AND delivery_status IN ('queued', 'promoting')`,
  );
  const update = getDatabase().prepare(
    `UPDATE messages
     SET delivery_mode = 'steer', delivery_run_id = ?,
         delivery_priority = ?, delivery_updated_at = ?
     WHERE chat_jid = ? AND id = ? AND delivery_status = 'queued'`,
  );
  return getDatabase().transaction(() => {
    const current = select.get(chatJid, messageId) as
      | Record<string, unknown>
      | undefined;
    if (!current) return null;
    const priorityRow = selectMinPriority.get(chatJid) as
      | { min_priority?: number | null }
      | undefined;
    const minPriority = Number(priorityRow?.min_priority ?? 0);
    const priority = Math.max(Number.MIN_SAFE_INTEGER, minPriority - 1);
    const result = update.run(
      runId,
      priority,
      new Date().toISOString(),
      chatJid,
      messageId,
    );
    if (result.changes !== 1) return null;
    const updated = select.get(chatJid, messageId) as
      | Record<string, unknown>
      | undefined;
    return updated ? normalizeQueuedFollowUpRow(updated) : null;
  })();
}

/** Update the text of a message that is still waiting in the normal queue. */
export function updateQueuedFollowUpContent(
  chatJid: string,
  messageId: string,
  content: string,
): QueuedFollowUp | null {
  const normalizedContent = content.trim();
  if (!normalizedContent) return null;
  const result = getDatabase()
    .prepare(
      `UPDATE messages
       SET content = ?, delivery_updated_at = ?
       WHERE chat_jid = ? AND id = ?
         AND delivery_status = 'queued' AND delivery_mode = 'queue'`,
    )
    .run(normalizedContent, new Date().toISOString(), chatJid, messageId);
  return result.changes === 1 ? getQueuedFollowUp(chatJid, messageId) : null;
}

/** Move a normal queued message one place while preserving durable FIFO order. */
export function moveQueuedFollowUp(
  chatJid: string,
  messageId: string,
  direction: 'up' | 'down',
): QueuedFollowUp | null {
  const select = getDatabase().prepare(
    `${FOLLOW_UP_SELECT}
     WHERE chat_jid = ? AND delivery_status = 'queued'
       AND delivery_mode = 'queue'
     ORDER BY delivery_priority ASC, timestamp ASC, id ASC`,
  );
  const update = getDatabase().prepare(
    `UPDATE messages
     SET delivery_priority = ?, delivery_updated_at = ?
     WHERE chat_jid = ? AND id = ?
       AND delivery_status = 'queued' AND delivery_mode = 'queue'`,
  );

  return getDatabase().transaction(() => {
    const rows = select.all(chatJid) as Array<Record<string, unknown>>;
    const currentIndex = rows.findIndex((row) => String(row.id) === messageId);
    if (currentIndex < 0) return null;
    const targetIndex =
      direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (targetIndex < 0 || targetIndex >= rows.length) return null;

    [rows[currentIndex], rows[targetIndex]] = [
      rows[targetIndex],
      rows[currentIndex],
    ];
    const updatedAt = new Date().toISOString();
    for (const [priority, row] of rows.entries()) {
      update.run(priority, updatedAt, chatJid, String(row.id));
    }
    return getQueuedFollowUp(chatJid, messageId);
  })();
}

function transitionFollowUp(
  chatJid: string,
  messageId: string,
  from: Array<'queued' | 'promoting'>,
  to: FollowUpStatus,
  opts?: {
    runId?: string | null;
    priority?: number;
    updatedAt?: string;
  },
): QueuedFollowUp | null {
  const placeholders = from.map(() => '?').join(',');
  const update = getDatabase().prepare(
    `UPDATE messages
     SET delivery_status = ?,
         delivery_run_id = COALESCE(?, delivery_run_id),
         delivery_priority = COALESCE(?, delivery_priority),
         delivery_updated_at = ?
     WHERE chat_jid = ? AND id = ?
       AND delivery_status IN (${placeholders})`,
  );
  const select = getDatabase().prepare(
    `${FOLLOW_UP_SELECT} WHERE chat_jid = ? AND id = ? LIMIT 1`,
  );
  return getDatabase().transaction(() => {
    const current = select.get(chatJid, messageId) as
      | Record<string, unknown>
      | undefined;
    if (
      !current ||
      !from.includes(current.delivery_status as 'queued' | 'promoting')
    ) {
      return null;
    }
    const result = update.run(
      to,
      opts?.runId ?? null,
      opts?.priority ?? null,
      opts?.updatedAt ?? new Date().toISOString(),
      chatJid,
      messageId,
      ...from,
    );
    return result.changes === 1 ? normalizeQueuedFollowUpRow(current) : null;
  })();
}

export function claimNextQueuedFollowUp(
  chatJid: string,
  runId: string,
): QueuedFollowUp | null {
  const select = getDatabase().prepare(
    `${FOLLOW_UP_SELECT}
     WHERE chat_jid = ? AND delivery_status = 'queued'
     ORDER BY delivery_priority ASC, timestamp ASC, id ASC
     LIMIT 1`,
  );
  // Runners read by a (timestamp, id) cursor. A message handled while this one
  // waited has moved that cursor past it, so the claim stamps it as the newest.
  const selectNewest = getDatabase().prepare(
    `SELECT MAX(timestamp) AS newest FROM messages
     WHERE chat_jid = ? AND id <> ? AND is_from_me = 0
       AND COALESCE(delivery_status, '') NOT IN ('queued', 'promoting', 'cancelled')`,
  );
  const update = getDatabase().prepare(
    `UPDATE messages
     SET delivery_status = 'promoting', delivery_run_id = ?,
         delivery_updated_at = ?, timestamp = ?
     WHERE chat_jid = ? AND id = ? AND delivery_status = 'queued'`,
  );
  return getDatabase().transaction(() => {
    const row = select.get(chatJid) as Record<string, unknown> | undefined;
    if (!row) return null;
    const id = String(row.id);
    const { newest } = selectNewest.get(chatJid, id) as {
      newest: string | null;
    };
    const timestamp = stampAfter(newest, String(row.timestamp));
    const result = update.run(
      runId,
      new Date().toISOString(),
      timestamp,
      chatJid,
      id,
    );
    return result.changes === 1
      ? normalizeQueuedFollowUpRow({ ...row, timestamp })
      : null;
  })();
}

export function releaseQueuedFollowUp(
  chatJid: string,
  messageId: string,
  runId: string,
  updatedAt?: string,
): QueuedFollowUp | null {
  return transitionFollowUp(
    chatJid,
    messageId,
    ['queued', 'promoting'],
    'released',
    {
      runId,
      updatedAt,
    },
  );
}

export function restorePromotingFollowUp(
  chatJid: string,
  messageId: string,
): QueuedFollowUp | null {
  return transitionFollowUp(chatJid, messageId, ['promoting'], 'queued');
}

export function cancelQueuedFollowUp(
  chatJid: string,
  messageId: string,
  updatedAt?: string,
): QueuedFollowUp | null {
  return transitionFollowUp(
    chatJid,
    messageId,
    ['queued', 'promoting'],
    'cancelled',
    { updatedAt },
  );
}

/**
 * Update the token_usage field on a specific agent message, or fall back to
 * the most recent agent message without token_usage for the given chat.
 * When msgId is provided, uses precise `WHERE id = ? AND chat_jid = ?` match
 * to avoid race conditions in concurrent scenarios.
 */
export function updateLatestMessageTokenUsage(
  chatJid: string,
  tokenUsage: string,
  msgId?: string,
): void {
  if (msgId) {
    stmts().updateTokenUsageById.run(tokenUsage, msgId, chatJid);
  } else {
    stmts().updateTokenUsageLatest.run(tokenUsage, chatJid);
  }
}

export function getNewMessages(
  jids: string[],
  cursor: MessageCursor,
): { messages: NewMessage[]; newCursor: MessageCursor } {
  if (jids.length === 0) return { messages: [], newCursor: cursor };

  const rawRows = getNewMessagesStmt(jids.length).all(
    cursor.timestamp,
    cursor.timestamp,
    cursor.id,
    ...jids,
  ) as NewMessage[];
  const rows = rawRows.map((r) => normalizeMessageRow(r));
  const last = rows[rows.length - 1];
  return {
    messages: rows,
    newCursor: last ? { timestamp: last.timestamp, id: last.id } : cursor,
  };
}

/**
 * Cursors order a chat by timestamp, and IM messages carry the platform send
 * time but are stored after their downloads. One that a newer message already
 * overtook is stamped on arrival so it cannot land behind the cursor. A message
 * already stored keeps its timestamp, so a redelivery is not replayed.
 */
export function inboundMessageTimestamp(
  chatJid: string,
  messageId: string,
  sentAt: string,
): string {
  const db = getDatabase();
  const stored = db
    .prepare('SELECT timestamp FROM messages WHERE id = ? AND chat_jid = ?')
    .get(messageId, chatJid) as { timestamp: string } | undefined;
  if (stored) return stored.timestamp;
  const { newest } = db
    .prepare(
      'SELECT MAX(timestamp) AS newest FROM messages WHERE chat_jid = ? AND is_from_me = 0',
    )
    .get(chatJid) as { newest: string | null };
  return stampAfter(newest, sentAt);
}

/** Keep `timestamp` unless `newest` already reached it; then move past both. */
function stampAfter(newest: string | null, timestamp: string): string {
  if (!newest || newest < timestamp) return timestamp;
  return new Date(Math.max(Date.now(), Date.parse(newest) + 1)).toISOString();
}

export function getMessagesSince(
  chatJid: string,
  cursor: MessageCursor,
): NewMessage[] {
  const rows = stmts().getMessagesSince.all(
    chatJid,
    cursor.timestamp,
    cursor.timestamp,
    cursor.id,
  ) as NewMessage[];
  return rows.map((row) => normalizeMessageRow(row));
}

export function deleteChatHistory(chatJid: string): void {
  const tx = getDatabase().transaction((jid: string) => {
    getDatabase().prepare('DELETE FROM messages WHERE chat_jid = ?').run(jid);
    getDatabase().prepare('DELETE FROM chats WHERE jid = ?').run(jid);
  });
  tx(chatJid);
}

export function deleteMessagesForChatJid(chatJid: string): void {
  deleteChatHistory(chatJid);
}

export function getMessage(
  chatJid: string,
  messageId: string,
): {
  id: string;
  chat_jid: string;
  sender: string | null;
  is_from_me: number;
} | null {
  const row = getDatabase()
    .prepare(
      'SELECT id, chat_jid, sender, is_from_me FROM messages WHERE id = ? AND chat_jid = ?',
    )
    .get(messageId, chatJid) as
    | {
        id: string;
        chat_jid: string;
        sender: string | null;
        is_from_me: number;
      }
    | undefined;
  return row ?? null;
}

/** Read the host-persisted human input used to authorize Agent Builder calls. */
export function getAgentBuilderInputMessage(
  chatJid: string,
  messageId: string,
): {
  id: string;
  chat_jid: string;
  content: string;
  sender: string | null;
  source_jid: string | null;
  is_from_me: number;
  source_kind: string | null;
  task_id: string | null;
} | null {
  const row = getDatabase()
    .prepare(
      `SELECT id, chat_jid, content, sender, source_jid, is_from_me, source_kind, task_id
       FROM messages WHERE id = ? AND chat_jid = ? LIMIT 1`,
    )
    .get(messageId, chatJid) as
    | {
        id: string;
        chat_jid: string;
        content: unknown;
        sender: string | null;
        source_jid: string | null;
        is_from_me: number;
        source_kind: string | null;
        task_id: string | null;
      }
    | undefined;
  return row
    ? {
        ...row,
        content: toUtf8String(row.content),
      }
    : null;
}

export function deleteMessage(chatJid: string, messageId: string): boolean {
  const result = getDatabase()
    .prepare('DELETE FROM messages WHERE id = ? AND chat_jid = ?')
    .run(messageId, chatJid);
  return result.changes > 0;
}
