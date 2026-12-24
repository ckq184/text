/**
 * ISSUE-53: input that arrives during a turn stays on disk for the next one.
 * The runner must not report idle meanwhile, and a stop sent for that input
 * must not be spent on the finished turn's compaction.
 */
import { describe, expect, test } from 'vitest';
import type { ContainerOutput } from '../container/agent-runner/src/types.js';
import { IpcTurnDeliveryTracker } from '../container/agent-runner/src/ipc-delivery.js';
import type {
  RuntimeEvent,
  RuntimeSession,
} from '../container/agent-runner/src/runtime/types.js';
import { runPiQueryAttempt } from '../container/agent-runner/src/runtime/pi/pi-runner.js';

/** prompt() stays busy for a while after `events`, like a compaction. */
function session(events: RuntimeEvent[]) {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const fake = {
    kind: 'pi' as const,
    sessionId: 's',
    isStreaming: false,
    aborted: false,
    subscribe(listener: (event: RuntimeEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const event of events) {
        for (const listener of listeners) listener(event);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    },
    async steer() {},
    async abort() {
      fake.aborted = true;
    },
    async compact() {},
    dispose() {},
  };
  return fake satisfies RuntimeSession & { aborted: boolean };
}

async function run(
  fake: RuntimeSession,
  shouldInterrupt: (outputs: ContainerOutput[]) => boolean,
) {
  const outputs: ContainerOutput[] = [];
  const attempt = await runPiQueryAttempt({
    runtime: { createSession: async () => fake } as never,
    sessionOptions: { cwd: '/tmp', sessionDir: '/tmp/pi' },
    prompt: 'p',
    containerInput: { prompt: 'p', groupFolder: 'g', chatJid: 'c' },
    tracker: new IpcTurnDeliveryTracker(),
    emit: (output) => outputs.push(output),
    log: () => {},
    hasWaitingInput: () => true,
    shouldClose: () => false,
    shouldInterrupt: () => shouldInterrupt(outputs),
    onSessionId: () => {},
    onTurnCompleted: () => {},
  });
  return { attempt, outputs };
}

describe('ISSUE-53: input waiting for the next turn', () => {
  test('a stop after the result is left for the waiting input', async () => {
    const fake = session([
      {
        type: 'result',
        sessionId: 's',
        result: {
          text: 'answer',
          sessionId: 's',
          finalizationReason: 'completed',
          stopReason: 'stop',
        },
      },
    ]);
    // The stop arrives once the answer is out.
    const { attempt, outputs } = await run(fake, (sent) => sent.length > 0);

    expect(attempt.interruptedDuringQuery).toBe(false);
    expect(fake.aborted).toBe(false);
    expect(outputs).toEqual([
      expect.objectContaining({ status: 'success', queryIdle: false }),
    ]);
  });

  test('a stop during a turn reports busy while input is waiting', async () => {
    const { attempt, outputs } = await run(session([]), () => true);

    expect(attempt.interruptedDuringQuery).toBe(true);
    expect(outputs).toEqual([
      expect.objectContaining({
        streamEvent: expect.objectContaining({ statusText: 'interrupted' }),
        queryIdle: false,
      }),
    ]);
  });
});
