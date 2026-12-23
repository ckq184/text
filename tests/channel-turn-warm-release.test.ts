import { describe, expect, test, vi } from 'vitest';

import type { ChannelTurnRuntime } from '../src/channel-turn-runtime.js';
import { releaseWarmAdmissionRuntime } from '../src/channel-turn-governance.js';

function fakeRuntime(rolledBack: boolean) {
  return {
    rollbackUnpublishedStreamingCardReservation: vi.fn(() => rolledBack),
    retry: vi.fn(),
    interrupt: vi.fn(),
    dispose: vi.fn(),
  };
}

const release = (runtime: ReturnType<typeof fakeRuntime>, lifecycle?: object) =>
  releaseWarmAdmissionRuntime(
    { runtime: runtime as unknown as ChannelTurnRuntime, lifecycle },
    'retry reason',
    'interrupt reason',
  );

describe('releaseWarmAdmissionRuntime', () => {
  test('retries without touching the card when none was reserved', () => {
    const runtime = fakeRuntime(false);
    release(runtime);
    expect(
      runtime.rollbackUnpublishedStreamingCardReservation,
    ).not.toHaveBeenCalled();
    expect(runtime.retry).toHaveBeenCalledWith('retry reason');
    expect(runtime.interrupt).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalled();
  });

  test('retries after rolling back an unpublished card', () => {
    const runtime = fakeRuntime(true);
    release(runtime, {});
    expect(runtime.retry).toHaveBeenCalledWith('retry reason');
    expect(runtime.interrupt).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalled();
  });

  test('interrupts when the card cannot be rolled back', () => {
    const runtime = fakeRuntime(false);
    release(runtime, {});
    expect(runtime.interrupt).toHaveBeenCalledWith('interrupt reason');
    expect(runtime.retry).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalled();
  });

  test('does nothing for a warm input without a durable runtime', () => {
    expect(() =>
      releaseWarmAdmissionRuntime({}, 'retry reason', 'interrupt reason'),
    ).not.toThrow();
  });
});
