/**
 * NEW-05：主对话路径流式事件入口的「卡片会话清理判定」。
 *
 * 根因（smoke-test-bugs.md NEW-05「根因确认」）：飞书卡片惰性创建，会话初始态
 * 为 idle；旧判定把 `!isActive()` 一律当作「已结束」销毁，而首个流式事件到达时
 * 会话恒为 idle → 被清空 → 整回合再无卡可喂，最终退化为静态消息。
 *
 * 被测判定原先内联于 src/index.ts 的 stream 事件回调（模块加载即执行 main()，
 * 无法直接单测），这里按 ISSUE-12 的既有模式对抽出的纯函数做行为测试，并用
 * 源码契约锁定 index.ts 的接线。
 */

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { StreamingCardController } from '../src/feishu-streaming-card.js';
import type { StreamingSession } from '../src/im-channel.js';
import { feedStreamEventToCard } from '../src/stream-card-feeder.js';
import type { StreamEvent } from '../src/stream-event.types.js';
import {
  canAppendStreamingAnswerText,
  isLateStreamingCardCallback,
  shouldDiscardInactiveStreamingSession,
} from '../src/streaming-card-lifecycle.js';

// lifecycle 模块的建卡导出依赖 im-manager（加载即连到 web.ts 等重模块）；被测
// 判定是纯函数，用不到 imManager，按 ipc-file-delivery-broadcast 的做法整体替换。
vi.mock('../src/im-manager.js', () => ({
  imManager: { createStreamingSession: vi.fn() },
}));

type Mode = 'streaming' | 'v1' | 'legacy' | 'unreachable';

/** 三档建卡后端 + 全部不可达，覆盖控制器的 idle / creating / streaming / 终态 / error。 */
function makeClient(mode: Mode) {
  let cardCreates = 0;
  const reject = () =>
    vi.fn().mockRejectedValue(new Error('feishu unreachable')) as ReturnType<
      typeof vi.fn
    >;
  const cardCreate =
    mode === 'unreachable'
      ? reject()
      : vi.fn().mockImplementation(async () => {
          cardCreates += 1;
          if (mode === 'legacy' || (mode === 'v1' && cardCreates === 1)) {
            throw new Error('backend unavailable');
          }
          return { code: 0, data: { card_id: `card_${cardCreates}` } };
        });
  const cardUpdate =
    mode === 'unreachable' ? reject() : vi.fn().mockResolvedValue({ code: 0 });
  const client = {
    cardkit: {
      v1: {
        card: {
          create: cardCreate,
          batchUpdate:
            mode === 'unreachable'
              ? reject()
              : vi.fn().mockResolvedValue({ code: 0 }),
          settings:
            mode === 'unreachable'
              ? reject()
              : vi.fn().mockResolvedValue({ code: 0 }),
          update: cardUpdate,
        },
        cardElement: {
          content:
            mode === 'unreachable'
              ? reject()
              : vi.fn().mockResolvedValue({ code: 0 }),
          update:
            mode === 'unreachable'
              ? reject()
              : vi.fn().mockResolvedValue({ code: 0 }),
        },
      },
    },
    im: {
      message: {
        reply:
          mode === 'unreachable'
            ? reject()
            : vi.fn().mockResolvedValue({ data: { message_id: 'om_card' } }),
      },
      v1: {
        message: {
          create:
            mode === 'unreachable'
              ? reject()
              : vi.fn().mockResolvedValue({ data: { message_id: 'om_card' } }),
          patch:
            mode === 'unreachable' ? reject() : vi.fn().mockResolvedValue({}),
        },
      },
    },
  };
  return { client, cardCreate, cardUpdate };
}

const thinkingDelta = (text: string): StreamEvent => ({
  eventType: 'thinking_delta',
  text,
});

const controllers: StreamingCardController[] = [];

function makeController(mode: Mode, chatId: string) {
  const { client, cardCreate, cardUpdate } = makeClient(mode);
  const controller = new StreamingCardController({
    client: client as never,
    chatId,
  });
  controllers.push(controller);
  return { controller, cardCreate, cardUpdate };
}

/** 把会话推到 streaming，再按需收口到 completed / aborted。 */
async function settle(
  controller: StreamingCardController,
  terminal: 'completed' | 'aborted',
) {
  controller.append('回答');
  await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
  if (terminal === 'completed') await controller.complete('回答');
  else await controller.abort('已停止');
  expect(controller.currentState).toBe(terminal);
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.restoreAllMocks();
});

describe('shouldDiscardInactiveStreamingSession（主对话路径流式事件入口）', () => {
  test('T1 idle 会话在首个流式事件后仍存活，并经思考增量进入 creating、建成卡片', async () => {
    const { controller, cardCreate } = makeController('streaming', 'oc_idle');
    // 惰性创建：回合开始时会话已存在，但卡片尚未发出。
    expect(controller.currentState).toBe('idle');
    expect(controller.isActive()).toBe(false);

    // 运行 1 的真实顺序：首个带写入的事件是 thinking_delta。
    expect(
      shouldDiscardInactiveStreamingSession(controller, { runEnded: false }),
    ).toBe(false);
    feedStreamEventToCard(controller, thinkingDelta('先看目录'), '');
    expect(controller.currentState).toBe('creating');

    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    feedStreamEventToCard(controller, thinkingDelta('再看文件'), '');
    controller.append('回答');
    await controller.complete('回答');

    expect(cardCreate).toHaveBeenCalledTimes(1);
    expect(controller.currentState).toBe('completed');
  });

  test('T1 idle 会话收到首个 text_delta：不清理，append 一次即进入 creating 并建成卡片', async () => {
    const { controller, cardCreate } = makeController(
      'streaming',
      'oc_idle_text',
    );
    expect(controller.currentState).toBe('idle');
    expect(controller.isActive()).toBe(false);

    // 纯文本开头、其后没有思考/工具事件的回合：首个带写入的事件是 text_delta。
    expect(
      shouldDiscardInactiveStreamingSession(controller, { runEnded: false }),
    ).toBe(false);
    expect(canAppendStreamingAnswerText(controller)).toBe(true);
    controller.append('回答');
    expect(controller.currentState).toBe('creating');

    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    expect(cardCreate).toHaveBeenCalledTimes(1);
    await controller.complete('回答');
    expect(controller.currentState).toBe('completed');
  });

  test.each(['completed', 'aborted'] as const)(
    '已终止（%s）的会话不接受迟到正文',
    async (terminal) => {
      const { controller } = makeController('streaming', `oc_late_${terminal}`);
      await settle(controller, terminal);
      expect(canAppendStreamingAnswerText(controller)).toBe(false);
    },
  );

  test('error 态会话不接受正文（保持冻结）', async () => {
    const { controller } = makeController('unreachable', 'oc_error_text');
    controller.setThinking();
    await vi.waitFor(() => expect(controller.currentState).toBe('error'));
    expect(canAppendStreamingAnswerText(controller)).toBe(false);
  });

  test.each(['completed', 'aborted'] as const)(
    'T2 已终止（%s）的会话仍被清理（原行为保持）',
    async (terminal) => {
      const { controller } = makeController('streaming', `oc_${terminal}`);
      await settle(controller, terminal);
      expect(controller.isActive()).toBe(false);
      expect(
        shouldDiscardInactiveStreamingSession(controller, { runEnded: false }),
      ).toBe(true);
    },
  );

  test('T2 无状态机的会话实现沿用旧行为：非 active 即清理（不动 QQ 判定）', () => {
    const stateless = {
      isActive: () => false,
    } as unknown as StreamingSession;
    expect(
      shouldDiscardInactiveStreamingSession(stateless, { runEnded: false }),
    ).toBe(true);
    expect(
      shouldDiscardInactiveStreamingSession(undefined, { runEnded: false }),
    ).toBe(false);
  });

  test('T3 error 态会话不清理、不重建', async () => {
    const { controller, cardCreate } = makeController(
      'unreachable',
      'oc_error',
    );
    controller.setThinking();
    await vi.waitFor(() => expect(controller.currentState).toBe('error'));
    const createAttempts = cardCreate.mock.calls.length;

    expect(
      shouldDiscardInactiveStreamingSession(controller, { runEnded: false }),
    ).toBe(false);
    // 迟到的流式事件照旧喂入，但冻结的卡绝不在本轮重建。
    feedStreamEventToCard(controller, thinkingDelta('迟到'), '');
    controller.append('迟到文本');
    await Promise.resolve();

    expect(controller.currentState).toBe('error');
    expect(cardCreate.mock.calls.length).toBe(createAttempts);
  });

  test.each(['completed', 'aborted'] as const)(
    'T4 runEnded 之后到达的回调不清理 %s 会话（原行为保持）',
    async (terminal) => {
      const { controller } = makeController(
        'streaming',
        `oc_ended_${terminal}`,
      );
      await settle(controller, terminal);
      expect(
        shouldDiscardInactiveStreamingSession(controller, { runEnded: true }),
      ).toBe(false);
    },
  );
});

describe('isLateStreamingCardCallback（runEnded 之后的迟到回调）', () => {
  type LateEvent = 'text_delta' | 'thinking_delta' | 'tool_use_start';

  /** 复刻 index.ts 喂卡入口的写入动作（不含守卫）。 */
  function writeLateEvent(
    controller: StreamingCardController,
    eventType: LateEvent,
  ) {
    if (eventType === 'text_delta') {
      controller.append('迟到正文');
      return;
    }
    feedStreamEventToCard(
      controller,
      eventType === 'thinking_delta'
        ? thinkingDelta('迟到思考')
        : { eventType: 'tool_use_start', toolName: 'read', toolUseId: 'late' },
      '',
    );
  }

  test.each(['text_delta', 'thinking_delta', 'tool_use_start'] as const)(
    '对照：不加守卫时，runEnded 后迟到的 %s 会在 idle 会话上建出无人收口的卡',
    async (eventType) => {
      const { controller, cardCreate } = makeController(
        'streaming',
        `oc_control_${eventType}`,
      );
      writeLateEvent(controller, eventType);
      expect(controller.currentState).toBe('creating');
      await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
      expect(cardCreate).toHaveBeenCalledTimes(1);
    },
  );

  test.each(['text_delta', 'thinking_delta', 'tool_use_start'] as const)(
    'T4 runEnded 之后 idle 会话收到迟到的 %s：不清理、不重建（防僵尸「生成中」卡）',
    (eventType) => {
      const { controller, cardCreate } = makeController(
        'streaming',
        `oc_late_${eventType}`,
      );
      expect(controller.currentState).toBe('idle');
      expect(
        shouldDiscardInactiveStreamingSession(controller, { runEnded: true }),
      ).toBe(false);
      const late = isLateStreamingCardCallback(controller, { runEnded: true });
      expect(late).toBe(true);
      // index.ts 的喂卡入口按该判定跳过 append 与 feeder 两个写入点。
      if (!late) writeLateEvent(controller, eventType);

      expect(controller.currentState).toBe('idle');
      expect(cardCreate).not.toHaveBeenCalled();
    },
  );

  test('run 未收尾时的 idle 会话不算迟到（首个流式事件必须照常建卡）', () => {
    const { controller } = makeController('streaming', 'oc_not_late');
    expect(isLateStreamingCardCallback(controller, { runEnded: false })).toBe(
      false,
    );
    expect(isLateStreamingCardCallback(undefined, { runEnded: true })).toBe(
      false,
    );
  });

  test('runEnded 之后的活跃会话不算迟到（维持原有喂卡行为）', async () => {
    const { controller } = makeController('streaming', 'oc_late_active');
    controller.append('回答');
    await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
    expect(isLateStreamingCardCallback(controller, { runEnded: true })).toBe(
      false,
    );
  });

  test('runEnded 之后已终止的会话不算迟到：迟到的 usage 仍可补耗时备注（原行为保持）', async () => {
    const { controller, cardUpdate } = makeController(
      'streaming',
      'oc_late_done',
    );
    await settle(controller, 'completed');
    expect(isLateStreamingCardCallback(controller, { runEnded: true })).toBe(
      false,
    );
    // 守卫只针对「尚未发出」的 idle 卡；completed 卡上的 usage 是真实写入。
    feedStreamEventToCard(
      controller,
      {
        eventType: 'usage',
        usage: { durationMs: 1000, numTurns: 3 },
      } as StreamEvent,
      '',
    );
    await vi.waitFor(() => expect(cardUpdate).toHaveBeenCalled());
    const card = JSON.parse(
      cardUpdate.mock.calls.at(-1)?.[0]?.data?.card?.data,
    );
    expect(JSON.stringify(card)).toContain('⏱ 耗时');
  });

  test('无状态机的会话实现不算迟到（沿用原喂卡行为）', () => {
    const stateless = {
      isActive: () => false,
    } as unknown as StreamingSession;
    expect(isLateStreamingCardCallback(stateless, { runEnded: true })).toBe(
      false,
    );
  });
});

describe('index.ts 接线（源码契约）', () => {
  const index = fs.readFileSync(
    path.resolve(import.meta.dirname, '../src/index.ts'),
    'utf8',
  );

  test('流式事件入口用判定函数取代内联的 !isActive() 清理链，并保留 runEnded 实参', () => {
    expect(index).not.toMatch(
      /!streamingSession\.isActive\(\)\s*&&\s*!sessionErrored/,
    );
    expect(index).toMatch(
      /shouldDiscardInactiveStreamingSession\(\s*streamingSession,\s*\{\s*runEnded,?\s*\},?\s*\)/,
    );
  });

  test('清理分支被触发时写 DEBUG 日志，不再静默销毁', () => {
    // 日志必须是清理分支的第一个语句。
    expect(index).toMatch(
      /shouldDiscardInactiveStreamingSession\(streamingSession,\s*\{\s*runEnded,?\s*\}\s*\)\s*\)\s*\{\s*logger\.debug\(/,
    );
  });

  test('主对话路径的正文 append 守卫放行 idle 会话（纯文本开头回合也能建卡）', () => {
    expect(index).toMatch(
      /if \(\s*!skipLateStreamEvent\s*&&\s*answerProjection\?\.visibleAnswerChanged\s*&&\s*canAppendStreamingAnswerText\(\s*streamingSession,?\s*\)\s*\)\s*\{\s*streamingSession\.append\(/,
    );
    expect(index).not.toMatch(
      /answerProjection\?\.visibleAnswerChanged\s*&&\s*streamingSession\.isActive\(\)/,
    );
  });

  test('runEnded 之后的迟到回调在 append 与 feeder 两个写入点前都被跳过', () => {
    expect(index).toMatch(
      /const skipLateStreamEvent = isLateStreamingCardCallback\(\s*streamingSession,\s*\{\s*runEnded,?\s*\},?\s*\)/,
    );
    expect(index).toMatch(
      // NEW-06 ②：原先的 usage 补丁分支已移出会话块，喂卡分支不再是 else-if。
      /if \(\s*!skipLateStreamEvent\s*&&\s*!\(se\.eventType === 'text_delta' && !se\.parentToolUseId\)\s*\)\s*\{\s*feedStreamEventToCard\(/,
    );
  });
});
