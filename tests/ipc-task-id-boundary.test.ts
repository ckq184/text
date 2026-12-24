/**
 * ISSUE-83：data.taskId 由智能体填写。指向别的工作区的任务时，
 * 消息、图片、文件都不能发到那个任务的聊天。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const tmpGroups = fs.mkdtempSync(path.join(os.tmpdir(), 'task-id-boundary-'));
fs.mkdirSync(path.join(tmpGroups, 'guest'), { recursive: true });
fs.writeFileSync(path.join(tmpGroups, 'guest', 'a.txt'), 'hello');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  GROUPS_DIR: tmpGroups,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock('../src/web.js', () => ({
  broadcastToWebClients: vi.fn(),
  broadcastNewMessage: vi.fn(),
}));
vi.mock('../src/im-manager.js', () => ({
  imManager: { sendMessage: vi.fn(async () => {}) },
}));
vi.mock('../src/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  getTaskById: (id: string) => ({
    id,
    group_folder: id === 'own' ? 'guest' : 'home',
    chat_jid: `feishu:oc_${id}`,
    notify_channels: null,
  }),
  getAgent: () => undefined,
  getSessionChannelOwner: () => undefined,
  ensureChatExists: () => {},
  storeMessageDirect: () => 'ts',
}));

const { processIpcSendMessage } =
  await import('../src/ipc/message-delivery.js');
const { processIpcSendImage } = await import('../src/ipc/image-delivery.js');
const { processIpcSendFile } = await import('../src/ipc/file-delivery.js');

async function targets(
  run: (input: never) => Promise<unknown>,
  taskId: string,
  data: Record<string, unknown>,
): Promise<string[]> {
  const sent: string[] = [];
  const input = {
    data: { chatJid: 'web:guest', requestId: 'r1', taskId, ...data },
    file: 'f.json',
    filePath: path.join(tmpGroups, 'ipc.json'),
    messageRequestId: 'r1',
    messageResultsDir: tmpGroups,
    tasksDir: tmpGroups,
    sourceGroup: 'guest',
    sourceGroupEntry: { folder: 'guest', created_by: 'owner' },
    ipcAgentId: null,
    ipcTaskId: null,
    durableTaskRunId: null,
    isHome: false,
    broadcastFolder: 'guest',
    activeImReplyRoutes: new Map(),
    getIpcDeliveryTargetGroup: () => undefined,
    canSendCrossGroupMessage: () => true,
    taskRunAcceptsLateIpcOutput: () => true,
    writeIpcMessageResult: () => true,
    writeTaskResult: () => {},
    isRetryDuplicateIpcSend: () => false,
    recordSuccessfulIpcSend: () => {},
    resolveImRoute: () => null,
    resolveIpcOutputRuntimeChatJid: () => 'web:guest',
    resolveIpcOutputWorkspaceJid: () => 'web:guest',
    sendMessageWithOutcome: async () => ({}),
    extractFeishuCardText: (t: string) => t,
    extractLocalImImagePaths: () => [],
    channelOutboxRefForInput: () => undefined,
    sendImWithRetry: async () => true,
    sendTaskImageWithRetry: async () => true,
    sendTaskFileWithRetry: async () => true,
    broadcastToOwnerIMChannels: () => {},
    findFileInSubdirs: () => null,
    settleAndRecordTaskIpcDeliveries: async (
      _run: unknown,
      attempts: Array<{ payload: { targetJid: string } }>,
    ) => {
      sent.push(...attempts.map((a) => a.payload.targetJid));
      return { accepted: true, receipt: { status: 'success' } };
    },
  };
  await run(input as never);
  return sent;
}

afterAll(() => fs.rmSync(tmpGroups, { recursive: true, force: true }));

describe.each([
  ['message', processIpcSendMessage, { type: 'message', text: 'hi' }],
  ['image', processIpcSendImage, { type: 'image', imageBase64: 'aGk=' }],
  ['file', processIpcSendFile, { filePath: 'a.txt', fileName: 'a.txt' }],
] as const)('send %s with a taskId', (_name, run, data) => {
  test("another workspace's task is ignored", async () => {
    expect(await targets(run, 'foreign', { ...data })).toEqual([]);
  });

  test("the workspace's own task is still delivered", async () => {
    expect(await targets(run, 'own', { ...data })).toEqual(['feishu:oc_own']);
  });
});
