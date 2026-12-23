/**
 * ISSUE-29：IPC 扫描与回执写入不跟随容器植入的符号链接。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ipc-symlink-')),
);
const ipc = path.join(root, 'data', 'ipc');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  DATA_DIR: path.join(root, 'data'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/db.js', () => ({
  deleteMessagesForChatJid: vi.fn(),
  deleteSession: vi.fn(),
  finalizeTaskRunNotificationIfPending: vi.fn(),
  getHomeGroup: () => undefined,
}));
vi.mock('../src/container-runner.js', () => ({
  cleanupContainerTaskRuntimeEnvDirs: vi.fn(),
}));

const { runIpcWatcher, closeIpcWatchers } =
  await import('../src/ipc/watcher.js');

afterAll(() => {
  closeIpcWatchers();
  fs.rmSync(root, { recursive: true, force: true });
});

function file(...parts: string[]): string {
  const p = path.join(...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '{}');
  return p;
}

function link(target: string, ...parts: string[]): void {
  const p = path.join(...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(target, p);
}

describe('IPC watcher', () => {
  test('leaves link targets alone and still consumes real files', async () => {
    const outside = path.join(root, 'outside');
    const victims = [
      file(outside, 'messages', 'victim.json'),
      file(outside, 'tasks', 'victim.json'),
      file(outside, 'agents', 'x', 'messages', 'victim.json'),
      file(outside, 'whole', 'messages', 'victim.json'),
      file(outside, 'leaf', 'victim.json'),
    ];
    link(path.join(outside, 'messages'), ipc, 'a', 'messages');
    link(path.join(outside, 'tasks'), ipc, 'b', 'tasks');
    link(path.join(outside, 'agents'), ipc, 'c', 'agents');
    link(path.join(outside, 'whole'), ipc, 'd', 'agents', 'y');
    link(
      path.join(outside, 'leaf', 'victim.json'),
      ipc,
      'e',
      'messages',
      'l.json',
    );
    const controls = [
      'a/tasks',
      'b/messages',
      'c/messages',
      'd/messages',
      'e/messages',
    ].map((dir) => file(ipc, dir, 'ok.json'));
    const processTaskIpc = vi.fn(async () => {});

    runIpcWatcher({
      isShuttingDown: () => false,
      getRegisteredGroups: () => ({}),
      cleanupStaleIpcMessageResults: async () => {},
      processTaskIpc,
      writeTaskResult: vi.fn(),
      writeIpcMessageResult: () => true,
    } as never);

    await vi.waitFor(() =>
      expect(controls.filter((p) => fs.existsSync(p))).toEqual([]),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(victims.filter((p) => !fs.existsSync(p))).toEqual([]);
    expect(
      fs.lstatSync(path.join(ipc, 'e', 'messages', 'l.json')).isSymbolicLink(),
    ).toBe(true);
    expect(processTaskIpc).toHaveBeenCalledTimes(1);
  });
});

describe('IPC receipts', () => {
  test('are not written through a symlinked directory', async () => {
    const { writeIpcResultFile } = await import('../src/ipc/safe-ipc-fs.js');
    const target = path.join(root, 'receipt-target');
    fs.mkdirSync(target);
    link(target, ipc, 'f', 'tasks');

    expect(() =>
      writeIpcResultFile(path.join(ipc, 'f', 'tasks', 'r.json'), '{}'),
    ).toThrow();
    expect(fs.readdirSync(target)).toEqual([]);

    const ok = path.join(ipc, 'g', 'message-results', 'r.json');
    writeIpcResultFile(ok, '{"success":true}');
    expect(fs.readFileSync(ok, 'utf8')).toBe('{"success":true}');
  });
});

describe('startup recovery and continuation requests', () => {
  const receipt = JSON.stringify({
    type: 'message',
    receipt: {
      deliveryId: 'd',
      chatJid: 'web:x',
      cursor: { timestamp: 't', id: 'i' },
    },
  });

  test('neither reads nor deletes through links', async () => {
    const { discardStartupTypedIpcDeliveries } =
      await import('../src/ipc-delivery-recovery.js');
    const outside = path.join(root, 'recovery-outside');
    const victims = [
      file(outside, 'input', 'v.json'),
      file(outside, 'agents', 'x', 'input', 'v.json'),
      file(outside, 'leaf', 'v.json'),
    ];
    for (const victim of victims) fs.writeFileSync(victim, receipt);
    const base = path.join(root, 'recovery-ipc');
    link(path.join(outside, 'input'), base, 'a', 'input');
    link(path.join(outside, 'agents'), base, 'b', 'agents');
    link(victims[2], base, 'c', 'input', 'l.json');

    expect(discardStartupTypedIpcDeliveries(base)).toEqual([]);
    expect(victims.filter((p) => !fs.existsSync(p))).toEqual([]);
  });

  test('ignores a continuation request that is a link', async () => {
    const { readContinuationRequest, TASK_CONTINUATION_FILE } =
      await import('../src/task-continuation.js');
    const target = path.join(root, 'secret.json');
    fs.writeFileSync(target, JSON.stringify({ reason: 'secret' }));
    link(target, root, 'run', TASK_CONTINUATION_FILE);

    expect(readContinuationRequest(path.join(root, 'run'))).toBeNull();
  });
});

describe('isolated run completion marker', () => {
  test('is neither written nor cleaned through a linked tasks-run', async () => {
    const {
      markIsolatedTaskRunIpcComplete,
      tryCleanupCompletedIsolatedTaskRunIpc,
    } = await import('../src/isolated-task-ipc.js');
    const target = path.join(root, 'marker-target');
    const kept = file(target, 'run1', 'keep.txt');
    link(target, ipc, 'h', 'tasks-run');
    const runDir = path.join(ipc, 'h', 'tasks-run', 'run1');
    const completion = {
      taskId: 't',
      taskRunId: 'run1',
      workspaceFolder: 'h',
      virtualChatJid: 'web:h#task:t',
      sessionAgentId: 'a',
    };

    expect(() => markIsolatedTaskRunIpcComplete(runDir, completion)).toThrow();
    expect(fs.readdirSync(target)).toEqual(['run1']);

    fs.writeFileSync(
      path.join(target, '.run-complete-run1.json'),
      JSON.stringify(completion),
    );
    expect(tryCleanupCompletedIsolatedTaskRunIpc(runDir)).toBe(false);
    expect(fs.existsSync(kept)).toBe(true);
  });
});
