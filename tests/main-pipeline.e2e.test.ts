/**
 * ISSUE-68: the only test that runs the main message pipeline of src/index.ts.
 * Real server + real host agent-runner; only the model (a local HTTP server)
 * and the chat-app transport are fake. Also covers ISSUE-67, whose sender lives
 * inside main() and cannot be imported.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';

const repo = fileURLToPath(new URL('..', import.meta.url));
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const src = (file: string) => pathToFileURL(path.join(repo, 'src', file)).href;

let root = '';
let port = 0;
let server: ChildProcess | undefined;
let log = '';
let cookie = '';
const modelCalls: string[] = [];

const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    modelCalls.push(body);
    // Keyed on the newest marker: a session never sees the main chat's text.
    const text = body.includes('PING-SESSION') ? 'PONG-SESSION' : 'PONG-MAIN';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      {
        type: 'message_start',
        message: {
          id: `m${modelCalls.length}`,
          type: 'message',
          role: 'assistant',
          model: 'fake',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
});

const listen = (s: net.Server) =>
  new Promise<number>((resolve) =>
    s.listen(0, '127.0.0.1', () =>
      resolve((s.address() as net.AddressInfo).port),
    ),
  );

async function api(method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { 'content-type': 'application/json', cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return JSON.parse(text);
}

async function until<T>(what: string, probe: () => Promise<T> | T) {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(100)) {
    const value = await Promise.resolve()
      .then(probe)
      .catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`timed out: ${what}\n${log.slice(-4000)}`);
}

async function startServer() {
  server = spawn(
    process.execPath,
    [
      '--import',
      tsx,
      '--import',
      './fake-im.mjs',
      path.join(repo, 'src/index.ts'),
    ],
    {
      cwd: root,
      // Minimal env: no real keys, and the stubs hide the machine's processes.
      env: {
        PATH: [
          path.join(root, 'bin'),
          path.dirname(process.execPath),
          '/usr/bin',
          '/bin',
        ].join(path.delimiter),
        SystemRoot: process.env.SystemRoot,
        HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'),
        WEB_PORT: String(port),
      },
    },
  );
  server.stdout!.on('data', (chunk) => (log += chunk));
  server.stderr!.on('data', (chunk) => (log += chunk));
  await until('server start', () => api('GET', '/api/auth/status'));
}

async function stopServer() {
  const child = server;
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 8000);
  await exited;
  clearTimeout(force);
}

const chatUrl = '/api/groups/web%3Amain';

async function replies(text: string, agentId?: string): Promise<number> {
  const query = agentId ? `&agentId=${agentId}` : '';
  const { messages } = await api('GET', `${chatUrl}/messages?limit=50${query}`);
  return messages.filter(
    (m: any) => m.is_from_me && String(m.content).includes(text),
  ).length;
}

beforeAll(async () => {
  // Host mode refuses to start without dist, which is not in the repo. A broken
  // or uninstalled runner must fail here, not skip.
  const runner = path.join(repo, 'container/agent-runner');
  execFileSync(
    process.execPath,
    [path.join(runner, 'node_modules/typescript/bin/tsc')],
    { cwd: runner, stdio: 'pipe' },
  );

  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ckq-e2e-'));
  fs.mkdirSync(path.join(root, 'home'));
  for (const dir of ['container', 'shared']) {
    fs.symlinkSync(path.join(repo, dir), path.join(root, dir), 'junction');
  }
  // Startup SIGKILLs every agent-runner on the machine that pgrep finds, and
  // stops ckqclaw containers: that would hit the owner's live service.
  fs.mkdirSync(path.join(root, 'bin'));
  for (const name of ['pgrep', 'docker']) {
    fs.writeFileSync(path.join(root, 'bin', name), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });
  }
  fs.writeFileSync(
    path.join(root, 'fake-im.mjs'),
    `import fs from 'node:fs';
const { imManager } = await import(${JSON.stringify(src('im-manager.ts'))});
imManager.getConnectedChannelTypes = () => ['feishu', 'qq'];
imManager.sendMessage = async (jid, text) => {
  fs.appendFileSync('im.log', JSON.stringify([jid, text]) + '\\n');
};
`,
  );

  const probe = net.createServer();
  port = await listen(probe);
  probe.close();
  const modelPort = await listen(model);

  await startServer();
  await api('POST', '/api/auth/setup', {
    username: 'tester',
    password: 'Test-pass-12345',
  });
  await api('POST', '/api/config/claude/providers', {
    name: 'fake',
    type: 'third_party',
    enabled: true,
    anthropicBaseUrl: `http://127.0.0.1:${modelPort}`,
    anthropicApiKey: 'k',
    anthropicModel: 'fake',
  });
}, 60_000);

afterAll(async () => {
  await stopServer();
  model.closeAllConnections();
  model.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
}, 20_000);

test('a message is answered once, also after a restart', async () => {
  const { session } = await api('POST', `${chatUrl}/sessions`, { name: 's' });

  for (const [marker, agentId] of [
    ['MAIN', undefined],
    ['SESSION', session.id],
  ]) {
    await api('POST', '/api/messages', {
      chatJid: 'web:main',
      content: `PING-${marker}`,
      agentId,
    });
    await until(`reply ${marker}`, () => replies(`PONG-${marker}`, agentId));
    expect(modelCalls.some((body) => body.includes(`PING-${marker}`))).toBe(
      true,
    );
  }

  // Give the read position time to be saved, then restart. Recovery runs at
  // startup and the message loop polls every 2s.
  await sleep(1000);
  const callsBefore = modelCalls.length;
  await stopServer();
  await startServer();
  await sleep(5000);

  expect(modelCalls.length).toBe(callsBefore);
  expect(await replies('PONG-MAIN')).toBe(1);
  expect(await replies('PONG-SESSION', session.id)).toBe(1);
}, 60_000);

test('task results reach chat apps by notify_channels (ISSUE-67)', async () => {
  // Chat-app groups bound to the main workspace.
  await stopServer();
  // A file, not `-e`: the logger's worker thread inherits node's arguments.
  fs.writeFileSync(
    path.join(root, 'seed.mjs'),
    `const db = await import(${JSON.stringify(src('db.ts'))});
db.initDatabase();
const main = db.getRegisteredGroup('web:main');
for (const jid of ['feishu:oc_a', 'qq:group:g1']) {
  db.setRegisteredGroup(jid, { name: jid, folder: main.folder, added_at: new Date().toISOString(), target_main_jid: 'web:main', executionMode: 'host', created_by: main.created_by });
  db.ensureChatExists(jid);
}`,
  );
  execFileSync(process.execPath, ['--import', tsx, './seed.mjs'], {
    cwd: root,
    stdio: 'pipe',
  });
  await startServer();

  const cases: Array<[string, object]> = [
    ['web-null', { notify_channels: null }],
    ['web-none', { notify_channels: [] }],
    ['web-qq', { notify_channels: ['qq'] }],
    ['feishu-null', { notify_channels: null, chat_jid: 'feishu:oc_a' }],
  ];
  const ids: string[] = [];
  for (const [name, fields] of cases) {
    const { taskId } = await api('POST', '/api/tasks', {
      group_folder: 'main',
      chat_jid: 'web:main',
      prompt: name,
      schedule_type: 'once',
      schedule_value: new Date(Date.now() + 1500).toISOString(),
      execution_type: 'script',
      script_command: `echo out-${name}`,
      ...fields,
    });
    ids.push(taskId);
  }
  for (const id of ids) {
    await until(`task ${id}`, async () => {
      const { runs } = await api('GET', `/api/tasks/${id}/runs`);
      return runs.some((run: any) => run.status === 'success');
    });
  }

  const sent: Array<[string, string]> = fs
    .readFileSync(path.join(root, 'im.log'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const targets = (name: string) =>
    sent
      .filter(([, text]) => text.includes(`out-${name}`))
      .map(([jid]) => jid)
      .sort();
  expect(Object.fromEntries(cases.map(([n]) => [n, targets(n)]))).toEqual({
    'web-null': ['feishu:oc_a', 'qq:group:g1'],
    'web-none': [],
    'web-qq': ['qq:group:g1'],
    'feishu-null': ['feishu:oc_a'],
  });
}, 60_000);
