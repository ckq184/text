/**
 * Shared MCP server loading utilities.
 * Used by container-runner (Docker + Host modes) and routes/mcp-servers.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';

import { DATA_DIR } from './config.js';

export interface StoredMcpServerDefinition {
  command?: string;
  args?: string[];
  type?: 'http' | 'sse';
  url?: string;
  enabled: boolean;
  importedFromHost?: boolean;
  /** @deprecated Kept while older clients migrate to importedFromHost. */
  syncedFromHost?: boolean;
  description?: string;
  addedAt: string;
}

export interface StoredMcpServerSecrets {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface StoredMcpServersFile {
  servers: Record<string, StoredMcpServerDefinition>;
}

export interface StoredMcpSecretsFile {
  servers: Record<string, StoredMcpServerSecrets>;
}

export function getMcpServersDir(): string {
  return path.join(DATA_DIR, 'mcp-servers');
}

export function getMcpServersFilePath(): string {
  return path.join(getMcpServersDir(), 'servers.json');
}

export function getMcpSecretsFilePath(): string {
  return path.join(getMcpServersDir(), 'secrets.json');
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const migratingStores = new Set<string>();

interface SecretMigrationLockOwner {
  token: string;
  pid: number;
  processStartTime?: string;
  createdAt: number;
}

interface SecretMigrationLockSnapshot {
  owner: SecretMigrationLockOwner | null;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

// A malformed lock has no verifiable owner. Give a live writer ample time to
// finish writing its small JSON owner record before treating it as abandoned.
const MALFORMED_MIGRATION_LOCK_STALE_MS = 5 * 60 * 1000;

function getProcessStartTime(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commandEnd = stat.lastIndexOf(')');
    if (commandEnd < 0) return undefined;
    // The tail starts at field 3 (state); starttime is field 22.
    return stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

function parseMigrationLockOwner(raw: string): SecretMigrationLockOwner | null {
  try {
    const value = JSON.parse(raw) as Partial<SecretMigrationLockOwner>;
    if (
      typeof value.token !== 'string' ||
      value.token.length === 0 ||
      !Number.isSafeInteger(value.pid) ||
      (value.pid ?? 0) <= 0 ||
      typeof value.createdAt !== 'number'
    ) {
      return null;
    }
    return {
      token: value.token,
      pid: value.pid!,
      createdAt: value.createdAt,
      ...(typeof value.processStartTime === 'string'
        ? { processStartTime: value.processStartTime }
        : {}),
    };
  } catch {
    return null;
  }
}

function readMigrationLockSnapshot(
  lockPath: string,
): SecretMigrationLockSnapshot | null {
  try {
    const stat = fs.statSync(lockPath);
    return {
      owner: parseMigrationLockOwner(fs.readFileSync(lockPath, 'utf8')),
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function isMigrationLockOwnerAlive(owner: SecretMigrationLockOwner): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    // EPERM still proves that the PID exists.
    if (code !== 'EPERM') return false;
  }
  if (owner.processStartTime) {
    const actualStartTime = getProcessStartTime(owner.pid);
    // On Linux, a different start time proves PID reuse. If /proc is not
    // available, fall back to the successful signal-0 liveness check.
    if (actualStartTime && actualStartTime !== owner.processStartTime) {
      return false;
    }
  }
  return true;
}

function sameMigrationLockSnapshot(
  left: SecretMigrationLockSnapshot,
  right: SecretMigrationLockSnapshot,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.owner?.token === right.owner?.token
  );
}

function reclaimStaleMigrationLock(lockPath: string): boolean {
  const observed = readMigrationLockSnapshot(lockPath);
  if (!observed) return true;
  const stale = observed.owner
    ? !isMigrationLockOwnerAlive(observed.owner)
    : Date.now() - observed.mtimeMs >= MALFORMED_MIGRATION_LOCK_STALE_MS;
  if (!stale) return false;

  // Re-read immediately before unlinking. The inode/fingerprint and owner
  // token checks prevent the usual stale-lock bug where a newly acquired live
  // lock is mistaken for the abandoned one observed earlier.
  const current = readMigrationLockSnapshot(lockPath);
  if (!current || !sameMigrationLockSnapshot(observed, current)) return false;
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

function acquireMigrationLock(lockPath: string): string | null {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const owner: SecretMigrationLockOwner = {
      token: randomUUID(),
      pid: process.pid,
      processStartTime: getProcessStartTime(process.pid),
      createdAt: Date.now(),
    };
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(owner)}\n`);
      fs.fsyncSync(fd);
      return owner.token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!reclaimStaleMigrationLock(lockPath)) return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return null;
}

function releaseMigrationLock(lockPath: string, token: string): void {
  const current = readMigrationLockSnapshot(lockPath);
  if (!current || current.owner?.token !== token) return;
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function persistMigratedStoreSync(
  definitions: StoredMcpServersFile,
  secrets: StoredMcpSecretsFile,
): void {
  const key = getMcpServersDir();
  if (migratingStores.has(key)) return;
  migratingStores.add(key);
  const dir = getMcpServersDir();
  const definitionsPath = getMcpServersFilePath();
  const secretsPath = getMcpSecretsFilePath();
  const lockPath = path.join(dir, '.secret-migration.lock');
  const suffix = `${process.pid}.${randomUUID()}.tmp`;
  const definitionsTmp = `${definitionsPath}.${suffix}`;
  const secretsTmp = `${secretsPath}.${suffix}`;
  let lockToken: string | null = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* best effort on unusual filesystems */
    }
    lockToken = acquireMigrationLock(lockPath);
    if (!lockToken) return;
    fs.writeFileSync(secretsTmp, `${JSON.stringify(secrets, null, 2)}\n`, {
      mode: 0o600,
    });
    fs.writeFileSync(
      definitionsTmp,
      `${JSON.stringify(definitions, null, 2)}\n`,
      { mode: 0o600 },
    );
    // Secret copy is durable before legacy values are scrubbed. A crash can
    // temporarily leave duplicates, never erase the only copy.
    fs.renameSync(secretsTmp, secretsPath);
    fs.chmodSync(secretsPath, 0o600);
    fs.renameSync(definitionsTmp, definitionsPath);
    fs.chmodSync(definitionsPath, 0o600);
  } finally {
    if (lockToken) releaseMigrationLock(lockPath, lockToken);
    fs.rmSync(definitionsTmp, { force: true });
    fs.rmSync(secretsTmp, { force: true });
    migratingStores.delete(key);
  }
}

/**
 * Read definitions and secrets separately. Legacy files that embedded env or
 * headers remain readable, but every subsequent route mutation rewrites them
 * into servers.json + mode-0600 secrets.json.
 */
export function readStoredMcpServers(): {
  definitions: StoredMcpServersFile;
  secrets: StoredMcpSecretsFile;
} {
  const definitionsRaw = readJsonRecord(getMcpServersFilePath());
  const rawServers =
    definitionsRaw.servers &&
    typeof definitionsRaw.servers === 'object' &&
    !Array.isArray(definitionsRaw.servers)
      ? (definitionsRaw.servers as Record<string, Record<string, unknown>>)
      : {};
  const secretsRaw = readJsonRecord(getMcpSecretsFilePath());
  const rawSecretServers =
    secretsRaw.servers &&
    typeof secretsRaw.servers === 'object' &&
    !Array.isArray(secretsRaw.servers)
      ? (secretsRaw.servers as Record<string, StoredMcpServerSecrets>)
      : {};

  const definitions: StoredMcpServersFile = { servers: {} };
  const secrets: StoredMcpSecretsFile = { servers: {} };
  let requiresMigration = false;
  for (const [id, raw] of Object.entries(rawServers)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const {
      env: legacyEnv,
      headers: legacyHeaders,
      memberAccess: legacyMemberAccess,
      ...definition
    } = raw;
    if (
      legacyEnv !== undefined ||
      legacyHeaders !== undefined ||
      legacyMemberAccess !== undefined
    ) {
      // Removed single-scope field: strip it instead of echoing it back from a
      // hand-copied legacy file.
      requiresMigration = true;
    }
    definitions.servers[id] =
      definition as unknown as StoredMcpServerDefinition;
    const separated = rawSecretServers[id];
    const env =
      separated?.env ??
      (legacyEnv && typeof legacyEnv === 'object' && !Array.isArray(legacyEnv)
        ? (legacyEnv as Record<string, string>)
        : undefined);
    const headers =
      separated?.headers ??
      (legacyHeaders &&
      typeof legacyHeaders === 'object' &&
      !Array.isArray(legacyHeaders)
        ? (legacyHeaders as Record<string, string>)
        : undefined);
    if (env || headers) secrets.servers[id] = { env, headers };
  }
  if (requiresMigration) {
    persistMigratedStoreSync(definitions, secrets);
  }
  return { definitions, secrets };
}

/**
 * Load enabled MCP server configs from the single managed store.
 * Reads data/mcp-servers/servers.json.
 */
export function loadMcpServers(): Record<string, Record<string, unknown>> {
  const { definitions, secrets } = readStoredMcpServers();
  const merged = {
    servers: Object.fromEntries(
      Object.entries(definitions.servers).map(([id, definition]) => [
        id,
        { ...definition, ...(secrets.servers[id] ?? {}) },
      ]),
    ),
  };
  // Keep validation and runtime projection in one place. The temporary object
  // mirrors the historical servers.json shape without ever writing secrets
  // back into the definition file.
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, server] of Object.entries(merged.servers)) {
    if (!server.enabled) continue;
    const isHttpType = server.type === 'http' || server.type === 'sse';
    if (isHttpType) {
      if (!server.url) continue;
      result[name] = {
        type: server.type,
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0
          ? { headers: server.headers }
          : {}),
      };
      continue;
    }
    if (!server.command) continue;
    result[name] = {
      command: server.command,
      ...(server.args ? { args: server.args } : {}),
      ...(server.env && Object.keys(server.env).length > 0
        ? { env: server.env }
        : {}),
    };
  }
  return result;
}

export function resolveMcpPolicy(
  servers: Record<string, Record<string, unknown>>,
  policy: { mode: 'inherit' | 'custom' | 'disabled'; ids: string[] },
): { servers: Record<string, Record<string, unknown>>; missing: string[] } {
  if (policy.mode === 'disabled') return { servers: {}, missing: [] };
  if (policy.mode === 'inherit') {
    return { servers: { ...servers }, missing: [] };
  }

  const selected: Record<string, Record<string, unknown>> = {};
  const missing: string[] = [];
  for (const id of policy.ids) {
    if (!id || !Object.prototype.hasOwnProperty.call(servers, id)) {
      missing.push(id);
      continue;
    }
    selected[id] = servers[id];
  }
  return { servers: selected, missing };
}
