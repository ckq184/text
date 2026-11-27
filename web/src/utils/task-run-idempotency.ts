const STORAGE_KEY = 'ckqclaw:task-run-idempotency';
const PENDING_KEY_TTL_MS = 24 * 60 * 60 * 1000;

interface PendingRunKey {
  key: string;
  createdAt: number;
}

let memoryFallback: Record<string, PendingRunKey> = Object.create(null);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeEntries(
  value: unknown,
  now: number,
): { entries: Record<string, PendingRunKey>; changed: boolean } {
  const entries: Record<string, PendingRunKey> = Object.create(null);
  if (!isPlainObject(value)) return { entries, changed: true };

  let changed = false;
  for (const [taskId, candidate] of Object.entries(value)) {
    if (
      !taskId.trim() ||
      !isPlainObject(candidate) ||
      typeof candidate.key !== 'string' ||
      !candidate.key.trim() ||
      typeof candidate.createdAt !== 'number' ||
      !Number.isFinite(candidate.createdAt) ||
      candidate.createdAt < 0 ||
      candidate.createdAt > now ||
      now - candidate.createdAt >= PENDING_KEY_TTL_MS
    ) {
      changed = true;
      continue;
    }
    entries[taskId] = {
      key: candidate.key,
      createdAt: candidate.createdAt,
    };
  }
  return { entries, changed };
}

function readEntries(now: number): Record<string, PendingRunKey> {
  let raw: string | null | undefined;
  try {
    raw = globalThis.localStorage?.getItem(STORAGE_KEY);
  } catch {
    // Private browsing / quota failures fall back to process memory.
    const sanitized = sanitizeEntries(memoryFallback, now);
    if (sanitized.changed) writeEntries(sanitized.entries);
    return sanitized.entries;
  }

  if (raw !== null && raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const entries: Record<string, PendingRunKey> = Object.create(null);
      writeEntries(entries);
      return entries;
    }
    const sanitized = sanitizeEntries(parsed, now);
    if (sanitized.changed) {
      writeEntries(sanitized.entries);
    } else {
      memoryFallback = { ...sanitized.entries };
    }
    return sanitized.entries;
  }

  const sanitized = sanitizeEntries(memoryFallback, now);
  if (sanitized.changed) writeEntries(sanitized.entries);
  return sanitized.entries;
}

function writeEntries(entries: Record<string, PendingRunKey>): void {
  memoryFallback = { ...entries };
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Memory fallback still preserves retries for this page lifetime.
  }
}

/** Reuse an unacknowledged Run Now key across renders and page reloads. */
export function getPendingTaskRunKey(taskId: string, now = Date.now()): string {
  const entries = readEntries(now);
  const existing = entries[taskId];
  if (existing) {
    writeEntries(entries);
    return existing.key;
  }
  const key = crypto.randomUUID();
  entries[taskId] = { key, createdAt: now };
  writeEntries(entries);
  return key;
}

export function acknowledgeTaskRunKey(taskId: string, key: string): void {
  const entries = readEntries(Date.now());
  if (entries[taskId]?.key !== key) return;
  delete entries[taskId];
  writeEntries(entries);
}

export function clearTaskRunKeysForTest(): void {
  memoryFallback = Object.create(null);
}
