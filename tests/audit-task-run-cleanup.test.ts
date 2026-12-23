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

const uuid = (n: number | string) => `0000000${n}-0000-4000-8000-000000000000`;
const running = `task-run-${uuid(1)}-attempt-2`;
const foreign = `task-run-${uuid(2)}-attempt-1`;
const finished = `task-run-${uuid(3)}-attempt-1`;
const forged = 'task-forged';
// 不区分大小写的文件系统上，它指向同名小写目录。
const shouted = `task-run-${uuid('a')}-attempt-1`.toUpperCase();
const earlier = `task-run-${uuid(4)}-attempt-1`;
const rehomed = `task-run-${uuid(5)}-attempt-1`;
const unsafe = 'bad.name';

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
    for (const name of [
      forged,
      running,
      foreign,
      finished,
      shouted,
      earlier,
      rehomed,
      unsafe,
    ]) {
      plant(name, hostile);
    }
    const row = (
      status: string,
      attempt: number,
      folder: string,
      chatJid = `web:${folder}`,
    ) => ({
      status,
      attempt,
      definition_snapshot: { group_folder: folder, chat_jid: chatJid },
    });
    db.getTaskRunById.mockImplementation((id: string) =>
      id === uuid(1)
        ? row('running', 2, 'main')
        : id === uuid(2)
          ? // 会话已注册但在别的工作区：仍应拒绝。
            row('success', 1, 'other', 'web:victim')
          : id === uuid(3)
            ? row('success', 1, 'main')
            : id === uuid('a')
              ? row('running', 1, 'main')
              : id === uuid(4)
                ? row('retry_wait', 2, 'main')
                : id === uuid(5)
                  ? // folder 内没有 web: 会话时，运行落在 chat_jid 所在工作区。
                    row('success', 1, 'elsewhere', 'web:main')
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
      expect(fs.existsSync(runDir(earlier))).toBe(false);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.existsSync(runDir(running))).toBe(true);
    expect(fs.existsSync(runDir(foreign))).toBe(true);
    expect(fs.existsSync(runDir(shouted))).toBe(true);
    expect(fs.existsSync(runDir(unsafe))).toBe(true);
    expect(fs.existsSync(runDir(rehomed))).toBe(false);
    const cleaned = [forged, finished, earlier, rehomed];
    expect(db.deleteSession.mock.calls.sort()).toEqual(
      cleaned.map((name) => ['main', `task-${name}`]).sort(),
    );
    expect(db.deleteMessagesForChatJid.mock.calls.sort()).toEqual(
      cleaned.map((name) => [`web:main#task:${name}`]).sort(),
    );
    // retry_wait 的运行还没结束，不结算通知。
    expect(db.finalizeTaskRunNotificationIfPending.mock.calls.sort()).toEqual([
      [uuid(3)],
      [uuid(5)],
    ]);
  });
});
