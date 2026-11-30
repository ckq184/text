/**
 * BUG-05 root cause 3 (smoke 2026-11-30): two runners wrote the final
 * message_end yet never published a result, and nothing on record showed
 * where the turn stalled. The runner now writes one stderr line per Pi
 * lifecycle step so the host run log (stderr tail) shows the last step reached.
 */
import { describe, expect, test } from 'vitest';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import {
  PiRuntimeSession,
  describePiLifecycleEvent,
} from '../container/agent-runner/src/runtime/pi/pi-session.js';

const ev = (event: Record<string, unknown>) =>
  event as unknown as AgentSessionEvent;

describe('describePiLifecycleEvent', () => {
  test('summarizes the steps between the final message and the result', () => {
    expect(
      describePiLifecycleEvent(
        ev({
          type: 'message_end',
          message: { role: 'assistant', stopReason: 'stop', content: [] },
        }),
      ),
    ).toBe('message_end assistant stop=stop');
    expect(
      describePiLifecycleEvent(
        ev({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'error',
            errorMessage: 'Request timed out.',
          },
        }),
      ),
    ).toBe('message_end assistant stop=error error="Request timed out."');
    expect(
      describePiLifecycleEvent(
        ev({
          type: 'turn_end',
          message: { role: 'assistant' },
          toolResults: [],
        }),
      ),
    ).toBe('turn_end toolResults=0');
    expect(
      describePiLifecycleEvent(
        ev({ type: 'agent_end', willRetry: true, messages: [{}, {}] }),
      ),
    ).toBe('agent_end willRetry=true messages=2');
    expect(
      describePiLifecycleEvent(
        ev({
          type: 'auto_retry_start',
          attempt: 1,
          maxAttempts: 3,
          delayMs: 2000,
          errorMessage: 'Request timed out.',
        }),
      ),
    ).toBe('auto_retry_start 1/3 delayMs=2000 error="Request timed out."');
    expect(
      describePiLifecycleEvent(
        ev({ type: 'auto_retry_end', success: true, attempt: 1 }),
      ),
    ).toBe('auto_retry_end success=true attempt=1');
    expect(
      describePiLifecycleEvent(
        ev({ type: 'compaction_start', reason: 'threshold' }),
      ),
    ).toBe('compaction_start reason=threshold');
    expect(
      describePiLifecycleEvent(ev({ type: 'agent_settled', aborted: false })),
    ).toBe('agent_settled aborted=false');
  });

  test('ignores high-volume and non-assistant events', () => {
    expect(
      describePiLifecycleEvent(
        ev({ type: 'message_update', assistantMessageEvent: {} }),
      ),
    ).toBeUndefined();
    expect(
      describePiLifecycleEvent(
        ev({ type: 'message_end', message: { role: 'user' } }),
      ),
    ).toBeUndefined();
  });

  test('caps provider error text', () => {
    const line = describePiLifecycleEvent(
      ev({
        type: 'auto_retry_start',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1,
        errorMessage: 'x'.repeat(1000),
      }),
    );
    expect(line!.length).toBeLessThan(260);
  });
});

describe('PiRuntimeSession lifecycle sink', () => {
  test('writes lifecycle lines to the diagnostic sink', () => {
    const listeners = new Set<(event: AgentSessionEvent) => void>();
    const agentSession = {
      sessionId: 's1',
      isStreaming: false,
      subscribe(listener: (event: AgentSessionEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {},
    };
    const lines: string[] = [];
    new PiRuntimeSession(agentSession as never, undefined, (line) =>
      lines.push(line),
    );
    for (const listener of listeners) {
      listener(ev({ type: 'agent_settled', aborted: false }));
      listener(ev({ type: 'message_update', assistantMessageEvent: {} }));
    }
    expect(lines).toEqual(['agent_settled aborted=false']);
  });
});

describe('runner loop diagnostics (runPiQueryAttempt)', () => {
  test('logs the published terminal result', async () => {
    const { runPiQueryAttempt } =
      await import('../container/agent-runner/src/runtime/pi/pi-runner.js');
    const { IpcTurnDeliveryTracker } =
      await import('../container/agent-runner/src/ipc-delivery.js');
    const listeners = new Set<(event: unknown) => void>();
    const session = {
      kind: 'pi' as const,
      sessionId: 's-log',
      isStreaming: false,
      subscribe(listener: (event: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async prompt() {
        for (const listener of listeners) {
          listener({
            type: 'result',
            sessionId: 's-log',
            result: {
              text: 'ok',
              sessionId: 's-log',
              finalizationReason: 'completed',
            },
          });
        }
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async compact() {},
      dispose() {},
    };
    const logs: string[] = [];
    await runPiQueryAttempt({
      runtime: { createSession: async () => session } as never,
      sessionOptions: { cwd: '/tmp', sessionDir: '/tmp/pi' },
      prompt: 'p',
      containerInput: { prompt: 'p', groupFolder: 'g', chatJid: 'c' },
      tracker: new IpcTurnDeliveryTracker(),
      emit: () => {},
      log: (line) => logs.push(line),
      drainInput: () => [],
      shouldClose: () => false,
      shouldInterrupt: () => false,
      acceptIpcMessagesDuringQuery: false,
      onSessionId: () => {},
      onTurnActivated: () => {},
      onTurnCompleted: () => {},
    });
    expect(logs).toContain(
      'Pi turn result published: status=success finalization=completed',
    );
  });
});
