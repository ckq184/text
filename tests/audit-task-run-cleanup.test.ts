/**
 * ISSUE-39：隔离任务清理不信任完成标记的内容。
 * 只操作本测试自建的临时目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'audit-task-cleanup-')),
);
// 多套一层：即使清理越界，也仍在本测试的临时目录内。
const data = path.join(root, 'nest', 'data');
const ipc = path.join(data, 'ipc');

const db = vi.hoisted(() => ({
  deleteMessagesForChatJid: vi.fn(),
  deleteSession: vi.fn(),
  finalizeTaskRunNotificationIfPending: vi.fn(),
  getHomeGroup: () => undefined,
  getTaskRunById: vi.fn(),
}));

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  DATA_DIR: data,
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/db.js', () => db);
vi.mock('../src/container-runner.js', () => ({
  cleanupContainerTaskRuntimeEnvDirs: vi.fn(),
}));

const { runIpcWatcher, closeIpcWatchers } =
  await import('../src/ipc/watcher.js');

afterAll(() => {
  closeIpcWatchers();
  fs.rmSync(root, { recursive: true, force: true });
});

const uuid = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
const running = `task-run-${uuid(1)}-attempt-2`;
const foreign = `task-run-${uuid(2)}-attempt-1`;
const finished = `task-run-${uuid(3)}-attempt-1`;
const forged = 'task-forged';

const runDir = (name: string) => path.join(ipc, 'main', 'tasks-run', name);

function plant(name: string, content: Record<string, unknown>): void {
  fs.mkdirSync(runDir(name), { recursive: true });
  fs.writeFileSync(
    path.join(ipc, 'main', 'tasks-run', `.run-complete-${name}.json`),
    JSON.stringify({ taskRunId: name, workspaceFolder: 'main', ...content }),
  );
}

describe('isolated task run cleanup', () => {
  test('derives every target from the namespace and the database', async () => {
    const sentinel = path.join(data, 'keep.txt');
    fs.mkdirSync(path.join(data, 'sessions', 'main', 'agents'), {
      recursive: true,
    });
    fs.writeFileSync(sentinel, 'keep');
    const hostile = {
      sessionAgentId: '../../..',
      virtualChatJid: 'web:victim',
      durableRunId: 'victim-run',
    };
    for (const name of [forged, running, foreign, finished]) {
      plant(name, hostile);
    }
    const row = (status: string, attempt: number, folder: string) => ({
      status,
      attempt,
      definition_snapshot: { group_folder: folder },
    });
    db.getTaskRunById.mockImplementation((id: string) =>
      id === uuid(1)
        ? row('running', 2, 'main')
        : id === uuid(2)
          ? row('success', 1, 'other')
          : id === uuid(3)
            ? row('success', 1, 'main')
            : undefined,
    );

    runIpcWatcher({
      isShuttingDown: () => false,
      getRegisteredGroups: () => ({
        'web:main': { name: 'm', folder: 'main', added_at: '' },
        'web:victim': { name: 'v', folder: 'victim', added_at: '' },
      }),
      cleanupStaleIpcMessageResults: async () => {},
      processTaskIpc: vi.fn(),
      writeTaskResult: vi.fn(),
      writeIpcMessageResult: () => true,
    } as never);

    await vi.waitFor(() => {
      expect(fs.existsSync(runDir(forged))).toBe(false);
      expect(fs.existsSync(runDir(finished))).toBe(false);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.existsSync(runDir(running))).toBe(true);
    expect(fs.existsSync(runDir(foreign))).toBe(true);
    expect(db.deleteSession.mock.calls.sort()).toEqual(
      [
        ['main', `task-${finished}`],
        ['main', `task-${forged}`],
      ].sort(),
    );
    expect(db.deleteMessagesForChatJid.mock.calls.sort()).toEqual(
      [[`web:main#task:${finished}`], [`web:main#task:${forged}`]].sort(),
    );
    expect(db.finalizeTaskRunNotificationIfPending.mock.calls).toEqual([
      [uuid(3)],
    ]);
  });
});
