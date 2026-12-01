/**
 * NEW-06 ②：飞书卡片定稿后到达的 usage 必须补到「定稿时记下的那张卡」。
 *
 * runner 改为终态结果之后再发 usage（NEW-06 ①）后，宿主在卡片定稿时已把
 * streamingSession / agentStreamingSession 解绑为 undefined；补丁分支原先
 * 嵌在 `if (streamingSession)` / `if (agentStreamingSession)` 里，于是整段
 * 跳过，飞书卡片永远没有耗时。对话型 Agent 路径还只记布尔标志，补丁打到
 * 「当前会话」而非已定稿的卡。
 *
 * index.ts 模块加载即执行 main()，判定抽到 streaming-card-lifecycle 的
 * patchHeldUsageNote 做行为测试，接线用源码契约锁定。
 */
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test, vi } from 'vitest';

import type { StreamingSession } from '../src/im-channel.js';
import type { StreamEvent } from '../src/stream-event.types.js';
import { patchHeldUsageNote } from '../src/streaming-card-lifecycle.js';

const usageEvent = {
  eventType: 'usage',
  usage: { durationMs: 1200, numTurns: 2 },
} as unknown as StreamEvent;

function fakeCard() {
  const patchUsageNote = vi.fn().mockResolvedValue(undefined);
  return {
    session: { patchUsageNote } as unknown as StreamingSession,
    patchUsageNote,
  };
}

describe('patchHeldUsageNote', () => {
  test('usage 事件补到定稿时记下的卡，并报告已消费', () => {
    const card = fakeCard();
    expect(patchHeldUsageNote(card.session, usageEvent)).toBe(true);
    expect(card.patchUsageNote).toHaveBeenCalledWith({
      durationMs: 1200,
      numTurns: 2,
    });
  });

  test('没有记下的卡时不消费（交回常规喂卡）', () => {
    expect(patchHeldUsageNote(null, usageEvent)).toBe(false);
    expect(patchHeldUsageNote(undefined, usageEvent)).toBe(false);
  });

  test('非 usage 事件或缺 usage 负载时不消费、不补丁', () => {
    const card = fakeCard();
    expect(
      patchHeldUsageNote(card.session, {
        eventType: 'text_delta',
        text: 'x',
      } as unknown as StreamEvent),
    ).toBe(false);
    expect(
      patchHeldUsageNote(card.session, {
        eventType: 'usage',
      } as unknown as StreamEvent),
    ).toBe(false);
    expect(card.patchUsageNote).not.toHaveBeenCalled();
  });
});

describe('index.ts 接线（源码契约）', () => {
  const index = fs.readFileSync(
    path.resolve(import.meta.dirname, '../src/index.ts'),
    'utf8',
  );

  test('主对话路径：补耗时在 `if (streamingSession)` 之外，不依赖会话仍绑定', () => {
    expect(index).toMatch(
      /if \(\s*patchHeldUsageNote\(heldUsagePatchTarget, result\.streamEvent\)\s*\)\s*\{\s*heldUsagePatchTarget = null;\s*\} else if \(streamingSession\) \{/,
    );
  });

  test('对话型 Agent 路径：记下已定稿的卡本身，补耗时在会话判定之外', () => {
    expect(index).not.toContain('heldAgentUsagePatchPending');
    expect(index).toMatch(
      /heldAgentUsagePatchTarget = pendingAgentCardCompletion;/,
    );
    expect(index).toMatch(
      /if \(\s*patchHeldUsageNote\(\s*heldAgentUsagePatchTarget,\s*output\.streamEvent,?\s*\)\s*\)\s*\{\s*heldAgentUsagePatchTarget = null;\s*\} else if \(agentStreamingSession\) \{/,
    );
  });
});
