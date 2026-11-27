/**
 * THESIS-34：send_file 的任务广播分支。`resolveTaskRoutingDecision` 不再因为
 * 来源行缺 created_by 而退回 none，所以广播分支必须自己处理“来源没有
 * created_by”：不崩、不广播，并且请求仍以 skipped 成功收尾，而不是悬空。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const tmpGroups = fs.mkdtempSync(path.join(os.tmpdir(), 'file-delivery-'));
const SOURCE_FOLDER = 'ws-source';

vi.mock('../src/config.js', () => ({ GROUPS_DIR: tmpGroups }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock('../src/web.js', () => ({ broadcastToWebClients: vi.fn() }));
vi.mock('../src/im-manager.js', () => ({
  imManager: { sendMessage: vi.fn(async () => {}) },
}));
vi.mock('../src/db.js', () => ({
  getTaskById: () => ({
    id: 'task-1',
    chat_jid: 'web:home',
    notify_channels: null,
  }),
}));

const { processIpcSendFile } = await import('../src/ipc/file-delivery.js');

type Attempt = { channel: string };

function buildInput(createdBy: string | undefined) {
  const results: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const broadcastToOwnerIMChannels = vi.fn(
    (
      _userId: string,
      _folder: string,
      _already: Set<string>,
      sendFn: (jid: string) => void,
    ) => sendFn('feishu:oc_bound'),
  );
  const settle = vi.fn(async (_runId: string | null, attempts: Attempt[]) => ({
    accepted: true,
    receipt: { status: attempts.length > 0 ? 'success' : 'skipped' },
  }));
  const input = {
    data: {
      requestId: 'req-1',
      chatJid: 'web:home',
      filePath: 'report.txt',
      fileName: 'report.txt',
      taskId: 'task-1',
    },
    sourceGroup: SOURCE_FOLDER,
    isHome: true,
    sourceGroupEntry: {
      name: 'Source',
      folder: SOURCE_FOLDER,
      added_at: new Date(0).toISOString(),
      ...(createdBy ? { created_by: createdBy } : {}),
    },
    tasksDir: path.join(tmpGroups, 'tasks'),
    ipcAgentId: null,
    ipcTaskId: null,
    durableTaskRunId: null,
    broadcastFolder: SOURCE_FOLDER,
    writeTaskResult: (
      _dir: string,
      type: string,
      _id: unknown,
      payload: Record<string, unknown>,
    ) => {
      results.push({ type, payload });
    },
    taskRunAcceptsLateIpcOutput: () => true,
    getIpcDeliveryTargetGroup: () => undefined,
    canSendCrossGroupMessage: () => true,
    resolveImRoute: () => null,
    channelOutboxRefForInput: () => undefined,
    sendImWithRetry: async () => true,
    sendTaskFileWithRetry: async () => true,
    broadcastToOwnerIMChannels,
    settleAndRecordTaskIpcDeliveries: settle,
    REPLY_LIMIT_REACHED_ERROR: 'reply limit',
    findFileInSubdirs: () => null,
  };
  return { input, results, broadcastToOwnerIMChannels, settle };
}

beforeEach(() => {
  fs.mkdirSync(path.join(tmpGroups, SOURCE_FOLDER), { recursive: true });
  fs.writeFileSync(path.join(tmpGroups, SOURCE_FOLDER, 'report.txt'), 'hello');
});

afterAll(() => {
  fs.rmSync(tmpGroups, { recursive: true, force: true });
});

describe('send_file task broadcast', () => {
  test('fans out through the source row created_by and reports success', async () => {
    const { input, results, broadcastToOwnerIMChannels, settle } =
      buildInput('account-1');
    await processIpcSendFile(input as never);

    expect(broadcastToOwnerIMChannels).toHaveBeenCalledTimes(1);
    expect(broadcastToOwnerIMChannels.mock.calls[0][0]).toBe('account-1');
    expect(settle.mock.calls[0][1]).toHaveLength(1);
    expect(results).toEqual([
      { type: 'send_file', payload: { success: true } },
    ]);
  });

  test('a source row without created_by neither crashes nor broadcasts, and the request still finishes as skipped', async () => {
    const { input, results, broadcastToOwnerIMChannels, settle } =
      buildInput(undefined);
    await processIpcSendFile(input as never);

    expect(broadcastToOwnerIMChannels).not.toHaveBeenCalled();
    expect(settle.mock.calls[0][1]).toHaveLength(0);
    expect(results).toEqual([
      { type: 'send_file', payload: { success: true } },
    ]);
  });
});
