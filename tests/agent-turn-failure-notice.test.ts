/**
 * ISSUE-50：模型调用失败或运行器崩溃时，必须立刻提示一次，且不重复执行。
 *
 * 启动真实的 src/index.ts（临时数据目录、随机端口），只把运行器换成脚本。
 */
import fs from 'fs';
import path from 'path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({
  // 固定密钥：否则 config 会把生成的密钥写进仓库的 data/。
  secret: (process.env.WEB_SESSION_SECRET = 'f'.repeat(64)),
  dir: '',
  port: 0,
  runs: [] as Array<{ agentId?: string; closed: boolean }>,
  prompts: [] as string[],
  active: 0,
  onNotice: null as null | (() => void),
  script: null as null | ((runner: any) => Promise<any>),
  notices: [] as Array<Record<string, any>>,
}));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  const fsm = await import('fs');
  const osm = await import('os');
  const pathm = await import('path');
  env.dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'ckqclaw-turn-failure-'));
  return {
    ...real,
    DATA_DIR: env.dir,
    GROUPS_DIR: pathm.join(env.dir, 'groups'),
    STORE_DIR: pathm.join(env.dir, 'db'),
    WEB_PORT: 0,
    WEB_HOST: '127.0.0.1',
    POLL_INTERVAL: 50,
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => {},
    info: (fields: { port?: number }, message: string) => {
      if (message === 'Web server started') env.port = fields.port!;
    },
    warn: () => {},
    error: () => {},
    fatal: () => {},
  },
}));

vi.mock('../src/im-delivery/notices.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  deliverContainerImageUnavailableNotice: async (input: any) => {
    env.notices.push(input);
    env.onNotice?.();
    return true;
  },
}));

vi.mock('../src/container-runner.js', async (importOriginal) => {
  const fsm = await import('fs');
  const pathm = await import('path');
  const sleep = () => new Promise((r) => setTimeout(r, 20));

  async function run(group: any, input: any, onProcess: any, onOutput: any) {
    const inputDir = pathm.join(
      env.dir,
      'ipc',
      group.folder,
      ...(input.agentId ? ['agents', input.agentId] : []),
      'input',
    );
    fsm.mkdirSync(inputDir, { recursive: true });
    onProcess({ kill: () => true, on: () => {}, once: () => {} }, 'fake', null);
    const record = { agentId: input.agentId, closed: false };
    env.runs.push(record);
    env.prompts.push(input.prompt);

    /** 等宿主写 `_close`；超时说明运行器被一直留着。 */
    const waitForClose = async () => {
      const sentinel = pathm.join(inputDir, '_close');
      for (let i = 0; i < 150 && !fsm.existsSync(sentinel); i++) await sleep();
      record.closed = fsm.existsSync(sentinel);
      fsm.rmSync(sentinel, { force: true });
    };
    const nextFollowUp = async () => {
      for (let i = 0; i < 300; i++) {
        const name = fsm.readdirSync(inputDir).find((f) => f.endsWith('.json'));
        if (name) {
          const file = pathm.join(inputDir, name);
          const message = JSON.parse(fsm.readFileSync(file, 'utf8'));
          fsm.rmSync(file);
          return message;
        }
        await sleep();
      }
      throw new Error('follow-up never arrived');
    };
    env.active++;
    try {
      return await env.script!({ input, onOutput, waitForClose, nextFollowUp });
    } finally {
      env.active--;
    }
  }

  return {
    ...((await importOriginal()) as Record<string, unknown>),
    runHostAgent: run,
    runContainerAgent: run,
  };
});

const SECRET = 'sk-should-never-be-shown';
let cookie = '';
let db: typeof import('../src/db.js');

const turnError = (extra: Record<string, unknown> = {}) => ({
  status: 'error',
  result: null,
  newSessionId: 'session-1',
  sourceKind: 'sdk_final',
  finalizationReason: 'error',
  inputTurnCompleted: false,
  queryIdle: true,
  error: `500 upstream failed ${SECRET}`,
  ...extra,
});

const answer = (text: string) => ({
  status: 'success',
  result: text,
  newSessionId: 'session-1',
  sourceKind: 'sdk_final',
  finalizationReason: 'completed',
  inputTurnCompleted: true,
  queryIdle: true,
});

async function api(url: string, body: unknown): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${env.port}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
  expect(res.ok, `${url} ${res.status}`).toBe(true);
  cookie ||= res.headers.get('set-cookie')?.split(';')[0] ?? '';
  return res.json();
}

const systemMessages = (jid: string): string[] =>
  db
    .getMessagesPage(jid, undefined, 100)
    .filter((m) => m.sender === '__system__')
    .map((m) => m.content);

/** 这个聊天里还有没有会被重新执行的消息。 */
const unprocessed = (jid: string): string[] => {
  const committed = JSON.parse(
    db.getRouterState('last_committed_cursor') || '{}',
  )[jid] ?? { timestamp: '', id: '' };
  return db.getMessagesSince(jid, committed).map((m) => m.content);
};

/** 一次失败之后：只提示一次、不带密钥、运行器已关闭、不会重跑。 */
async function expectReportedOnce(jid: string, text: RegExp, runs: number) {
  await vi.waitFor(
    () => {
      expect(systemMessages(jid)).toEqual([expect.stringMatching(text)]);
      expect(unprocessed(jid)).toEqual([]);
    },
    { timeout: 8_000, interval: 50 },
  );
  // 第一次重试退避是 5 秒；等过去确认没有重放，也没有第二条提示。
  await new Promise((r) => setTimeout(r, 5_500));
  expect(systemMessages(jid)).toHaveLength(1);
  expect(systemMessages(jid)[0]).not.toContain(SECRET);
  expect(env.runs).toHaveLength(runs);
}

async function newSession(): Promise<string> {
  const created = await api('/api/groups/web%3Amain/sessions', {
    name: 'failing',
  });
  return (created.session ?? created.agent ?? created).id;
}

async function reset(script: (runner: any) => Promise<any>): Promise<void> {
  // 先等上一个用例的运行器退出、收尾完成，免得串到本用例里。
  await vi.waitFor(() => expect(env.active).toBe(0), { timeout: 8_000 });
  await new Promise((r) => setTimeout(r, 300));
  env.runs.length = 0;
  env.prompts.length = 0;
  env.notices.length = 0;
  env.script = script;
}

beforeAll(async () => {
  await import('../src/index.js');
  db = await import('../src/db.js');
  await vi.waitFor(() => expect(env.port).toBeGreaterThan(0), {
    timeout: 20_000,
  });
  await api('/api/auth/setup', {
    username: 'owner',
    password: 'Fixture-pass-123',
  });
}, 30_000);

afterAll(() => {
  fs.rmSync(env.dir, { recursive: true, force: true });
});

describe('a failed turn is reported once and not replayed', () => {
  test('first question in the main chat', async () => {
    let replayableAtNotice: string[] | undefined;
    await reset(async ({ onOutput, waitForClose }) => {
      await onOutput(turnError());
      replayableAtNotice = unprocessed('web:main');
      await waitForClose();
      return { status: 'success', result: null };
    });
    await api('/api/messages', { chatJid: 'web:main', content: 'question 1' });
    await expectReportedOnce('web:main', /^agent_error:.*模型调用失败/, 1);
    expect(env.runs[0].closed).toBe(true);
    // 提示发出时游标已提交：此刻重启服务也不会重放。
    expect(replayableAtNotice).toEqual([]);
  }, 20_000);

  test('follow-up on a warm runner', async () => {
    const before = systemMessages('web:main').length;
    await reset(async ({ onOutput, waitForClose, nextFollowUp }) => {
      await onOutput(answer('first answer'));
      const followUp = await nextFollowUp();
      await onOutput(
        turnError({
          ipcReceipts: [followUp.receipt],
          inputTurnId: followUp.receipt.deliveryId,
        }),
      );
      await waitForClose();
      // 关闭信号落在查询收尾前时，运行器报 closed。
      return { status: 'closed', result: null };
    });
    await api('/api/messages', { chatJid: 'web:main', content: 'question 2' });
    await vi.waitFor(() => expect(unprocessed('web:main')).toEqual([]), {
      timeout: 8_000,
    });
    await api('/api/messages', { chatJid: 'web:main', content: 'follow up' });
    await vi.waitFor(
      () => expect(systemMessages('web:main')).toHaveLength(before + 1),
      { timeout: 8_000 },
    );
    await new Promise((r) => setTimeout(r, 5_500));
    expect(systemMessages('web:main')).toHaveLength(before + 1);
    expect(unprocessed('web:main')).toEqual([]);
    expect(env.runs).toEqual([{ agentId: undefined, closed: true }]);
  }, 30_000);

  test('model error in a conversation', async () => {
    const id = await newSession();
    let replayableAtNotice: string[] | undefined;
    await reset(async ({ onOutput, waitForClose }) => {
      await onOutput(turnError({ error: `401 invalid_api_key ${SECRET}` }));
      replayableAtNotice = unprocessed(`web:main#agent:${id}`);
      await waitForClose();
      return { status: 'success', result: null };
    });
    await api('/api/messages', {
      chatJid: 'web:main',
      agentId: id,
      content: 'question 3',
    });
    await expectReportedOnce(
      `web:main#agent:${id}`,
      /^agent_error:.*API Key 无效/,
      1,
    );
    expect(env.runs[0].closed).toBe(true);
    expect(replayableAtNotice).toEqual([]);
  }, 20_000);

  test('runner crash in a conversation', async () => {
    const id = await newSession();
    await reset(async () => ({
      status: 'error',
      result: null,
      error: `Host Agent exited with code 1: ${SECRET}`,
    }));
    await api('/api/messages', {
      chatJid: 'web:main',
      agentId: id,
      content: 'question 4',
    });
    await expectReportedOnce(
      `web:main#agent:${id}`,
      /^agent_error:.*异常中断/,
      1,
    );
  }, 20_000);

  test('a message sent while the failing turn runs does not replay it', async () => {
    await reset(async ({ onOutput, waitForClose, nextFollowUp }) => {
      if (env.runs.length > 1) {
        await onOutput(answer('second answer'));
        return { status: 'success', result: null };
      }
      await api('/api/messages', {
        chatJid: 'web:main',
        content: 'sent later',
      });
      await onOutput(turnError());
      await waitForClose();
      // 排队的消息已写给这个正在关闭的运行器，之后它才异常退出。
      await nextFollowUp();
      return { status: 'error', result: null, error: 'exited with code 1' };
    });
    await api('/api/messages', { chatJid: 'web:main', content: 'fails once' });
    await vi.waitFor(() => expect(env.runs).toHaveLength(2), {
      timeout: 12_000,
    });
    // 只看本轮要处理的消息；前一个问题仍可作为历史上下文出现。
    const todo = env.prompts[1].slice(env.prompts[1].lastIndexOf('<messages>'));
    expect(todo).toContain('sent later');
    expect(todo).not.toContain('fails once');
  }, 30_000);

  test('a failed group task is recorded as failed, not the later message', async () => {
    const created = await api('/api/tasks', {
      prompt: 'group task prompt',
      schedule_type: 'once',
      schedule_value: new Date(Date.now() + 86_400_000).toISOString(),
      context_mode: 'group',
    });
    const taskId = created.taskId ?? created.task?.id ?? created.id;
    await reset(async ({ onOutput, waitForClose, nextFollowUp }) => {
      if (env.runs.length > 1) {
        await onOutput(answer('second answer'));
        return { status: 'success', result: null };
      }
      await api('/api/messages', { chatJid: 'web:main', content: 'meanwhile' });
      await onOutput(turnError());
      await waitForClose();
      await nextFollowUp();
      return { status: 'success', result: null };
    });
    let runId = '';
    let statusAtNotice: string | undefined;
    env.onNotice = () => {
      statusAtNotice = db.getTaskRunById(runId)?.status;
    };
    ({ runId } = await api(`/api/tasks/${taskId}/runs`, {}));
    await vi.waitFor(
      () => expect(db.getTaskRunById(runId)?.status).toBe('failed'),
      { timeout: 12_000 },
    );
    env.onNotice = null;
    // 发提示（可能耗时数秒）之前就已记为失败，中途退出也不会卡在 delivered。
    expect(statusAtNotice).toBe('failed');
  }, 30_000);

  // 放最后：它让会话记住飞书渠道，会改变后面网页提问的投递目标。
  test('a question from Feishu also gets the text notice', async () => {
    await reset(async ({ onOutput, waitForClose }) => {
      await onOutput(turnError());
      await waitForClose();
      return { status: 'success', result: null };
    });
    db.ensureChatExists('web:main');
    db.storeMessageDirect(
      'feishu-question',
      'web:main',
      'ou_owner',
      'Owner',
      'question from feishu',
      new Date().toISOString(),
      false,
      { sourceJid: 'feishu:oc_fixture' },
    );
    await vi.waitFor(() => expect(env.notices).toHaveLength(1), {
      timeout: 8_000,
    });
    expect(env.notices[0].targetJid).toBe('feishu:oc_fixture');
    expect(env.notices[0].notice.text).toMatch(/模型调用失败/);
    expect(env.notices[0].notice.text).not.toContain(SECRET);
  }, 20_000);
});
