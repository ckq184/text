import crypto from 'node:crypto';

import {
  nowIso,
  requireDatabase,
  type SqliteDatabase,
} from './store-helpers.js';

let database: SqliteDatabase | null = null;

export type WorkspaceMemoryKind = 'fact' | 'decision' | 'lesson' | 'open_loop';

export type WorkspaceMemoryStatus =
  | 'active'
  | 'proposed'
  | 'conflicted'
  | 'superseded'
  | 'deleted';

type WorkspaceMemoryChangeType = 'create' | 'update' | 'forget';

export type WorkspaceMemorySourceType =
  | 'web_user'
  | 'agent_runtime'
  | 'scheduled_task'
  | 'migration';

export interface WorkspaceMemoryProvenance {
  sourceType: WorkspaceMemorySourceType;
  sourceId: string | null;
  sessionId: string | null;
  observedAt: string | null;
}

export interface WorkspaceMemoryItem {
  id: string;
  workspaceJid: string;
  kind: WorkspaceMemoryKind;
  title: string | null;
  content: string;
  canonicalKey: string | null;
  status: WorkspaceMemoryStatus;
  importance: number;
  confidence: number;
  validFrom: string | null;
  validUntil: string | null;
  expiresAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  provenance: WorkspaceMemoryProvenance;
}

export interface WorkspaceMemoryVersion extends Omit<
  WorkspaceMemoryItem,
  'revision' | 'updatedAt' | 'deletedAt'
> {
  revision: number;
  changeType: WorkspaceMemoryChangeType;
  createdAt: string;
  actor: {
    type: WorkspaceMemorySourceType;
    id: string;
  };
}

interface WorkspaceMemoryStore {
  id: string;
  workspaceJid: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMemoryMutationContext {
  actorId: string;
  sourceType: WorkspaceMemorySourceType;
  sourceId?: string | null;
  sessionId?: string | null;
  observedAt?: string | null;
}

export interface WorkspaceMemoryValue {
  kind: WorkspaceMemoryKind;
  title?: string | null;
  content: string;
  canonicalKey?: string | null;
  status?: Exclude<WorkspaceMemoryStatus, 'deleted'>;
  importance?: number;
  confidence?: number;
  validFrom?: string | null;
  validUntil?: string | null;
  expiresAt?: string | null;
}

interface MemoryItemRow {
  id: string;
  workspace_jid: string;
  kind: WorkspaceMemoryKind;
  title: string | null;
  content: string;
  canonical_key: string | null;
  status: WorkspaceMemoryStatus;
  importance: number;
  confidence: number;
  valid_from: string | null;
  valid_until: string | null;
  expires_at: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  source_type: WorkspaceMemorySourceType | null;
  source_id: string | null;
  session_id: string | null;
  observed_at: string | null;
}

interface MemoryVersionRow extends MemoryItemRow {
  change_type: WorkspaceMemoryChangeType;
  actor_type: WorkspaceMemorySourceType;
  actor_id: string;
}

export class WorkspaceMemoryStoreError extends Error {
  constructor(
    public readonly code:
      | 'store_not_found'
      | 'item_not_found'
      | 'revision_conflict'
      | 'idempotency_conflict',
    message: string,
    public readonly details?: {
      currentRevision?: number;
      storeRevision?: number;
    },
  ) {
    super(message);
    this.name = 'WorkspaceMemoryStoreError';
  }
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

function normalizeNullable(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function mapItem(row: MemoryItemRow): WorkspaceMemoryItem {
  return {
    id: row.id,
    workspaceJid: row.workspace_jid,
    kind: row.kind,
    title: row.title,
    content: row.content,
    canonicalKey: row.canonical_key,
    status: row.status,
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    expiresAt: row.expires_at,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    provenance: {
      sourceType: row.source_type ?? 'migration',
      sourceId: row.source_id,
      sessionId: row.session_id,
      observedAt: row.observed_at,
    },
  };
}

function mapVersion(row: MemoryVersionRow): WorkspaceMemoryVersion {
  const item = mapItem(row);
  return {
    id: item.id,
    workspaceJid: item.workspaceJid,
    kind: item.kind,
    title: item.title,
    content: item.content,
    canonicalKey: item.canonicalKey,
    status: item.status,
    importance: item.importance,
    confidence: item.confidence,
    validFrom: item.validFrom,
    validUntil: item.validUntil,
    expiresAt: item.expiresAt,
    revision: item.revision,
    changeType: row.change_type,
    createdAt: row.created_at,
    actor: {
      type: row.actor_type,
      id: row.actor_id,
    },
    provenance: item.provenance,
  };
}

function storeRow(workspaceJid: string): {
  id: string;
  workspace_jid: string;
  revision: number;
  created_at: string;
  updated_at: string;
} | null {
  return (
    (requireDatabase(database, 'Workspace memory')
      .prepare(
        `SELECT id, workspace_jid, revision, created_at, updated_at
         FROM workspace_memory_stores WHERE workspace_jid = ?`,
      )
      .get(workspaceJid) as ReturnType<typeof storeRow>) ?? null
  );
}

function mapStore(
  row: NonNullable<ReturnType<typeof storeRow>>,
): WorkspaceMemoryStore {
  return {
    id: row.id,
    workspaceJid: row.workspace_jid,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireStore(workspaceJid: string): WorkspaceMemoryStore {
  const row = storeRow(workspaceJid);
  if (!row) {
    throw new WorkspaceMemoryStoreError(
      'store_not_found',
      'Workspace memory store not found',
    );
  }
  return mapStore(row);
}

const ITEM_SELECT = `
  SELECT i.*,
    p.source_type, p.source_id, p.session_id, p.observed_at
  FROM workspace_memory_items i
  LEFT JOIN workspace_memory_provenance p
    ON p.item_id = i.id AND p.revision = i.revision
`;

/** Binds: store id, then `now` three times. */
const ACTIVE_ITEM_WHERE = `
  WHERE i.store_id = ?
    AND i.status = 'active'
    AND (i.valid_from IS NULL OR julianday(i.valid_from) <= julianday(?))
    AND (i.valid_until IS NULL OR julianday(i.valid_until) > julianday(?))
    AND (i.expires_at IS NULL OR julianday(i.expires_at) > julianday(?))
`;

function itemRow(storeId: string, itemId: string): MemoryItemRow | null {
  return (
    (requireDatabase(database, 'Workspace memory')
      .prepare(`${ITEM_SELECT} WHERE i.store_id = ? AND i.id = ?`)
      .get(storeId, itemId) as MemoryItemRow | undefined) ?? null
  );
}

function requireItem(
  store: WorkspaceMemoryStore,
  itemId: string,
): WorkspaceMemoryItem {
  const row = itemRow(store.id, itemId);
  if (!row) {
    throw new WorkspaceMemoryStoreError(
      'item_not_found',
      'Workspace memory item not found',
    );
  }
  return mapItem(row);
}

/** Item already created under this idempotency key, or null on first use. */
function replayMemoryCreate(
  store: WorkspaceMemoryStore,
  idempotencyKey: string,
  requestHash: string | null | undefined,
): WorkspaceMemoryItem | null {
  const existing = requireDatabase(database, 'Workspace memory')
    .prepare(
      `SELECT id, create_request_hash
       FROM workspace_memory_items
       WHERE store_id = ? AND create_idempotency_key = ?`,
    )
    .get(store.id, idempotencyKey) as
    | { id: string; create_request_hash: string | null }
    | undefined;
  if (!existing) return null;
  const item = requireItem(store, existing.id);
  if (
    existing.create_request_hash &&
    requestHash &&
    existing.create_request_hash !== requestHash
  ) {
    throw new WorkspaceMemoryStoreError(
      'idempotency_conflict',
      'Idempotency key was already used for a different request',
      { storeRevision: store.revision },
    );
  }
  return item;
}

function appendVersion(
  item: WorkspaceMemoryItem,
  changeType: WorkspaceMemoryChangeType,
  context: WorkspaceMemoryMutationContext,
  at: string,
): void {
  const db = requireDatabase(database, 'Workspace memory');
  db.prepare(
    `INSERT INTO workspace_memory_versions (
      item_id, revision, workspace_jid, kind, title, content, canonical_key,
      status, importance, confidence, valid_from, valid_until, expires_at,
      change_type, actor_type, actor_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.revision,
    item.workspaceJid,
    item.kind,
    item.title,
    item.content,
    item.canonicalKey,
    item.status,
    item.importance,
    item.confidence,
    item.validFrom,
    item.validUntil,
    item.expiresAt,
    changeType,
    context.sourceType,
    context.actorId,
    at,
  );
  db.prepare(
    `INSERT INTO workspace_memory_provenance (
      item_id, revision, source_type, source_id, session_id, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.revision,
    context.sourceType,
    normalizeNullable(context.sourceId),
    normalizeNullable(context.sessionId),
    context.observedAt ?? null,
  );
}

/**
 * Audit-only mutation record. The outbox companion write was retired
 * (ISSUE-07 项7, user decision A): runner reads are direct per-turn IPC
 * snapshots with no downstream consumer, so pending outbox rows grew
 * unboundedly. audit_events and tombstones keep full lineage.
 */
function appendAuditEvent(
  store: WorkspaceMemoryStore,
  item: WorkspaceMemoryItem,
  action: WorkspaceMemoryChangeType,
  context: WorkspaceMemoryMutationContext,
  at: string,
): void {
  const db = requireDatabase(database, 'Workspace memory');
  db.prepare(
    `INSERT INTO workspace_memory_audit_events (
      id, workspace_jid, store_id, item_id, item_revision, store_revision,
      action, actor_type, actor_id, source_id, session_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('wma'),
    store.workspaceJid,
    store.id,
    item.id,
    item.revision,
    store.revision,
    action,
    context.sourceType,
    context.actorId,
    normalizeNullable(context.sourceId),
    normalizeNullable(context.sessionId),
    at,
  );
}

function replaceFts(item: WorkspaceMemoryItem): void {
  const db = requireDatabase(database, 'Workspace memory');
  db.prepare('DELETE FROM workspace_memory_fts WHERE item_id = ?').run(item.id);
  if (item.status !== 'active') {
    return;
  }
  db.prepare(
    `INSERT INTO workspace_memory_fts (
      item_id, workspace_jid, title, content, canonical_key
    ) VALUES (?, ?, ?, ?, ?)`,
  ).run(
    item.id,
    item.workspaceJid,
    item.title ?? '',
    item.content,
    item.canonicalKey ?? '',
  );
}

function bumpStore(storeId: string, at: string): WorkspaceMemoryStore {
  const db = requireDatabase(database, 'Workspace memory');
  db.prepare(
    `UPDATE workspace_memory_stores
     SET revision = revision + 1, updated_at = ?
     WHERE id = ?`,
  ).run(at, storeId);
  const row = db
    .prepare(
      `SELECT id, workspace_jid, revision, created_at, updated_at
       FROM workspace_memory_stores WHERE id = ?`,
    )
    .get(storeId) as NonNullable<ReturnType<typeof storeRow>>;
  return mapStore(row);
}

export function createWorkspaceMemorySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_memory_stores (
      id TEXT PRIMARY KEY,
      workspace_jid TEXT NOT NULL UNIQUE,
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (workspace_jid) REFERENCES workspaces(jid) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workspace_memory_items (
      id TEXT PRIMARY KEY,
      store_id TEXT NOT NULL,
      workspace_jid TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'lesson', 'open_loop')),
      title TEXT,
      content TEXT NOT NULL,
      canonical_key TEXT,
      status TEXT NOT NULL CHECK (status IN ('active', 'proposed', 'conflicted', 'superseded', 'deleted')),
      importance REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1),
      confidence REAL NOT NULL DEFAULT 1 CHECK (confidence >= 0 AND confidence <= 1),
      valid_from TEXT,
      valid_until TEXT,
      expires_at TEXT,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
      create_idempotency_key TEXT,
      create_request_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      FOREIGN KEY (store_id) REFERENCES workspace_memory_stores(id) ON DELETE CASCADE,
      FOREIGN KEY (workspace_jid) REFERENCES workspaces(jid) ON DELETE CASCADE,
      UNIQUE (store_id, create_idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_items_store_status_updated
      ON workspace_memory_items(store_id, status, updated_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_items_workspace_kind
      ON workspace_memory_items(workspace_jid, kind, status);
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_items_validity
      ON workspace_memory_items(store_id, valid_from, valid_until, expires_at);

    CREATE TABLE IF NOT EXISTS workspace_memory_versions (
      item_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      workspace_jid TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT,
      content TEXT NOT NULL,
      canonical_key TEXT,
      status TEXT NOT NULL,
      importance REAL NOT NULL,
      confidence REAL NOT NULL,
      valid_from TEXT,
      valid_until TEXT,
      expires_at TEXT,
      change_type TEXT NOT NULL CHECK (change_type IN ('create', 'update', 'forget')),
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (item_id, revision),
      FOREIGN KEY (item_id) REFERENCES workspace_memory_items(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_versions_workspace_created
      ON workspace_memory_versions(workspace_jid, created_at DESC);

    CREATE TABLE IF NOT EXISTS workspace_memory_provenance (
      item_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      source_type TEXT NOT NULL CHECK (source_type IN ('web_user', 'agent_runtime', 'scheduled_task', 'migration')),
      source_id TEXT,
      session_id TEXT,
      observed_at TEXT,
      PRIMARY KEY (item_id, revision),
      FOREIGN KEY (item_id, revision)
        REFERENCES workspace_memory_versions(item_id, revision) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workspace_memory_tombstones (
      item_id TEXT PRIMARY KEY,
      workspace_jid TEXT NOT NULL,
      deleted_revision INTEGER NOT NULL,
      reason TEXT,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      FOREIGN KEY (item_id) REFERENCES workspace_memory_items(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS workspace_memory_mutation_requests (
      store_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('update', 'forget')),
      item_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (store_id, idempotency_key),
      FOREIGN KEY (store_id) REFERENCES workspace_memory_stores(id) ON DELETE CASCADE
    );

    -- ISSUE-07 项7（用户决策 A）：workspace_memory_outbox 停写停建。runner 每
    -- 回合经 IPC snapshot 直读 memory，无下游消费者，pending 行只增不清。幂等
    -- DROP 清理存量旧库；新库不再建表（audit_events/tombstones 保留）。
    DROP TABLE IF EXISTS workspace_memory_outbox;

    CREATE TABLE IF NOT EXISTS workspace_memory_audit_events (
      id TEXT PRIMARY KEY,
      workspace_jid TEXT NOT NULL,
      store_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      item_revision INTEGER NOT NULL,
      store_revision INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      source_id TEXT,
      session_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_audit_workspace_created
      ON workspace_memory_audit_events(workspace_jid, created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS workspace_memory_fts USING fts5(
      item_id UNINDEXED,
      workspace_jid UNINDEXED,
      title,
      content,
      canonical_key,
      tokenize='trigram'
    );

    CREATE TRIGGER IF NOT EXISTS trg_workspace_memory_store_after_workspace_insert
    AFTER INSERT ON workspaces
    BEGIN
      INSERT OR IGNORE INTO workspace_memory_stores (
        id, workspace_jid, revision, created_at, updated_at
      ) VALUES (
        'wms_' || lower(hex(randomblob(16))),
        NEW.jid,
        0,
        NEW.created_at,
        NEW.updated_at
      );
    END;

    INSERT OR IGNORE INTO workspace_memory_stores (
      id, workspace_jid, revision, created_at, updated_at
    )
    SELECT
      'wms_' || lower(hex(randomblob(16))),
      jid,
      0,
      created_at,
      updated_at
    FROM workspaces;

    -- 主人称呼档案已删除：旧库里的称呼条目变回普通记忆，不再限制键唯一。
    DROP INDEX IF EXISTS idx_workspace_memory_owner_address_unique;
  `);
}

export function bindWorkspaceMemoryDatabase(db: SqliteDatabase | null): void {
  database = db;
}

/**
 * Remove every memory artifact for a deleted workspace explicitly.
 *
 * CKQClaw may temporarily disable SQLite foreign-key enforcement when a
 * legacy installation contains unrelated FK orphans. Deletion therefore must
 * not rely on ON DELETE CASCADE: leaving the store behind would let a future
 * workspace that reuses the same JID inherit another owner's memory.
 */
export function deleteWorkspaceMemoryData(workspaceJid: string): void {
  const db = requireDatabase(database, 'Workspace memory');
  const store = storeRow(workspaceJid);
  if (!store) return;
  db.prepare('DELETE FROM workspace_memory_fts WHERE workspace_jid = ?').run(
    workspaceJid,
  );
  db.prepare(
    'DELETE FROM workspace_memory_audit_events WHERE workspace_jid = ?',
  ).run(workspaceJid);
  db.prepare(
    'DELETE FROM workspace_memory_mutation_requests WHERE store_id = ?',
  ).run(store.id);
  db.prepare(
    'DELETE FROM workspace_memory_tombstones WHERE workspace_jid = ?',
  ).run(workspaceJid);
  db.prepare(
    `DELETE FROM workspace_memory_provenance
     WHERE item_id IN (
       SELECT id FROM workspace_memory_items WHERE store_id = ?
     )`,
  ).run(store.id);
  db.prepare(
    `DELETE FROM workspace_memory_versions
     WHERE item_id IN (
       SELECT id FROM workspace_memory_items WHERE store_id = ?
     )`,
  ).run(store.id);
  db.prepare('DELETE FROM workspace_memory_items WHERE store_id = ?').run(
    store.id,
  );
  db.prepare('DELETE FROM workspace_memory_stores WHERE id = ?').run(store.id);
}

/**
 * Replace a retained workspace's complete Memory lineage with a new empty
 * store. Workspace rebuild keeps the workspace row itself, so deleting the old
 * store without recreating it would leave Memory APIs in a permanent
 * store_not_found state.
 */
export function resetWorkspaceMemoryData(
  workspaceJid: string,
): WorkspaceMemoryStore {
  const db = requireDatabase(database, 'Workspace memory');
  return db.transaction(() => {
    const workspace = db
      .prepare('SELECT 1 FROM workspaces WHERE jid = ?')
      .get(workspaceJid);
    if (!workspace) {
      throw new WorkspaceMemoryStoreError(
        'store_not_found',
        'Workspace memory store not found',
      );
    }

    deleteWorkspaceMemoryData(workspaceJid);
    const at = nowIso();
    db.prepare(
      `INSERT INTO workspace_memory_stores (
        id, workspace_jid, revision, created_at, updated_at
      ) VALUES (?, ?, 0, ?, ?)`,
    ).run(newId('wms'), workspaceJid, at, at);
    return requireStore(workspaceJid);
  })();
}

export function getWorkspaceMemoryItem(
  workspaceJid: string,
  itemId: string,
): { store: WorkspaceMemoryStore; item: WorkspaceMemoryItem } {
  const store = requireStore(workspaceJid);
  return { store, item: requireItem(store, itemId) };
}

export function createWorkspaceMemoryItem(input: {
  workspaceJid: string;
  value: WorkspaceMemoryValue;
  context: WorkspaceMemoryMutationContext;
  idempotencyKey?: string | null;
  requestHash?: string | null;
}): {
  store: WorkspaceMemoryStore;
  item: WorkspaceMemoryItem;
  replayed: boolean;
} {
  const db = requireDatabase(database, 'Workspace memory');
  return db.transaction(() => {
    const initialStore = requireStore(input.workspaceJid);
    const idempotencyKey = normalizeNullable(input.idempotencyKey);
    if (idempotencyKey) {
      const item = replayMemoryCreate(
        initialStore,
        idempotencyKey,
        input.requestHash,
      );
      if (item) {
        return {
          store: requireStore(input.workspaceJid),
          item,
          replayed: true,
        };
      }
    }

    const at = nowIso();
    const store = bumpStore(initialStore.id, at);
    const itemId = newId('wmi');
    db.prepare(
      `INSERT INTO workspace_memory_items (
        id, store_id, workspace_jid, kind, title, content, canonical_key,
        status, importance, confidence, valid_from, valid_until, expires_at,
        revision, create_idempotency_key, create_request_hash,
        created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL)`,
    ).run(
      itemId,
      store.id,
      store.workspaceJid,
      input.value.kind,
      normalizeNullable(input.value.title),
      input.value.content.trim(),
      normalizeNullable(input.value.canonicalKey),
      input.value.status ?? 'active',
      input.value.importance ?? 0.5,
      input.value.confidence ?? 1,
      input.value.validFrom ?? null,
      input.value.validUntil ?? null,
      input.value.expiresAt ?? null,
      idempotencyKey,
      normalizeNullable(input.requestHash),
      at,
      at,
    );
    const versionItem = requireItem(store, itemId);
    appendVersion(versionItem, 'create', input.context, at);
    const item = requireItem(store, itemId);
    replaceFts(item);
    appendAuditEvent(store, item, 'create', input.context, at);
    return { store, item, replayed: false };
  })();
}

function replayMemoryMutation(input: {
  initialStore: WorkspaceMemoryStore;
  idempotencyKey: string | null;
  operation: 'update' | 'forget';
  itemId: string;
  requestHash: string | null | undefined;
}): {
  store: WorkspaceMemoryStore;
  item: WorkspaceMemoryItem;
  replayed: true;
} | null {
  if (!input.idempotencyKey) return null;
  const replay = requireDatabase(database, 'Workspace memory')
    .prepare(
      `SELECT operation, item_id, request_hash, response_json
       FROM workspace_memory_mutation_requests
       WHERE store_id = ? AND idempotency_key = ?`,
    )
    .get(input.initialStore.id, input.idempotencyKey) as
    | {
        operation: string;
        item_id: string;
        request_hash: string;
        response_json: string;
      }
    | undefined;
  if (!replay) return null;
  if (
    replay.operation !== input.operation ||
    replay.item_id !== input.itemId ||
    !input.requestHash ||
    replay.request_hash !== input.requestHash
  ) {
    throw new WorkspaceMemoryStoreError(
      'idempotency_conflict',
      'Idempotency key was already used for a different request',
      { storeRevision: input.initialStore.revision },
    );
  }
  const response = JSON.parse(replay.response_json) as {
    store: WorkspaceMemoryStore;
    item: WorkspaceMemoryItem;
  };
  return { ...response, replayed: true };
}

/** Report a lost write race with the revisions the caller needs to retry. */
function throwRevisionConflict(
  store: WorkspaceMemoryStore,
  itemId: string,
  message: string,
): never {
  throw new WorkspaceMemoryStoreError('revision_conflict', message, {
    currentRevision: requireItem(store, itemId).revision,
    storeRevision: requireStore(store.workspaceJid).revision,
  });
}

function assertMemoryRevision(
  store: WorkspaceMemoryStore,
  current: WorkspaceMemoryItem,
  expectedRevision: number,
): asserts current is WorkspaceMemoryItem & {
  status: Exclude<WorkspaceMemoryStatus, 'deleted'>;
} {
  if (current.revision !== expectedRevision || current.status === 'deleted') {
    throw new WorkspaceMemoryStoreError(
      'revision_conflict',
      'Workspace memory item revision conflict',
      {
        currentRevision: current.revision,
        storeRevision: store.revision,
      },
    );
  }
}

function finalizeMemoryMutation(input: {
  initialStore: WorkspaceMemoryStore;
  itemId: string;
  changeType: 'update' | 'forget';
  context: WorkspaceMemoryMutationContext;
  at: string;
  idempotencyKey: string | null;
  requestHash: string | null | undefined;
  afterItemLoaded?: (item: WorkspaceMemoryItem) => void;
}): { store: WorkspaceMemoryStore; item: WorkspaceMemoryItem } {
  const store = bumpStore(input.initialStore.id, input.at);
  const versionItem = requireItem(store, input.itemId);
  appendVersion(versionItem, input.changeType, input.context, input.at);
  const item = requireItem(store, input.itemId);
  input.afterItemLoaded?.(item);
  replaceFts(item);
  appendAuditEvent(store, item, input.changeType, input.context, input.at);
  if (input.idempotencyKey && input.requestHash) {
    requireDatabase(database, 'Workspace memory')
      .prepare(
        `INSERT INTO workspace_memory_mutation_requests (
          store_id, idempotency_key, operation, item_id, request_hash,
          response_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        store.id,
        input.idempotencyKey,
        input.changeType,
        item.id,
        input.requestHash,
        JSON.stringify({ store, item }),
        input.at,
      );
  }
  return { store, item };
}

export function updateWorkspaceMemoryItem(input: {
  workspaceJid: string;
  itemId: string;
  expectedRevision: number;
  patch: Partial<WorkspaceMemoryValue>;
  context: WorkspaceMemoryMutationContext;
  idempotencyKey?: string | null;
  requestHash?: string | null;
}): {
  store: WorkspaceMemoryStore;
  item: WorkspaceMemoryItem;
  replayed: boolean;
} {
  const db = requireDatabase(database, 'Workspace memory');
  return db.transaction(() => {
    const initialStore = requireStore(input.workspaceJid);
    const current = requireItem(initialStore, input.itemId);
    const idempotencyKey = normalizeNullable(input.idempotencyKey);
    const replay = replayMemoryMutation({
      initialStore,
      idempotencyKey,
      operation: 'update',
      itemId: input.itemId,
      requestHash: input.requestHash,
    });
    if (replay) return replay;
    assertMemoryRevision(initialStore, current, input.expectedRevision);

    const at = nowIso();
    const nextRevision = current.revision + 1;
    const next: WorkspaceMemoryValue = {
      kind: input.patch.kind ?? current.kind,
      title:
        input.patch.title === undefined ? current.title : input.patch.title,
      content: input.patch.content ?? current.content,
      canonicalKey:
        input.patch.canonicalKey === undefined
          ? current.canonicalKey
          : input.patch.canonicalKey,
      status: input.patch.status ?? current.status,
      importance: input.patch.importance ?? current.importance,
      confidence: input.patch.confidence ?? current.confidence,
      validFrom:
        input.patch.validFrom === undefined
          ? current.validFrom
          : input.patch.validFrom,
      validUntil:
        input.patch.validUntil === undefined
          ? current.validUntil
          : input.patch.validUntil,
      expiresAt:
        input.patch.expiresAt === undefined
          ? current.expiresAt
          : input.patch.expiresAt,
    };
    const result = db
      .prepare(
        `UPDATE workspace_memory_items SET
          kind = ?, title = ?, content = ?, canonical_key = ?, status = ?,
          importance = ?, confidence = ?, valid_from = ?, valid_until = ?,
          expires_at = ?, revision = ?, updated_at = ?
         WHERE store_id = ? AND id = ? AND revision = ? AND status <> 'deleted'`,
      )
      .run(
        next.kind,
        normalizeNullable(next.title),
        next.content.trim(),
        normalizeNullable(next.canonicalKey),
        next.status ?? 'active',
        next.importance ?? 0.5,
        next.confidence ?? 1,
        next.validFrom ?? null,
        next.validUntil ?? null,
        next.expiresAt ?? null,
        nextRevision,
        at,
        initialStore.id,
        current.id,
        input.expectedRevision,
      );
    if (result.changes !== 1) {
      throwRevisionConflict(
        initialStore,
        current.id,
        'Workspace memory item revision conflict',
      );
    }
    const { store, item } = finalizeMemoryMutation({
      initialStore,
      itemId: current.id,
      changeType: 'update',
      context: input.context,
      at,
      idempotencyKey,
      requestHash: input.requestHash,
    });
    return { store, item, replayed: false };
  })();
}

export function forgetWorkspaceMemoryItem(input: {
  workspaceJid: string;
  itemId: string;
  expectedRevision: number;
  reason?: string | null;
  context: WorkspaceMemoryMutationContext;
  idempotencyKey?: string | null;
  requestHash?: string | null;
}): {
  store: WorkspaceMemoryStore;
  item: WorkspaceMemoryItem;
  replayed: boolean;
} {
  const db = requireDatabase(database, 'Workspace memory');
  return db.transaction(() => {
    const initialStore = requireStore(input.workspaceJid);
    const current = requireItem(initialStore, input.itemId);
    const idempotencyKey = normalizeNullable(input.idempotencyKey);
    const replay = replayMemoryMutation({
      initialStore,
      idempotencyKey,
      operation: 'forget',
      itemId: input.itemId,
      requestHash: input.requestHash,
    });
    if (replay) return replay;
    assertMemoryRevision(initialStore, current, input.expectedRevision);
    const at = nowIso();
    const nextRevision = current.revision + 1;
    const result = db
      .prepare(
        `UPDATE workspace_memory_items
         SET status = 'deleted', revision = ?, updated_at = ?, deleted_at = ?
         WHERE store_id = ? AND id = ? AND revision = ? AND status <> 'deleted'`,
      )
      .run(
        nextRevision,
        at,
        at,
        initialStore.id,
        current.id,
        input.expectedRevision,
      );
    if (result.changes !== 1) {
      throwRevisionConflict(
        initialStore,
        current.id,
        'Workspace memory item revision conflict',
      );
    }
    const { store, item } = finalizeMemoryMutation({
      initialStore,
      itemId: current.id,
      changeType: 'forget',
      context: input.context,
      at,
      idempotencyKey,
      requestHash: input.requestHash,
      afterItemLoaded: (savedItem) => {
        db.prepare(
          `INSERT INTO workspace_memory_tombstones (
            item_id, workspace_jid, deleted_revision, reason, actor_type, actor_id,
            deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          savedItem.id,
          savedItem.workspaceJid,
          savedItem.revision,
          normalizeNullable(input.reason),
          input.context.sourceType,
          input.context.actorId,
          at,
        );
      },
    });
    return { store, item, replayed: false };
  })();
}

export function listWorkspaceMemoryItems(input: {
  workspaceJid: string;
  status?: WorkspaceMemoryStatus;
  kind?: WorkspaceMemoryKind;
  limit: number;
  before?: { updatedAt: string; id: string } | null;
}): { store: WorkspaceMemoryStore; items: WorkspaceMemoryItem[] } {
  const store = requireStore(input.workspaceJid);
  const clauses = ['i.store_id = ?', 'i.status = ?'];
  const params: unknown[] = [store.id, input.status ?? 'active'];
  if (input.kind) {
    clauses.push('i.kind = ?');
    params.push(input.kind);
  }
  if (input.before) {
    clauses.push('(i.updated_at < ? OR (i.updated_at = ? AND i.id < ?))');
    params.push(
      input.before.updatedAt,
      input.before.updatedAt,
      input.before.id,
    );
  }
  params.push(input.limit);
  const rows = requireDatabase(database, 'Workspace memory')
    .prepare(
      `${ITEM_SELECT}
       WHERE ${clauses.join(' AND ')}
       ORDER BY i.updated_at DESC, i.id DESC
       LIMIT ?`,
    )
    .all(...params) as MemoryItemRow[];
  return { store, items: rows.map(mapItem) };
}

export function listRecallableWorkspaceMemoryItems(input: {
  workspaceJid: string;
  kind?: WorkspaceMemoryKind;
  limit: number;
  now?: string;
}): { store: WorkspaceMemoryStore; items: WorkspaceMemoryItem[] } {
  const store = requireStore(input.workspaceJid);
  const now = input.now ?? nowIso();
  const kindClause = input.kind ? 'AND i.kind = ?' : '';
  const params: unknown[] = [
    store.id,
    now,
    now,
    now,
    ...(input.kind ? [input.kind] : []),
    input.limit,
  ];
  const rows = requireDatabase(database, 'Workspace memory')
    .prepare(
      `${ITEM_SELECT}
       ${ACTIVE_ITEM_WHERE} ${kindClause}
       ORDER BY i.importance DESC, i.updated_at DESC, i.id DESC
       LIMIT ?`,
    )
    .all(...params) as MemoryItemRow[];
  return { store, items: rows.map(mapItem) };
}

// 超过这个词数（多半是整句话）只做整句匹配。
const MAX_SEARCH_TERMS = 16;

function ftsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

export function searchWorkspaceMemoryItems(input: {
  workspaceJid: string;
  query: string;
  kind?: WorkspaceMemoryKind;
  limit: number;
  now?: string;
}): {
  store: WorkspaceMemoryStore;
  hits: Array<{ item: WorkspaceMemoryItem; rank: number; snippet: string }>;
} {
  const db = requireDatabase(database, 'Workspace memory');
  const store = requireStore(input.workspaceJid);
  const now = input.now ?? nowIso();
  const query = input.query.trim();
  const kindClause = input.kind ? 'AND i.kind = ?' : '';
  const params: unknown[] = [
    store.id,
    now,
    now,
    now,
    ...(input.kind ? [input.kind] : []),
  ];

  type SearchRow = MemoryItemRow & {
    search_rank: number;
    search_snippet: string;
  };
  /** 每个词都要出现在标题、内容或键里。 */
  const likeRows = (terms: string[]): SearchRow[] => {
    const match = `AND (
             i.title LIKE ? ESCAPE '\\'
             OR i.content LIKE ? ESCAPE '\\'
             OR i.canonical_key LIKE ? ESCAPE '\\'
           )`;
    const patterns = terms.flatMap((term) => {
      const pattern = `%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
      return [pattern, pattern, pattern];
    });
    return db
      .prepare(
        `SELECT i.*, p.source_type, p.source_id, p.session_id, p.observed_at,
          0 AS search_rank,
          substr(i.content, 1, 240) AS search_snippet
         FROM workspace_memory_items i
         LEFT JOIN workspace_memory_provenance p
           ON p.item_id = i.id AND p.revision = i.revision
         ${ACTIVE_ITEM_WHERE} ${kindClause}
           ${terms.map(() => match).join(' ')}
         ORDER BY i.importance DESC, i.updated_at DESC
         LIMIT ?`,
      )
      .all(...params, ...patterns, input.limit) as SearchRow[];
  };

  let rows: SearchRow[];
  if ([...query].length >= 3) {
    rows = db
      .prepare(
        `SELECT i.*, p.source_type, p.source_id, p.session_id, p.observed_at,
          bm25(workspace_memory_fts, 0, 0, 3, 1, 2) AS search_rank,
          snippet(workspace_memory_fts, 3, '‹', '›', '…', 24) AS search_snippet
         FROM workspace_memory_fts
         JOIN workspace_memory_items i
           ON i.id = workspace_memory_fts.item_id
         LEFT JOIN workspace_memory_provenance p
           ON p.item_id = i.id AND p.revision = i.revision
         ${ACTIVE_ITEM_WHERE} ${kindClause}
           AND workspace_memory_fts MATCH ?
         ORDER BY search_rank ASC, i.importance DESC, i.updated_at DESC
         LIMIT ?`,
      )
      .all(...params, ftsPhrase(query), input.limit) as SearchRow[];
  } else {
    rows = likeRows([query]);
  }
  // 几个关键词不挨着时整句匹配不到：把每个词都出现的条目补在整句命中之后。
  const terms = [...new Set(query.split(/\s+/))];
  if (terms.length > 1 && terms.length <= MAX_SEARCH_TERMS) {
    const seen = new Set(rows.map((row) => row.id));
    rows = rows
      .concat(likeRows(terms).filter((row) => !seen.has(row.id)))
      .slice(0, input.limit);
  }
  return {
    store,
    hits: rows.map((row) => ({
      item: mapItem(row),
      rank: Number(row.search_rank),
      snippet: row.search_snippet || row.content.slice(0, 240),
    })),
  };
}

export function listWorkspaceMemoryVersions(input: {
  workspaceJid: string;
  itemId: string;
  limit: number;
  beforeRevision?: number | null;
}): {
  store: WorkspaceMemoryStore;
  itemId: string;
  versions: WorkspaceMemoryVersion[];
} {
  const store = requireStore(input.workspaceJid);
  requireItem(store, input.itemId);
  const clauses = ['v.item_id = ?'];
  const params: unknown[] = [input.itemId];
  if (input.beforeRevision) {
    clauses.push('v.revision < ?');
    params.push(input.beforeRevision);
  }
  params.push(input.limit);
  const rows = requireDatabase(database, 'Workspace memory')
    .prepare(
      `SELECT
        v.item_id AS id, v.workspace_jid, v.kind, v.title, v.content,
        v.canonical_key, v.status, v.importance, v.confidence, v.valid_from,
        v.valid_until, v.expires_at, v.revision, v.created_at,
        v.created_at AS updated_at, NULL AS deleted_at, v.change_type,
        v.actor_type, v.actor_id,
        p.source_type, p.source_id, p.session_id, p.observed_at
       FROM workspace_memory_versions v
       LEFT JOIN workspace_memory_provenance p
         ON p.item_id = v.item_id AND p.revision = v.revision
       WHERE ${clauses.join(' AND ')}
       ORDER BY v.revision DESC
       LIMIT ?`,
    )
    .all(...params) as MemoryVersionRow[];
  return {
    store,
    itemId: input.itemId,
    versions: rows.map(mapVersion),
  };
}
