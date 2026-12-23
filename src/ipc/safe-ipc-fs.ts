/**
 * Containers can write their own IPC root, so anything below `data/ipc` may
 * have been swapped for a symlink pointing elsewhere on the host (ISSUE-29).
 *
 * shortcut: check-then-use leaves a race window (Node has no openat); closing
 * it needs IPC directories the container cannot rename.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DATA_DIR } from '../config.js';
import { logger } from '../logger.js';

/** A real directory at exactly this place under data/ipc. */
export function isRealIpcDir(
  dir: string,
  base: string = path.join(DATA_DIR, 'ipc'),
): boolean {
  try {
    const relative = path.relative(base, dir);
    if (
      !relative.startsWith('..') &&
      fs.lstatSync(dir).isDirectory() &&
      fs.realpathSync(dir) === path.join(fs.realpathSync(base), relative)
    ) {
      return true;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
  }
  logger.warn({ dir }, 'Skipped unsafe IPC directory');
  return false;
}

/**
 * `mkdir -p` below `base` that never creates or passes through a link. Throws
 * on anything that is not a real directory.
 */
export function ensureIpcDir(
  dir: string,
  base: string = path.join(DATA_DIR, 'ipc'),
): void {
  const relative = path.relative(base, dir);
  if (relative.startsWith('..'))
    throw new Error(`Unsafe IPC directory: ${dir}`);
  fs.mkdirSync(base, { recursive: true });
  let current = base;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    try {
      fs.mkdirSync(current, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (!fs.lstatSync(current).isDirectory()) {
      throw new Error(`Unsafe IPC directory: ${current}`);
    }
  }
}

/** Write an empty `_close` / `_drain` / `_interrupt` marker; repeatable. */
export function writeIpcSentinel(inputDir: string, name: string): void {
  ensureIpcDir(inputDir);
  const file = path.join(inputDir, name);
  // Removing first drops a planted link instead of truncating its target.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, '', { flag: 'wx' });
}

/** Atomically write a receipt the runner polls for. Throws on an unsafe dir. */
export function writeIpcResultFile(
  filePath: string,
  json: string,
  mode?: number,
): void {
  const dir = path.dirname(filePath);
  ensureIpcDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    // `wx` refuses to write through a pre-planted link.
    fs.writeFileSync(tmpPath, json, { flag: 'wx', mode });
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already renamed or never created */
    }
  }
}
