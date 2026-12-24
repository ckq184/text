import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { QQStreamingController } = await import('../src/qq-streaming-card.js');

afterEach(() => vi.useRealTimers());

describe('QQ streaming past the per-message cap (ISSUE-76)', () => {
  test('closes the live message and leaves the full answer to the plain send', async () => {
    vi.useFakeTimers();
    const chunks: Array<{ state: number; text: string }> = [];
    const fallback = vi.fn(async () => {});
    const session = new QQStreamingController({
      openid: 'u1',
      msgSeq: 1,
      passiveMsgId: 'm1',
      sendStreamChunk: async (_openid, p) => {
        chunks.push({ state: p.input_state, text: p.content_raw });
        return { id: 's1' };
      },
      fallbackSend: fallback,
    });
    const answer = 'a'.repeat(7000);
    for (let len = 100; len <= 7000; len += 800) {
      session.append(answer.slice(0, len));
      await vi.advanceTimersByTimeAsync(600);
    }

    // index.ts sends the full answer because the session is inactive.
    expect(session.isActive()).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
    const last = chunks.at(-1)!;
    expect(last.state).toBe(10);
    expect(last.text).toBe(answer.slice(0, 4500));
  });
});
