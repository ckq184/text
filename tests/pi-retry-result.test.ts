/**
 * BUG-05 (smoke 2026-11-30): Pi emits `agent_end` for a failed attempt with
 * `willRetry: true` before its auto-retry. That attempt is not the turn's end:
 * mapping it to a result made the runner publish a non-terminal error, and the
 * retried answer was then dropped by the one-result-per-turn guard.
 */
import { describe, expect, test } from 'vitest';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';
import { IpcTurnDeliveryTracker } from '../container/agent-runner/src/ipc-delivery.js';
import type {
  RuntimeEvent,
  RuntimeResult,
} from '../container/agent-runner/src/runtime/types.js';
import { PiRuntimeSession } from '../container/agent-runner/src/runtime/pi/pi-session.js';
import { runPiQueryAttempt } from '../container/agent-runner/src/runtime/pi/pi-runner.js';

function assistant(options: {
  text?: string;
  stopReason: 'stop' | 'toolUse' | 'error' | 'length';
  errorMessage?: string;
  timestamp: number;
  input: number;
  output: number;
}) {
  return {
    role: 'assistant',
    content: options.text ? [{ type: 'text', text: options.text }] : [],
    model: 'm-test',
    usage: {
      input: options.input,
      output: options.output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: options.input + options.output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.stopReason,
    ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    timestamp: options.timestamp,
  };
}

/** First attempt: one tool-call round, then the provider times out. */
const failedAttempt = {
  type: 'agent_end',
  willRetry: true,
  messages: [
    assistant({ stopReason: 'toolUse', timestamp: 1000, input: 40, output: 4 }),
    assistant({
      stopReason: 'error',
      errorMessage: 'Request timed out.',
      timestamp: 2000,
      input: 0,
      output: 0,
    }),
  ],
} as unknown as AgentSessionEvent;

function finalAttempt(
  stopReason: 'stop' | 'error',
  text?: string,
): AgentSessionEvent {
  return {
    type: 'agent_end',
    willRetry: false,
    messages: [
      assistant({
        text,
        stopReason,
        ...(stopReason === 'error'
          ? { errorMessage: 'Request timed out.' }
          : {}),
        timestamp: 3000,
        input: 10,
        output: 6,
      }),
    ],
  } as unknown as AgentSessionEvent;
}

/** Real Pi emits this once it will not continue the run any further. */
const settled = {
  type: 'agent_settled',
  aborted: false,
} as unknown as AgentSessionEvent;

/**
 * ISSUE-52: context overflow and a cut-off reply are recovered by compaction,
 * a second retry path that leaves willRetry unset on the failed attempt.
 */
function recoveredAttempt(
  stopReason: 'error' | 'length',
  text?: string,
): AgentSessionEvent {
  return {
    type: 'agent_end',
    willRetry: false,
    messages: [
      assistant({
        text,
        stopReason,
        ...(stopReason === 'error'
          ? { errorMessage: 'prompt is too long' }
          : {}),
        timestamp: 1000,
        input: 40,
        output: 4,
      }),
    ],
  } as unknown as AgentSessionEvent;
}

function fakeAgentSession(sessionId: string, script: AgentSessionEvent[] = []) {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const emit = (event: AgentSessionEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    sessionId,
    isStreaming: false,
    subscribe(listener: (event: AgentSessionEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit,
    async prompt() {
      // Pi's retry backoff separates the attempts; the gap lets the runner
      // loop observe the first agent_end before the second one lands.
      for (const event of script) {
        emit(event);
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
    },
    async steer() {},
    async followUp() {},
    async abort() {},
    async compact() {},
    dispose() {},
  };
}

function results(events: RuntimeEvent[]): RuntimeResult[] {
  return events.flatMap((event) =>
    event.type === 'result' ? [event.result] : [],
  );
}

describe('BUG-05 Pi auto-retry result mapping (PiRuntimeSession)', () => {
  test('an agent_end that will be retried yields no result', () => {
    const agentSession = fakeAgentSession('sess-retry');
    const piSession = new PiRuntimeSession(agentSession as never);
    const events: RuntimeEvent[] = [];
    piSession.subscribe((event) => events.push(event));

    agentSession.emit(failedAttempt);

    expect(results(events)).toEqual([]);
  });

  test('the retried agent_end yields one result with usage of both attempts', () => {
    const agentSession = fakeAgentSession('sess-retry');
    const piSession = new PiRuntimeSession(agentSession as never);
    const events: RuntimeEvent[] = [];
    piSession.subscribe((event) => events.push(event));

    agentSession.emit(failedAttempt);
    agentSession.emit(finalAttempt('stop', 'done'));

    const [result, ...rest] = results(events);
    expect(rest).toEqual([]);
    expect(result).toMatchObject({
      text: 'done',
      finalizationReason: 'completed',
      usage: {
        eventId: 'pi:sess-retry:1000',
        inputTokens: 50,
        outputTokens: 10,
        numTurns: 3,
      },
    });
  });

  test('retries exhausted still end the turn with one error result', () => {
    const agentSession = fakeAgentSession('sess-retry');
    const piSession = new PiRuntimeSession(agentSession as never);
    const events: RuntimeEvent[] = [];
    piSession.subscribe((event) => events.push(event));

    agentSession.emit(failedAttempt);
    agentSession.emit(finalAttempt('error'));
    agentSession.emit(settled);

    const [result, ...rest] = results(events);
    expect(rest).toEqual([]);
    expect(result).toMatchObject({
      finalizationReason: 'error',
      error: 'Request timed out.',
      usage: { inputTokens: 50, outputTokens: 10 },
    });
  });
});

describe('BUG-05 runner publishes the retried answer (runPiQueryAttempt)', () => {
  async function runScript(
    script: AgentSessionEvent[],
  ): Promise<ContainerOutput[]> {
    const outputs: ContainerOutput[] = [];
    const piSession = new PiRuntimeSession(
      fakeAgentSession('sess-runner', script) as never,
    );
    await runPiQueryAttempt({
      runtime: { createSession: async () => piSession } as never,
      sessionOptions: { cwd: '/tmp', sessionDir: '/tmp/pi' },
      prompt: 'draft an agent',
      containerInput: {
        prompt: 'draft an agent',
        groupFolder: 'test',
        chatJid: 'test:chat',
      },
      tracker: new IpcTurnDeliveryTracker(),
      emit: (output) => outputs.push(output),
      log: () => {},
      drainInput: () => [],
      shouldClose: () => false,
      shouldInterrupt: () => false,
      acceptIpcMessagesDuringQuery: false,
      onSessionId: () => {},
      onTurnActivated: () => {},
      onTurnCompleted: () => {},
    });
    return outputs;
  }

  const terminal = (outputs: ContainerOutput[]) =>
    outputs.filter((output) => output.status !== 'stream');

  test('a timed-out attempt followed by a successful retry ends in success', async () => {
    const outputs = await runScript([
      failedAttempt,
      finalAttempt('stop', '草稿已准备好'),
    ]);

    expect(terminal(outputs)).toEqual([
      expect.objectContaining({
        status: 'success',
        result: '草稿已准备好',
        finalizationReason: 'completed',
        inputTurnCompleted: true,
      }),
    ]);
  });

  test('exhausted retries end in exactly one error output', async () => {
    const outputs = await runScript([
      failedAttempt,
      finalAttempt('error'),
      settled,
    ]);

    expect(terminal(outputs)).toEqual([
      expect.objectContaining({
        status: 'error',
        finalizationReason: 'error',
        error: 'Request timed out.',
      }),
    ]);
  });

  test.each([
    ['context overflow', recoveredAttempt('error')],
    ['a cut-off reply', recoveredAttempt('length', 'LONG ANSWER CUT IN THE')],
  ])('recovery from %s publishes only the good answer', async (_, first) => {
    const outputs = await runScript([
      first,
      finalAttempt('stop', 'full answer'),
      settled,
    ]);

    expect(terminal(outputs)).toEqual([
      expect.objectContaining({ status: 'success', result: 'full answer' }),
    ]);
    // The dropped attempt is still billed with the turn.
    expect(outputs.at(-1)?.streamEvent?.usage).toMatchObject({
      inputTokens: 50,
      outputTokens: 10,
    });
  });

  test('a cut-off reply Pi does not retry is published once it settles', async () => {
    const outputs = await runScript([
      recoveredAttempt('length', 'cut off'),
      settled,
    ]);

    expect(terminal(outputs)).toEqual([
      expect.objectContaining({ status: 'success', result: 'cut off' }),
    ]);
  });
});
