/**
 * ISSUE-45: runs the real runner process against a local fake provider. A
 * `_drain` must let the current answer finish, a close or stop must work even
 * when it arrives before Pi has started the run, and the process must exit
 * once its loop returns.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const TOOL_SECONDS = 2;
const runnerEntry = path.resolve('container/agent-runner/src/pi-index.ts');

let root: string;
let inputDir: string;
let server: http.Server;
let runner: ChildProcess | undefined;
let modelCalls: number;
let requests: string[];

/** First call asks for a slow shell command; the next one answers. */
function reply(call: number, res: http.ServerResponse): void {
  const block =
    call === 1
      ? {
          start: { type: 'tool_use', id: 'tool-1', name: 'bash', input: {} },
          delta: {
            type: 'input_json_delta',
            partial_json: JSON.stringify({ command: `sleep ${TOOL_SECONDS}` }),
          },
          stop: 'tool_use',
        }
      : {
          start: { type: 'text', text: '' },
          delta: { type: 'text_delta', text: '完成' },
          stop: 'end_turn',
        };
  const events = [
    {
      type: 'message_start',
      message: {
        id: `msg-${call}`,
        type: 'message',
        role: 'assistant',
        model: 'fake',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: block.start },
    { type: 'content_block_delta', index: 0, delta: block.delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: block.stop },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

function startRunner(env: Record<string, string> = {}) {
  const outputs: Array<Record<string, any>> = [];
  const log = { stderr: '' };
  let buffer = '';
  const child = spawn(process.execPath, ['--import', 'tsx', runnerEntry], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      CLAUDE_CONFIG_DIR: path.join(root, '.claude'),
      CKQCLAW_WORKSPACE_IPC: path.join(root, 'ipc'),
      CKQCLAW_WORKSPACE_GROUP: path.join(root, 'group'),
      CKQCLAW_CLAUDE_ENDPOINT_KIND: 'custom',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ANTHROPIC_API_KEY: 'test-key',
      ANTHROPIC_MODEL: 'fake',
      ...env,
    },
  });
  runner = child;
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const parts = buffer.split('---CKQCLAW_OUTPUT_END---');
    buffer = parts.pop()!;
    for (const part of parts) {
      outputs.push(
        JSON.parse(part.split('---CKQCLAW_OUTPUT_START---')[1]!.trim()),
      );
    }
  });
  child.stderr.on('data', (chunk) => (log.stderr += chunk));
  const exited = new Promise<number | null>((resolve) =>
    child.on('exit', resolve),
  );
  child.stdin.end(
    JSON.stringify({
      prompt: '运行命令后回复完成',
      groupFolder: 'main',
      chatJid: 'web:main',
      turnId: 'turn-1',
    }),
  );
  return { outputs, log, exited };
}

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const sentinel = (name: string) =>
  fs.writeFileSync(path.join(inputDir, name), '');

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-sentinels-'));
  inputDir = path.join(root, 'ipc', 'input');
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'group'));
  fs.mkdirSync(path.join(root, '.claude'));
  modelCalls = 0;
  requests = [];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests.push(body);
      reply(++modelCalls, res);
    });
  });
  // Providers keep idle connections open for minutes; that must not hold the
  // finished runner process.
  server.keepAliveTimeout = 60_000;
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
});

afterEach(async () => {
  if (runner && runner.exitCode === null) runner.kill('SIGKILL');
  runner = undefined;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('agent runner sentinels', () => {
  test('a drain that arrives first lets the answer finish, then exits', async () => {
    sentinel('_drain');
    const { outputs, exited, log } = startRunner();
    const code = await exited;
    expect(
      outputs.filter((o) => o.status === 'success').map((o) => o.result),
      log.stderr,
    ).toEqual(['完成']);
    expect(outputs.some((o) => o.status === 'closed')).toBe(false);
    expect(code).toBe(0);
  }, 15_000);

  test('a close that arrives before the run starts still aborts it', async () => {
    sentinel('_close');
    const { outputs, exited } = startRunner();
    const code = await exited;
    expect(outputs.at(-1)?.status).toBe('closed');
    expect(outputs.some((o) => o.status === 'success')).toBe(false);
    expect(modelCalls).toBeLessThan(2);
    expect(code).toBe(0);
  }, 15_000);

  test('a stop aborts the running command and keeps the runner usable', async () => {
    const { outputs, exited } = startRunner();
    await until(() => modelCalls === 1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const stoppedAt = Date.now();
    sentinel('_interrupt');
    await until(() =>
      outputs.some((o) => o.streamEvent?.statusText === 'interrupted'),
    );
    expect(Date.now() - stoppedAt).toBeLessThan(1000);
    fs.writeFileSync(
      path.join(inputDir, '1.json'),
      JSON.stringify({ type: 'message', text: '还在吗' }),
    );
    await until(() => outputs.some((o) => o.status === 'success'));
    sentinel('_drain');
    expect(await exited).toBe(0);
  }, 15_000);

  test('ISSUE-72: a stop left over after the turn does not cancel the next message', async () => {
    const { outputs, exited } = startRunner();
    const results = () => outputs.filter((o) => o.status === 'success');
    await until(() => results().length === 1, 30_000);
    sentinel('_interrupt');
    await until(() => !fs.existsSync(path.join(inputDir, '_interrupt')), 3_000);
    fs.writeFileSync(
      path.join(inputDir, '1.json'),
      JSON.stringify({ type: 'message', text: 'next-question' }),
    );
    await until(() => results().length === 2);
    expect(
      outputs.some((o) => o.streamEvent?.statusText === 'interrupted'),
    ).toBe(false);
    sentinel('_drain');
    expect(await exited).toBe(0);
  }, 60_000);

  test('ISSUE-53: input that arrives during a turn gets its own turn', async () => {
    const { outputs, exited } = startRunner();
    // Runner start-up alone can pass 10s when the whole suite is running.
    await until(() => modelCalls === 1, 30_000);
    fs.writeFileSync(
      path.join(inputDir, '1.json'),
      JSON.stringify({ type: 'message', text: 'second-question' }),
    );
    const results = () => outputs.filter((o) => o.status !== 'stream');
    await until(() => results().length === 2, 30_000);
    // The host must not treat the runner as idle while the file is waiting.
    expect(results().map((o) => [o.status, o.queryIdle])).toEqual([
      ['success', false],
      ['success', true],
    ]);
    expect(modelCalls).toBe(3);
    expect(requests[1]).not.toContain('second-question');
    expect(requests[2]).toContain('second-question');
    sentinel('_drain');
    expect(await exited).toBe(0);
  }, 60_000);

  test('ISSUE-54: the system prompt carries the true security and web rules', async () => {
    sentinel('_drain');
    await startRunner().exited;
    expect(requests[0]).toContain('不可信内容');
    expect(requests[0]).toContain('没有任何机制会拦截');
    expect(requests[0]).not.toContain('运行时强制');
  }, 15_000);

  test("ISSUE-54: CKQClaw's own AGENTS.md stays out, the workspace's stays in", async () => {
    // A host workspace under data/groups sits below the CKQClaw checkout.
    const workspace = fs.mkdtempSync(path.resolve('.tmp-issue54-'));
    try {
      fs.writeFileSync(
        path.join(workspace, 'AGENTS.md'),
        'workspace-own-rules',
      );
      sentinel('_drain');
      await startRunner({ CKQCLAW_WORKSPACE_GROUP: workspace }).exited;
      expect(requests[0]).toContain('workspace-own-rules');
      expect(requests[0]).not.toContain('受约束的实现者');
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  }, 15_000);

  test("ISSUE-54: a custom workspace still inherits its project's AGENTS.md", async () => {
    fs.writeFileSync(path.join(root, 'AGENTS.md'), 'parent-project-rules');
    sentinel('_drain');
    await startRunner().exited;
    expect(requests[0]).toContain('parent-project-rules');
  }, 15_000);

  test('ISSUE-47: a missing model reaches stderr, where the host reads it', async () => {
    const { exited, log } = startRunner({ ANTHROPIC_BASE_URL: '' });
    expect(await exited).toBe(1);
    expect(log.stderr).toContain('requires ANTHROPIC_BASE_URL');
  }, 15_000);
});
