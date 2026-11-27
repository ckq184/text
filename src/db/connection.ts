/**
 * 领域模块共享的 SQLite 连接（THESIS-33）。
 *
 * `src/db.ts` 是唯一打开/关闭连接的地方：`initDatabase()` 打开库后调用
 * `bindDatabase(db)`，`closeDatabase()` 解绑。`src/db/*` 下的领域模块只经
 * `getDatabase()` 取用，不各自 `new Database()`，也不反向运行时导入
 * `../db.js`（避免模块环与 `vi.mock('../src/db.js')` 把内部依赖一起替换）。
 */
import type Database from '../sqlite-compat.js';

export type DbHandle = InstanceType<typeof Database>;

let database: DbHandle | null = null;

/** `initDatabase()` binds the live connection; `closeDatabase()` unbinds. */
export function bindDatabase(db: DbHandle | null): void {
  database = db;
}

/**
 * Return the live connection. Intentionally unguarded: calling an accessor
 * before `initDatabase()` / after close fails with the same native errors as
 * the pre-split module-level handle (undefined TypeError / better-sqlite3
 * "database connection is not open"), so behavior and error text are
 * preserved.
 */
export function getDatabase(): DbHandle {
  return database as DbHandle;
}
