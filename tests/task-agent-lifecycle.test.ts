/**
 * 网页子代理卡片一直「执行中」：
 * - runner 把 toolcall_end（参数写完）当成工具结束，任务秒变 completed，
 *   随后的 tool_execution_start 又广播 running，真正结束时再无广播；
 * - 打断时真正的 tool_use_end 被 steer 抑制丢掉。
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';

import { PiRuntimeSession } from '../container/agent-runner/src/runtime/pi/pi-session.js';
import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-agent-test-'));
const tmpStoreDir = path.join(tmpDir, 'db');
const tmpGroupsDir = path.join(tmpDir, 'groups');
fs.mkdirSync(tmpStoreDir, { recursive: true });
fs.mkdirSync(tmpGroupsDir, { recursive: true });

vi.mock('../src/config.js', async () => ({
  STORE_DIR: tmpStoreDir,
  GROUPS_DIR: tmpGroupsDir,
}));

const {
  initDatabase,
  closeDatabase,
  createAgent,
  getAgent,
  closeRunningTaskAgents,
} = await import('../src/db.js');

beforeAll(() => {
  initDatabase();
});

afterAll(() => {
  closeDatabase();
  removeTmpDirRecursive(tmpDir);
});

test('一次工具调用只在执行完毕时结束', () => {
  let emit!: (event: AgentSessionEvent) => void;
  const session = new PiRuntimeSession(
    {
      sessionId: 's1',
      subscribe: (listener: typeof emit) => {
        emit = listener;
        return () => {};
      },
    } as never,
    undefined,
    () => {},
  );
  const seen: string[] = [];
  session.subscribe((event) => seen.push(event.type));

  const toolCall = { type: 'toolCall', id: 'tc-1', name: 'Agent' };
  const partial = { role: 'assistant', content: [toolCall] };
  for (const assistantMessageEvent of [
    { type: 'toolcall_start', contentIndex: 0, partial },
    { type: 'toolcall_end', contentIndex: 0, toolCall, partial },
  ]) {
    emit({ type: 'message_update', assistantMessageEvent } as never);
  }
  emit({
    type: 'tool_execution_start',
    toolCallId: 'tc-1',
    toolName: 'Agent',
    args: {},
  } as never);
  expect(seen).toEqual(['tool_start', 'tool_start']);

  emit({
    type: 'tool_execution_end',
    toolCallId: 'tc-1',
    toolName: 'Agent',
    result: 'ok',
    isError: false,
  } as never);
  expect(seen).toEqual(['tool_start', 'tool_start', 'tool_end']);
});

describe('轮次结束时收尾子代理记录', () => {
  const seed = (
    id: string,
    status: 'running' | 'completed',
    jid = 'web:main',
  ) =>
    createAgent({
      id,
      group_folder: 'main',
      chat_jid: jid,
      name: id,
      prompt: '',
      status,
      kind: 'task',
      created_by: null,
      created_at: new Date().toISOString(),
      completed_at: null,
      result_summary: null,
      last_im_jid: null,
      spawned_from_jid: null,
    });

  test('只收尾本聊天里仍在运行的记录', () => {
    seed('running', 'running');
    seed('done', 'completed');
    seed('other-chat', 'running', 'web:other');

    const closed = closeRunningTaskAgents(
      ['running', 'done', 'other-chat', 'missing'],
      'web:main',
      'error',
      '任务被中断',
    );

    expect(closed.map((a) => [a.id, a.status, a.result_summary])).toEqual([
      ['running', 'error', '任务被中断'],
    ]);
    expect(getAgent('running')?.status).toBe('error');
    expect(getAgent('other-chat')?.status).toBe('running');
  });

  test('被打断和正常完成两条路径都会调用收尾', () => {
    const host = fs.readFileSync(
      path.resolve(__dirname, '../src/index.ts'),
      'utf8',
    );
    expect(host).toMatch(
      /statusText === 'interrupted'\s*\) \{\s*(\/\/[^\n]*\n\s*)?closeQueryTasks\('error'/,
    );
    expect(host).toMatch(
      /if \(result\.inputTurnCompleted\) \{\s*closeQueryTasks\('completed'/,
    );
  });
});
