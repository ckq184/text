/**
 * `src/db/**` 领域模块共用的私有 helper。
 *
 * 本文件不从 `src/db.ts` 再导出：只有 db.ts 与各领域模块可以直接引用，
 * 生产代码仍须经 `src/db.ts` 这一唯一入口。
 */
import { logger } from '../logger.js';

/**
 * Coerce a value flowing through a TEXT-affinity column into a JS string.
 *
 * SQLite is dynamically typed: a TEXT column will silently accept a
 * Buffer/Uint8Array binding and store it as BLOB. better-sqlite3 reads such
 * cells back as Buffer, which propagates through JSON.stringify as
 * `{type:"Buffer",data:[…]}` and breaks any consumer expecting a string.
 *
 * Wraps both write paths (where `warnField` surfaces the offending caller)
 * and read paths (no `warnField`, silent normalization of legacy bad data).
 */
export function toUtf8String(value: unknown, warnField?: string): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const decoded = Buffer.from(value as Uint8Array).toString('utf8');
    if (warnField) {
      logger.warn(
        {
          field: warnField,
          byteLen: (value as Uint8Array).byteLength,
          sample: decoded.slice(0, 80),
        },
        'toUtf8String: Buffer on TEXT column, decoded as UTF-8',
      );
    }
    return decoded;
  }
  const coerced = String(value);
  if (warnField) {
    logger.warn(
      { field: warnField, jsType: typeof value, sample: coerced.slice(0, 80) },
      'toUtf8String: non-string on TEXT column, coerced via String()',
    );
  }
  return coerced;
}

/** Variant that preserves null (vs the default '' fallback). */
export function toUtf8StringOrNull(value: unknown): string | null {
  return value == null ? null : toUtf8String(value);
}
