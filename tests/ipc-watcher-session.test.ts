/**
 * ISSUE-63：会话（agents/<id>）的 IPC 请求靠目录监听处理，不等 5 秒兜底扫描。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'ipc-watcher-session-')),
);
const ipc = path.join(root, 'data', 'ipc', 'ws');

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

const { runIpcWatcher, watchIpcGroup, unwatchIpcGroup, closeIpcWatchers } =
  await import('../src/ipc/watcher.js');

// 记录每个目录监听是否还开着。
const open = new Set<string>();
const realWatch = fs.watch;
vi.spyOn(fs, 'watch').mockImplementation(((dir: string, listener: any) => {
  const watcher = realWatch(dir, listener);
  const close = watcher.close.bind(watcher);
  watcher.close = () => {
    open.delete(dir);
    close();
  };
  open.add(dir);
  return watcher;
}) as typeof fs.watch);

const seen: Array<string | null> = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<boolean> {
  for (let i = 0; i < 100 && !check(); i++) await sleep(20);
  return check();
}

let n = 0;
/** 写一个请求文件，返回它是否在兜底扫描周期之内被处理。 */
async function delivered(agentId: string): Promise<boolean> {
  const dir = path.join(ipc, 'agents', agentId, 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `r${++n}.json`);
  fs.writeFileSync(file, '{}');
  return (await until(() => !fs.existsSync(file))) && seen.includes(agentId);
}

beforeAll(async () => {
  // 停掉 5 秒兜底扫描，只剩目录监听。
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  fs.mkdirSync(path.join(ipc, 'agents', 'old', 'tasks'), { recursive: true });
  runIpcWatcher({
    isShuttingDown: () => false,
    getRegisteredGroups: () => ({}),
    cleanupStaleIpcMessageResults: async () => {},
    processTaskIpc: async (
      _data: unknown,
      _group: string,
      _home: boolean,
      _entry: unknown,
      _dir: string,
      agentId: string | null,
    ) => {
      seen.push(agentId);
    },
    writeTaskResult: vi.fn(),
    writeIpcMessageResult: () => true,
  } as never);
  await sleep(300);
  watchIpcGroup('ws');
  await sleep(300);
});
afterAll(() => {
  closeIpcWatchers();
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('会话 IPC 监听', () => {
  test('开始监听前就有的会话', async () => {
    expect(await delivered('old')).toBe(true);
  });

  test('开始监听之后才建的会话', async () => {
    fs.mkdirSync(path.join(ipc, 'agents', 'new'), { recursive: true });
    await sleep(500);
    expect(await delivered('new')).toBe(true);
  });

  test('会话目录里的链接不监听', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.mkdirSync(path.join(ipc, 'agents', 'linked'));
    fs.symlinkSync(outside, path.join(ipc, 'agents', 'linked', 'messages'));
    await sleep(500);
    expect(open.has(path.join(ipc, 'agents', 'linked', 'messages'))).toBe(
      false,
    );
  });

  test('会话删除后释放监听，停止监听时全部释放', async () => {
    const tasks = path.join(ipc, 'agents', 'old', 'tasks');
    expect(open.has(tasks)).toBe(true);
    fs.rmSync(path.join(ipc, 'agents', 'old'), { recursive: true });
    expect(await until(() => !open.has(tasks))).toBe(true);

    unwatchIpcGroup('ws');
    expect([...open]).toEqual([]);
  });
});
