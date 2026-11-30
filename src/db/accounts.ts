/**
 * 用户与用户会话领域访问器：账号 CRUD、用户会话。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import { getOrCreateDefaultAgentProfile } from './agent-profiles.js';
import {
  User,
  UserStatus,
  UserRole,
  UserSession,
  UserSessionWithUser,
} from '../types.js';

/**
 * 用户会话语句缓存（THESIS-33 从 db.ts 原样搬出；SQL 未改）。
 * `closeDatabase()` 调 `resetUserStatementCaches()`。
 */
let _stmts: {
  getSessionWithUser: any;
  deleteSession: any;
  updateSessionLastActive: any;
  getExpiredSessionIds: any;
} | null = null;

function stmts() {
  if (!_stmts) {
    _stmts = {
      getSessionWithUser: getDatabase().prepare(
        `SELECT s.*, u.username, u.role, u.status, u.display_name, u.must_change_password
         FROM user_sessions s
         JOIN users u ON s.user_id = u.id
         WHERE s.id = ?`,
      ),
      deleteSession: getDatabase().prepare(
        'DELETE FROM user_sessions WHERE id = ?',
      ),
      updateSessionLastActive: getDatabase().prepare(
        'UPDATE user_sessions SET last_active_at = ? WHERE id = ?',
      ),
      getExpiredSessionIds: getDatabase().prepare(
        'SELECT id FROM user_sessions WHERE expires_at < ?',
      ),
    };
  }
  return _stmts;
}

/** `closeDatabase()` 调用：清空本领域语句缓存。 */
export function resetUserStatementCaches(): void {
  _stmts = null;
}

/**
 * The single CKQClaw account, for callers outside a request (IM, IPC,
 * scheduler, startup) that have no session to read it from. Ordered by
 * creation so the result stays stable on a database that still holds more
 * than one account. `undefined` before setup and while the account is not
 * active.
 */
export function getActiveAccount(): User | undefined {
  const row = getDatabase()
    .prepare(
      "SELECT * FROM users WHERE status = 'active' ORDER BY created_at ASC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : undefined;
}

function parseUserRole(_value: unknown): UserRole {
  // Single-role install: legacy non-admin rows (if any) are interpreted as
  // admin. The role column stays for upgrade compatibility.
  return 'admin';
}

function parseUserStatus(value: unknown): UserStatus {
  if (value === 'deleted') return 'deleted';
  if (value === 'disabled') return 'disabled';
  return 'active';
}

function mapUserRow(row: Record<string, unknown>): User {
  const role = parseUserRole(row.role);
  const status = parseUserStatus(row.status);
  return {
    id: String(row.id),
    username: String(row.username),
    password_hash: String(row.password_hash),
    display_name: String(row.display_name ?? ''),
    role,
    status,
    must_change_password: !!row.must_change_password,
    disable_reason:
      typeof row.disable_reason === 'string' ? row.disable_reason : null,
    notes: typeof row.notes === 'string' ? row.notes : null,
    avatar_emoji:
      typeof row.avatar_emoji === 'string' ? row.avatar_emoji : null,
    avatar_color:
      typeof row.avatar_color === 'string' ? row.avatar_color : null,
    avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
    default_require_mention: !!row.default_require_mention,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    last_login_at:
      typeof row.last_login_at === 'string' ? row.last_login_at : null,
    deleted_at: typeof row.deleted_at === 'string' ? row.deleted_at : null,
  };
}

interface CreateUserInput {
  id: string;
  username: string;
  password_hash: string;
  display_name: string;
  role: UserRole;
  status: UserStatus;
  created_at: string;
  updated_at: string;
  must_change_password?: boolean;
  disable_reason?: string | null;
  notes?: string | null;
  last_login_at?: string | null;
  deleted_at?: string | null;
}

export function createUser(user: CreateUserInput): void {
  getDatabase()
    .prepare(
      `INSERT INTO users (
      id, username, password_hash, display_name, role, status, must_change_password,
      disable_reason, notes, created_at, updated_at, last_login_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      user.id,
      user.username,
      user.password_hash,
      user.display_name,
      user.role,
      user.status,
      user.must_change_password ? 1 : 0,
      user.disable_reason ?? null,
      user.notes ?? null,
      user.created_at,
      user.updated_at,
      user.last_login_at ?? null,
      user.deleted_at ?? null,
    );
  // The built-in Agent's owner column is filled from the active account, so
  // it can only be created once one exists (a first account that is not
  // active gets it when an active account appears).
  if (getActiveAccount()) getOrCreateDefaultAgentProfile();
}

type CreateInitialAdminResult =
  | { ok: true }
  | { ok: false; reason: 'already_initialized' | 'username_taken' };

export function createInitialAdminUser(
  user: CreateUserInput,
): CreateInitialAdminResult {
  const tx = getDatabase().transaction(
    (input: CreateUserInput): CreateInitialAdminResult => {
      const row = getDatabase()
        .prepare('SELECT COUNT(*) as count FROM users')
        .get() as {
        count: number;
      };
      if (row.count > 0) return { ok: false, reason: 'already_initialized' };
      createUser(input);
      return { ok: true };
    },
  );

  try {
    return tx(user);
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes('UNIQUE constraint failed: users.username')
    ) {
      return { ok: false, reason: 'username_taken' };
    }
    throw err;
  }
}

export function getUserById(id: string): User | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM users WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : undefined;
}

export function getUserByUsername(username: string): User | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM users WHERE username = ?')
    .get(username) as Record<string, unknown> | undefined;
  return row ? mapUserRow(row) : undefined;
}

export function getUserCount(includeDeleted = false): number {
  const row = includeDeleted
    ? (getDatabase().prepare('SELECT COUNT(*) as count FROM users').get() as {
        count: number;
      })
    : (getDatabase()
        .prepare('SELECT COUNT(*) as count FROM users WHERE status != ?')
        .get('deleted') as { count: number });
  return row.count;
}

type UserFieldUpdates = Partial<
  Pick<
    User,
    | 'username'
    | 'display_name'
    | 'role'
    | 'status'
    | 'password_hash'
    | 'last_login_at'
    | 'must_change_password'
    | 'disable_reason'
    | 'notes'
    | 'avatar_emoji'
    | 'avatar_color'
    | 'avatar_url'
    | 'default_require_mention'
    | 'deleted_at'
  >
>;

export function updateUserFields(id: string, updates: UserFieldUpdates): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (updates.username !== undefined) {
    fields.push('username = ?');
    values.push(updates.username);
  }
  if (updates.display_name !== undefined) {
    fields.push('display_name = ?');
    values.push(updates.display_name);
  }
  if (updates.role !== undefined) {
    fields.push('role = ?');
    values.push(updates.role);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }
  if (updates.password_hash !== undefined) {
    fields.push('password_hash = ?');
    values.push(updates.password_hash);
  }
  if (updates.last_login_at !== undefined) {
    fields.push('last_login_at = ?');
    values.push(updates.last_login_at);
  }
  if (updates.must_change_password !== undefined) {
    fields.push('must_change_password = ?');
    values.push(updates.must_change_password ? 1 : 0);
  }
  if (updates.disable_reason !== undefined) {
    fields.push('disable_reason = ?');
    values.push(updates.disable_reason);
  }
  if (updates.notes !== undefined) {
    fields.push('notes = ?');
    values.push(updates.notes);
  }
  if (updates.avatar_emoji !== undefined) {
    fields.push('avatar_emoji = ?');
    values.push(updates.avatar_emoji);
  }
  if (updates.avatar_color !== undefined) {
    fields.push('avatar_color = ?');
    values.push(updates.avatar_color);
  }
  if (updates.avatar_url !== undefined) {
    fields.push('avatar_url = ?');
    values.push(updates.avatar_url);
  }
  if (updates.default_require_mention !== undefined) {
    fields.push('default_require_mention = ?');
    values.push(updates.default_require_mention ? 1 : 0);
  }
  if (updates.deleted_at !== undefined) {
    fields.push('deleted_at = ?');
    values.push(updates.deleted_at);
  }

  if (fields.length === 0) return;

  fields.push('updated_at = ?');
  values.push(new Date().toISOString());
  values.push(id);

  getDatabase()
    .prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`)
    .run(...values);
}

export function createUserSession(session: UserSession): void {
  getDatabase()
    .prepare(
      `INSERT INTO user_sessions (id, user_id, ip_address, user_agent, created_at, expires_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      session.id,
      session.user_id,
      session.ip_address,
      session.user_agent,
      session.created_at,
      session.expires_at,
      session.last_active_at,
    );
}

export function getSessionWithUser(
  sessionId: string,
): UserSessionWithUser | undefined {
  const row = stmts().getSessionWithUser.get(sessionId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return undefined;
  const role = parseUserRole(row.role);
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    ip_address: typeof row.ip_address === 'string' ? row.ip_address : null,
    user_agent: typeof row.user_agent === 'string' ? row.user_agent : null,
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    last_active_at: String(row.last_active_at),
    username: String(row.username),
    role,
    status: parseUserStatus(row.status),
    display_name: String(row.display_name ?? ''),
    must_change_password: !!row.must_change_password,
  };
}

export function getUserSessions(userId: string): UserSession[] {
  return getDatabase()
    .prepare(
      `SELECT * FROM user_sessions WHERE user_id = ? ORDER BY last_active_at DESC`,
    )
    .all(userId) as UserSession[];
}

export function deleteUserSession(sessionId: string): void {
  stmts().deleteSession.run(sessionId);
}

export function deleteUserSessionsByUserId(userId: string): void {
  getDatabase()
    .prepare('DELETE FROM user_sessions WHERE user_id = ?')
    .run(userId);
}

export function updateSessionLastActive(sessionId: string): void {
  stmts().updateSessionLastActive.run(new Date().toISOString(), sessionId);
}

export function getExpiredSessionIds(): string[] {
  const now = new Date().toISOString();
  return (stmts().getExpiredSessionIds.all(now) as { id: string }[]).map(
    (r) => r.id,
  );
}

export function deleteExpiredSessions(): number {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare('DELETE FROM user_sessions WHERE expires_at < ?')
    .run(now);
  return result.changes;
}
