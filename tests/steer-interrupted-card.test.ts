/**
 * NEW-03 (2026-12-01): a turn cut short by 立即发送 (steer) left its Feishu
 * streaming card headed 「已完成」 with half a sentence, because the steer
 * branch finalized the card with complete(). A steered card must read as
 * interrupted and say a new message took over.
 */
import { describe, expect, test, vi } from 'vitest';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { persistInterruptedStreamText, STEERED_CARD_REASON } =
  await import('../src/reply-projection-delivery.js');

function fakeSession() {
  const calls: Array<[string, string | undefined]> = [];
  return {
    calls,
    session: {
      isActive: () => true,
      complete: async (text?: string) => {
        calls.push(['complete', text]);
      },
      abort: async (reason?: string) => {
        calls.push(['abort', reason]);
      },
    } as never,
  };
}

async function run(steered: boolean) {
  const { calls, session } = fakeSession();
  const persisted: string[] = [];
  await persistInterruptedStreamText({
    steered,
    accumulatedText: '来一篇新版的（换了更轻松的风格，和昨天',
    session,
    persist: async (text) => {
      persisted.push(text);
    },
    onPersisted: () => {},
    commitCursor: () => {},
    logContext: () => ({}),
    logMessage: 'test',
  });
  return { calls, persisted };
}

describe('interrupted streaming card finalization', () => {
  test('a steered card is aborted with the steer reason, never completed', async () => {
    const { calls, persisted } = await run(true);

    expect(calls).toEqual([['abort', STEERED_CARD_REASON]]);
    expect(STEERED_CARD_REASON).toContain('新消息');
    // The partial answer is still saved for the Web history.
    expect(persisted).toEqual(['来一篇新版的（换了更轻松的风格，和昨天']);
  });

  test('a plain stop keeps the existing 已停止 abort', async () => {
    const { calls } = await run(false);
    expect(calls).toEqual([['abort', '已停止']]);
  });
});
