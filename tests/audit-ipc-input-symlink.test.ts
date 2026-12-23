/**
 * ISSUE-38：主服务写 IPC（input、建目录）不穿过容器植入的链接。
 * 只操作本测试自建的临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ipc-input-')),
);
const ipc = path.join(root, 'data', 'ipc');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  DATA_DIR: path.join(root, 'data'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/container-runner.js', () => ({ killProcessTree: vi.fn() }));
vi.mock('../src/runtime-config.js', () => ({
  getSystemSettings: () => ({ maxConcurrentContainers: 20 }),
}));
vi.mock('../src/db.js', () => ({ getTaskById: () => undefined }));

const { GroupQueue } = await import('../src/group-queue.js');
const { ensureAgentDirectories } = await import('../src/utils.js');
const { writeIpcResultFile } = await import('../src/ipc/safe-ipc-fs.js');
const { markIsolatedTaskRunIpcComplete } =
  await import('../src/isolated-task-ipc.js');

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function outsideDir(name: string): string {
  const dir = path.join(root, 'outside', name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function link(target: string, ...parts: string[]): void {
  const p = path.join(...parts);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(target, p);
}

function activeQueue(folder: string) {
  const queue = new GroupQueue() as any;
  const jid = `web:${folder}`;
  const state = queue.getGroup(jid);
  Object.assign(state, {
    active: true,
    groupFolder: folder,
    queryInFlight: true,
    queryId: 'q',
  });
  return { queue, jid, state };
}

function signalEverything(folder: string) {
  const { queue, jid, state } = activeQueue(folder);
  const results = [
    queue.sendMessage(jid, 'hello'),
    queue.interruptQuery(jid),
    queue.writeDrainSentinel(state),
  ];
  queue.closeStdin(jid);
  return { queue, results };
}

const names = ['_close', '_drain', '_interrupt'];

describe('GroupQueue input writes', () => {
  test('normal delivery and repeated sentinels keep working', () => {
    signalEverything('ok');
    const { results } = signalEverything('ok');
    expect(results).toEqual(['sent', true, true]);
    const input = fs.readdirSync(path.join(ipc, 'ok', 'input'));
    expect(input).toEqual(expect.arrayContaining(names));
    expect(input.filter((f) => f.endsWith('.json'))).toHaveLength(2);
  });

  test('writes and deletes nothing through a linked input directory', () => {
    const target = outsideDir('input');
    fs.writeFileSync(path.join(target, '_close'), 'keep');
    link(target, ipc, 'linked', 'input');

    const { queue, results } = signalEverything('linked');
    queue.cleanupIpcSentinels('linked');

    expect(results).toEqual(['no_active', false, false]);
    expect(fs.readdirSync(target)).toEqual(['_close']);
    expect(fs.readFileSync(path.join(target, '_close'), 'utf8')).toBe('keep');
  });

  test('replaces a linked sentinel without touching its target', () => {
    const target = outsideDir('leaf');
    for (const name of names) {
      fs.writeFileSync(path.join(target, name), 'keep');
      link(path.join(target, name), ipc, 'leaf', 'input', name);
    }

    signalEverything('leaf');

    for (const name of names) {
      expect(fs.readFileSync(path.join(target, name), 'utf8')).toBe('keep');
      expect(fs.lstatSync(path.join(ipc, 'leaf', 'input', name)).isFile()).toBe(
        true,
      );
    }
  });
});

describe('IPC directory creation', () => {
  test('creates nothing through a linked parent', () => {
    const target = outsideDir('agents');
    link(target, ipc, 'dirs', 'agents');
    link(target, ipc, 'dirs', 'tasks-run');
    link(target, ipc, 'dirs', 'linked');

    expect(() => ensureAgentDirectories('dirs', 'a1')).toThrow();
    expect(() =>
      writeIpcResultFile(path.join(ipc, 'dirs', 'linked', 'x', 'r.json'), '{}'),
    ).toThrow();
    const mark = () =>
      markIsolatedTaskRunIpcComplete(path.join(ipc, 'dirs', 'tasks-run', 'r'), {
        taskId: 't',
        taskRunId: 'r',
        workspaceFolder: 'dirs',
        virtualChatJid: 'web:dirs#task:r',
        sessionAgentId: 'task-r',
      });
    expect(mark).toThrow();
    expect(fs.readdirSync(target)).toEqual([]);
  });

  test('still creates real agent directories', () => {
    ensureAgentDirectories('fresh', 'a1');
    for (const sub of ['input', 'messages', 'tasks']) {
      expect(
        fs.statSync(path.join(ipc, 'fresh', 'agents', 'a1', sub)).isDirectory(),
      ).toBe(true);
    }
  });

  test('container-runner creates IPC directories only through the guard', () => {
    const source = fs.readFileSync('src/container-runner.ts', 'utf8');
    expect(source).not.toMatch(/mkdirSync\(path\.join\(groupIpcDir/);
    expect(source).toMatch(/ensureIpcDir\(groupIpcDir\);\s+mkdirForContainer/);
    expect(source.match(/ensureIpcDir\(/g)?.length).toBeGreaterThanOrEqual(3);
  });
});
