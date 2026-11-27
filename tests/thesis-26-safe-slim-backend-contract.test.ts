import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * THESIS-26 B2/B3 删除契约：这些符号在 src/ 与 container/agent-runner/src/
 * 必须零出现（定义与调用都不再保留）。B4 的共享类型 IpcChannelOutboxDeliveryRef
 * 不在此清单，它改由 src/ipc/delivery-deps.ts 唯一定义。
 */
const REMOVED_SYMBOLS = [
  // B2
  'createSerializedAsyncTrigger',
  'SCHEDULER_POLL_INTERVAL',
  'escapeCsvField',
  // B3 db.ts
  'updateTaskRunNotification',
  'updateTaskWorkspace',
  'deleteTask',
  'claimTaskRunNotificationById',
  'deleteAllSessionsForFolder',
  'deleteSessionsByProviderId',
  'getAgentChannelMount',
  'clearSenderAllowlist',
  // B3 channel-reliability-store.ts
  'deleteChannelCursor',
  'getChannelInboxItem',
  'claimNextChannelTurnRun',
  'hasUncertainChannelOutbox',
  'claimNextChannelOutbox',
  // B3 memory-store.ts
  'getWorkspaceMemoryStore',
  'hasRecallableWorkspaceMemoryCanonicalKey',
  // B3 script-runner.ts
  'getActiveScriptCount',
  'terminateScriptsForOwner',
  // B3 runner ipc-delivery.ts
  'isHealthyInputTurnCompletion',
  'IpcTurnOutputCorrelation',
  'resolveLogicalQueryInputTurnId',
  'partitionIpcMessagesForLogicalTurn',
  'shouldAcceptIpcMessagesDuringQuery',
  'serializeIpcInputMessage',
  'requeueIpcInputMessages',
  // B3 channel-admission.ts
  'evaluateChannelAdmission',
  // B6 admin-host-only-runtime.ts
  'getRuntimeJidsForTargets',
] as const;

const root = path.resolve(import.meta.dirname, '..');

function listSources(relativeDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(path.join(root, dir), {
      withFileTypes: true,
    })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(rel);
      } else if (entry.name.endsWith('.ts')) {
        out.push(rel);
      }
    }
  };
  walk(relativeDir);
  return out;
}

const SOURCE_FILES = [
  ...listSources('src'),
  ...listSources('container/agent-runner/src'),
];
const SOURCE_TEXT = SOURCE_FILES.map((file) =>
  fs.readFileSync(path.join(root, file), 'utf8'),
).join('\n');

const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), 'utf8');

describe('THESIS-26 removed symbols stay removed (B2/B3/B6)', () => {
  for (const name of REMOVED_SYMBOLS) {
    test(`${name} has no declaration or call site in src/ or runner src/`, () => {
      expect(new RegExp(`\\b${name}\\b`).test(SOURCE_TEXT), name).toBe(false);
    });
  }
});

describe('THESIS-26 IPC delivery deps share one declaration (B4)', () => {
  test('IpcDeliveryDeps and IpcChannelOutboxDeliveryRef live in delivery-deps.ts only', () => {
    const deliveryDeps = read('src/ipc/delivery-deps.ts');
    expect(deliveryDeps).toMatch(/export interface IpcDeliveryDeps\b/);
    expect(deliveryDeps).toMatch(
      /export interface IpcChannelOutboxDeliveryRef\b/,
    );
    for (const file of [
      'src/ipc/watcher.ts',
      'src/ipc/message-delivery.ts',
      'src/ipc/image-delivery.ts',
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(
        /interface IpcChannelOutboxDeliveryRef\b/,
      );
      expect(source, file).toContain("from './delivery-deps.js'");
    }
  });

  test('watcher extends the shared deps and delivery inputs Pick from it', () => {
    expect(read('src/ipc/watcher.ts')).toMatch(
      /interface IpcWatcherDeps\s+extends\s+IpcDeliveryDeps\b/,
    );
    expect(read('src/ipc/message-delivery.ts')).toMatch(
      /interface IpcSendMessageInput\s+extends\s+IpcSendItem,\s*IpcDeliveryDeps\b/,
    );
    expect(read('src/ipc/image-delivery.ts')).toMatch(
      /interface IpcSendImageInput\s+extends\s+IpcSendItem,\s*IpcSendImageDeps\b/,
    );
    expect(read('src/ipc/delivery-deps.ts')).toMatch(
      /export type IpcSendImageDeps = Pick<\s*IpcDeliveryDeps,/,
    );
  });
});
