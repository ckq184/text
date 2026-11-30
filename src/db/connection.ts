/**
 * 领域模块共享的 SQLite 连接（THESIS-33）。
 *
 * `src/db.ts` 是唯一打开连接的地方：`initDatabase()` 打开库后调用
 * `bindDatabase(db)`。`closeDatabase()` 不解绑——保留已关闭的句柄，
 * 让访问器复现基线的原生错误（better-sqlite3 "database connection is
 * not open"）；重新 `initDatabase()` 时绑定新句柄。`src/db/*` 下的领域
 * 模块只经 `getDatabase()` 取用，不各自 `new Database()`，也不反向运行时
 * 导入 `../db.js`（避免模块环与 `vi.mock('../src/db.js')` 把内部依赖一起
 * 替换）。
 */
import type Database from '../sqlite-compat.js';

export type DbHandle = InstanceType<typeof Database>;

let database: DbHandle | undefined;

/** `initDatabase()` binds the live connection; re-init replaces it. */
export function bindDatabase(db: DbHandle | null): void {
  database = db ?? undefined;
}

/**
 * Return the live connection. Intentionally unguarded: before
 * `initDatabase()` this throws the same undefined TypeError as the pre-split
 * module-level handle; after `closeDatabase()` it returns the closed handle,
 * so better-sqlite3 raises the same "database connection is not open" error.
 */
export function getDatabase(): DbHandle {
  return database as DbHandle;
}
