/**
 * BUG-05 root cause 3 watchdog (docs/bug-05-finalize-watchdog-plan.md):
 * when Pi has written a final `stop` assistant message but no result follows
 * within the stall window, the runner publishes that message as the result.
 */
import { describe, expect, test } from 'vitest';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';
import {
  IpcTurnDeliveryTracker,
  type IpcInputMessage,
} from '../container/agent-runner/src/ipc-delivery.js';
import type {
  RuntimeEvent,
  RuntimeSession,
} from '../container/agent-runner/src/runtime/types.js';
import { PiRuntimeSession } from '../container/agent-runner/src/runtime/pi/pi-session.js';
import { runPiQueryAttempt } from '../container/agent-runner/src/runtime/pi/pi-runner.js';

const STALL_MS = 300;
const SETTLE_MS = 300;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Step = RuntimeEvent | { wait: number };

const start: RuntimeEvent = {
  type: 'message_boundary',
  boundary: 'start',
  sessionId: 's',
};
const delta = (text: string): RuntimeEvent => ({
  type: 'text_delta',
  delta: text,
  sessionId: 's',
});
const stop = (stopReason: string, text = ''): RuntimeEvent => ({
  type: 'message_boundary',
  boundary: 'stop',
  sessionId: 's',
  stopReason,
  text,
});
const result: RuntimeEvent = {
  type: 'result',
  sessionId: 's',
  result: {
    text: '最终回答',
    sessionId: 's',
    finalizationReason: 'completed',
    stopReason: 'stop',
    usage: { inputTokens: 5, outputTokens: 2 },
  },
};

function fakeSession(
  steps: Step[],
  options: {
    hangAfterScript?: boolean;
    resolveOnAbort?: boolean;
    abortHangs?: boolean;
  } = {},
) {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  let aborted = false;
  let releasePrompt: () => void = () => {};
  const session: RuntimeSession & { readonly wasAborted: boolean } = {
    kind: 'pi',
    sessionId: 's',
    isStreaming: true,
    get wasAborted() {
      return aborted;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const step of steps) {
        if ('wait' in step) await sleep(step.wait);
        else for (const listener of listeners) listener(step);
      }
      if (options.hangAfterScript) {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
      }
    },
    async steer() {},
    async followUp() {},
    async abort() {
      aborted = true;
      if (options.resolveOnAbort) releasePrompt();
      // Real Pi abort() waits for idle, which a stalled run never reaches.
      if (options.abortHangs) await new Promise<void>(() => {});
    },
    async compact() {},
    dispose() {},
  };
  return session;
}

async function run(
  session: RuntimeSession,
  ipc: {
    initial?: IpcInputMessage[];
    followUps?: IpcInputMessage[];
  } = {},
) {
  const outputs: ContainerOutput[] = [];
  const logs: string[] = [];
  const startedAt = Date.now();
  let pendingFollowUps = [...(ipc.followUps ?? [])];
  const attempt = await runPiQueryAttempt({
    runtime: { createSession: async () => session } as never,
    sessionOptions: { cwd: '/tmp', sessionDir: '/tmp/pi' },
    prompt: 'p',
    containerInput: { prompt: 'p', groupFolder: 'g', chatJid: 'c' },
    tracker: new IpcTurnDeliveryTracker(ipc.initial ?? []),
    emit: (output) => outputs.push(output),
    log: (line) => logs.push(line),
    drainInput: () => {
      const drained = pendingFollowUps;
      pendingFollowUps = [];
      return drained;
    },
    shouldClose: () => false,
    shouldInterrupt: () => false,
    acceptIpcMessagesDuringQuery: ipc.followUps !== undefined,
    onSessionId: () => {},
    onTurnActivated: () => {},
    onTurnCompleted: () => {},
    finalMessageStallMs: STALL_MS,
    stalledPromptSettleMs: SETTLE_MS,
  });
  return {
    attempt,
    outputs,
    terminals: outputs.filter((output) => output.status !== 'stream'),
    logs,
    elapsedMs: Date.now() - startedAt,
  };
}

const watchdogLog = (logs: string[]) =>
  logs.filter((line) => line.includes('watchdog'));

describe('final-message stall watchdog', () => {
  test('publishes the final message when no result follows', async () => {
    const session = fakeSession(
      [start, delta('已取消'), stop('stop', '✅ 已取消。')],
      { hangAfterScript: true, resolveOnAbort: true },
    );
    const { terminals, logs } = await run(session);

    expect(terminals).toEqual([
      expect.objectContaining({
        status: 'success',
        result: '✅ 已取消。',
        finalizationReason: 'completed',
        inputTurnCompleted: true,
      }),
    ]);
    expect(watchdogLog(logs)).toHaveLength(1);
    expect(session.wasAborted).toBe(true);
  });

  test('returns even if the stalled prompt never settles after abort', async () => {
    const session = fakeSession([start, stop('stop', '回复')], {
      hangAfterScript: true,
    });
    const { terminals, elapsedMs } = await run(session);

    expect(terminals.map((t) => t.status)).toEqual(['success']);
    expect(elapsedMs).toBeLessThan(STALL_MS + SETTLE_MS + 1_000);
  });

  test('returns even if abort itself never settles (Pi waits for idle)', async () => {
    const session = fakeSession([start, stop('stop', '回复')], {
      hangAfterScript: true,
      abortHangs: true,
    });
    const { terminals, elapsedMs } = await run(session);

    expect(terminals.map((t) => t.status)).toEqual(['success']);
    expect(session.wasAborted).toBe(true);
    expect(elapsedMs).toBeLessThan(STALL_MS + SETTLE_MS + 1_000);
  });

  test('a queue update after the final message keeps the watchdog armed', async () => {
    const { terminals, logs } = await run(
      fakeSession(
        [
          start,
          stop('stop', '回复'),
          {
            type: 'status',
            sessionId: 's',
            statusText: 'queued: 0 steer / 1 follow-up',
          },
        ],
        { hangAfterScript: true, resolveOnAbort: true },
      ),
    );
    expect(terminals.map((t) => t.result)).toEqual(['回复']);
    expect(watchdogLog(logs)).toHaveLength(1);
  });

  test('stays disarmed while a background subagent is running', async () => {
    const { terminals, logs } = await run(
      fakeSession([
        {
          type: 'subagent',
          sessionId: 's',
          lifecycle: 'started',
          agentId: 'a1',
        },
        start,
        stop('stop', '已派出子代理'),
        { wait: STALL_MS * 3 },
        {
          type: 'subagent',
          sessionId: 's',
          lifecycle: 'completed',
          agentId: 'a1',
        },
        result,
      ]),
    );
    expect(terminals.map((t) => t.result)).toEqual(['最终回答']);
    expect(watchdogLog(logs)).toEqual([]);
  });

  test('a late result with a queued follow-up neither duplicates nor acks it', async () => {
    const first: IpcInputMessage = { text: '取消任务' };
    const followUp: IpcInputMessage = { text: '在吗' };
    const { terminals, attempt } = await run(
      fakeSession([
        start,
        stop('stop', '回复1'),
        { wait: STALL_MS * 1.5 },
        result,
      ]),
      { initial: [first], followUps: [followUp] },
    );

    expect(terminals).toEqual([
      expect.objectContaining({ status: 'success', result: '回复1' }),
    ]);
    // The follow-up stays unacknowledged so pi-index requeues it.
    expect(attempt.pipedMessagesDuringQuery).toEqual([followUp]);
  });

  test('does not fire when the result arrives in time', async () => {
    const { terminals, logs, outputs } = await run(
      fakeSession([start, stop('stop', '最终回答'), { wait: 20 }, result]),
    );
    expect(terminals).toEqual([
      expect.objectContaining({ status: 'success', result: '最终回答' }),
    ]);
    expect(
      outputs.filter((o) => o.streamEvent?.eventType === 'usage'),
    ).toHaveLength(1);
    expect(watchdogLog(logs)).toEqual([]);
  });

  test('does not fire while a tool runs after a toolUse message', async () => {
    const { terminals, logs } = await run(
      fakeSession([
        start,
        stop('toolUse'),
        { wait: STALL_MS * 3 },
        start,
        stop('stop', '最终回答'),
        result,
      ]),
    );
    expect(terminals.map((t) => t.result)).toEqual(['最终回答']);
    expect(watchdogLog(logs)).toEqual([]);
  });

  test('does not fire after an error message', async () => {
    const { logs } = await run(
      fakeSession([start, stop('error'), { wait: STALL_MS * 3 }, result]),
    );
    expect(watchdogLog(logs)).toEqual([]);
  });

  test('a new event after the final message clears the candidate', async () => {
    const { terminals, logs } = await run(
      fakeSession([
        start,
        stop('stop', '草稿'),
        { wait: STALL_MS / 3 },
        start,
        { wait: STALL_MS * 3 },
        stop('stop', '最终回答'),
        result,
      ]),
    );
    expect(terminals.map((t) => t.result)).toEqual(['最终回答']);
    expect(watchdogLog(logs)).toEqual([]);
  });

  test('a late result after the watchdog does not add a second terminal', async () => {
    const { terminals } = await run(
      fakeSession([
        start,
        stop('stop', '回复'),
        { wait: STALL_MS * 3 },
        result,
      ]),
    );
    expect(terminals.map((t) => t.status)).toEqual(['success']);
    expect(terminals[0].result).toBe('回复');
  });
});

describe('Pi message boundary mapping', () => {
  test('an assistant message_end carries stopReason and text', () => {
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    const agentSession = {
      sessionId: 's',
      isStreaming: false,
      subscribe(listener: (event: AgentSessionEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {},
    };
    const events: RuntimeEvent[] = [];
    const piSession = new PiRuntimeSession(
      agentSession as never,
      undefined,
      () => {},
    );
    piSession.subscribe((event) => events.push(event));
    for (const listener of listeners) {
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: '你好' }],
        },
      } as unknown as AgentSessionEvent);
    }
    expect(events).toEqual([
      {
        type: 'message_boundary',
        boundary: 'stop',
        sessionId: 's',
        stopReason: 'stop',
        text: '你好',
      },
    ]);
  });
});
