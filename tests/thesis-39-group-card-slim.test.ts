/**
 * THESIS-39（v1.1）：飞书群聊流式卡片精简。
 *
 * `presentation: 'group-slim'` 的控制器：
 * - 生成中不写「正在使用 xxx」状态行、不记调用轨迹；CardKit 骨架不建
 *   「🛠 工具时间轴」「📝 调用轨迹」两个面板，辅助刷新不 patch 这两个槽位；
 *   legacy/v1 降级路径不渲染工具行；
 * - 终态只留正文、思考、模型、耗时：无「🔁 轮数」「🛠 工具」与工具面板；
 * - 非工具状态（「正在处理…」）、思考、子 Agent 面板照常。
 * `createStreamingSession` 按入站消息记下的 chat_type 选择展示：
 * 'group' → group-slim，'p2p' / 未知 → full。缺省 'full'，私聊零变化。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { CARD_ELEMENT_IDS } from '../src/feishu-cards/sections.js';
import { StreamingCardController } from '../src/feishu-streaming-card.js';
import { feedStreamEventToCard } from '../src/stream-card-feeder.js';
import type { StreamEvent } from '../src/stream-event.types.js';

const fakeInner = vi.hoisted(() => ({
  chatType: undefined as string | undefined,
  chatTypeKeys: [] as string[],
}));

vi.mock('../src/feishu.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/feishu.js')>();
  return {
    ...actual,
    createFeishuConnection: () => ({
      connect: async () => true,
      getLarkClient: () => ({}),
      getLastMessageId: () => undefined,
      getChatType: (chatId: string) => {
        fakeInner.chatTypeKeys.push(chatId);
        return fakeInner.chatType;
      },
    }),
  };
});

const { createFeishuChannel } = await import('../src/im-channel.js');

type Mode = 'streaming' | 'v1' | 'legacy';
type Presentation = 'full' | 'group-slim';

function makeClient(mode: Mode) {
  let cardCreates = 0;
  const cardCreate = vi.fn().mockImplementation(async () => {
    cardCreates += 1;
    if (mode === 'legacy' || (mode === 'v1' && cardCreates === 1)) {
      throw new Error('backend unavailable');
    }
    return { code: 0, data: { card_id: `card_${cardCreates}` } };
  });
  const cardUpdate = vi.fn().mockResolvedValue({ code: 0 });
  const elementContent = vi.fn().mockResolvedValue({ code: 0 });
  const messagePatch = vi.fn().mockResolvedValue({});
  const client = {
    cardkit: {
      v1: {
        card: {
          create: cardCreate,
          batchUpdate: vi.fn().mockResolvedValue({ code: 0 }),
          settings: vi.fn().mockResolvedValue({ code: 0 }),
          update: cardUpdate,
        },
        cardElement: {
          content: elementContent,
          update: vi.fn().mockResolvedValue({ code: 0 }),
        },
      },
    },
    im: {
      message: {
        reply: vi.fn().mockResolvedValue({ data: { message_id: 'om_card' } }),
      },
      v1: {
        message: {
          create: vi
            .fn()
            .mockResolvedValue({ data: { message_id: 'om_card' } }),
          patch: messagePatch,
        },
      },
    },
  };
  return { client, cardCreate, cardUpdate, elementContent, messagePatch };
}

function lastCardPayload(
  mode: Mode,
  cardUpdate: ReturnType<typeof vi.fn>,
  messagePatch: ReturnType<typeof vi.fn>,
) {
  const raw =
    mode === 'legacy'
      ? messagePatch.mock.calls.at(-1)?.[0]?.data?.content
      : cardUpdate.mock.calls.at(-1)?.[0]?.data?.card?.data;
  expect(raw, '终态卡片必须已经写入').toBeTypeOf('string');
  return JSON.parse(raw);
}

function hasElement(value: unknown, elementId: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasElement(v, elementId));
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.element_id === elementId) return true;
  return Object.values(record).some((v) => hasElement(v, elementId));
}

function findElement(
  value: unknown,
  elementId: string,
): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findElement(item, elementId);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.element_id === elementId) return record;
  for (const child of Object.values(record)) {
    const found = findElement(child, elementId);
    if (found) return found;
  }
  return null;
}

const controllers: StreamingCardController[] = [];

function makeController(mode: Mode, presentation?: Presentation) {
  const mock = makeClient(mode);
  const controller = new StreamingCardController({
    client: mock.client as never,
    chatId: `oc_${mode}_${presentation ?? 'default'}`,
    ...(presentation ? { presentation } : {}),
  });
  controllers.push(controller);
  return { ...mock, controller };
}

const ev = (e: Partial<StreamEvent>): StreamEvent => e as StreamEvent;

async function runToolTurn(controller: StreamingCardController) {
  controller.appendThinking('先看目录再回答');
  feedStreamEventToCard(
    controller,
    ev({ eventType: 'tool_use_start', toolUseId: 't1', toolName: 'read' }),
    '',
  );
  feedStreamEventToCard(
    controller,
    ev({
      eventType: 'tool_use_end',
      toolUseId: 't1',
      toolResult: 'a.txt b.txt',
    }),
    '',
  );
  controller.append('回答');
  await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
}

const USAGE = {
  durationMs: 1000,
  numTurns: 3,
  modelUsage: { 'claude-opus-5-5': { outputTokens: 10 } },
};

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.restoreAllMocks();
});

describe('T8 presentation 缺省为 full', () => {
  test('不传 presentation 的控制器保持 full', () => {
    const { controller } = makeController('streaming');
    expect((controller as any).presentation).toBe('full');
  });
});

describe('T1/T2 group-slim 写入侧', () => {
  test('T1 tool_use_start 不写「正在使用」状态行，也不记调用轨迹', () => {
    const { controller } = makeController('streaming', 'group-slim');
    feedStreamEventToCard(
      controller,
      ev({ eventType: 'tool_use_start', toolUseId: 't1', toolName: 'read' }),
      '',
    );
    feedStreamEventToCard(
      controller,
      ev({ eventType: 'tool_use_end', toolUseId: 't1', toolResult: 'ok' }),
      '',
    );
    expect((controller as any).systemStatus).toBeNull();
    expect((controller as any).recentEvents).toEqual([]);
  });

  test('T2 非工具状态「正在处理…」照常写入', () => {
    const { controller } = makeController('streaming', 'group-slim');
    feedStreamEventToCard(
      controller,
      ev({ eventType: 'status', statusText: 'requesting' }),
      '',
    );
    expect((controller as any).systemStatus).toBe('正在处理…');
  });

  test('full 控制器仍写入工具状态行与调用轨迹', () => {
    const { controller } = makeController('streaming', 'full');
    feedStreamEventToCard(
      controller,
      ev({ eventType: 'tool_use_start', toolUseId: 't1', toolName: 'read' }),
      '',
    );
    expect((controller as any).systemStatus).toBe('正在使用 read…');
    expect((controller as any).recentEvents).toEqual([{ text: '🔄 read' }]);
  });
});

describe('T3/T9 group-slim 生成中卡片', () => {
  test('T9 骨架不建工具时间轴与调用轨迹面板；full 骨架照建', async () => {
    const slim = makeController('streaming', 'group-slim');
    const full = makeController('streaming', 'full');
    slim.controller.setThinking();
    full.controller.setThinking();
    await vi.waitFor(() => {
      expect(slim.cardCreate).toHaveBeenCalled();
      expect(full.cardCreate).toHaveBeenCalled();
    });
    const slimCard = JSON.parse(slim.cardCreate.mock.calls[0][0].data.data);
    const fullCard = JSON.parse(full.cardCreate.mock.calls[0][0].data.data);
    for (const id of [
      CARD_ELEMENT_IDS.TOOLS_PANEL,
      CARD_ELEMENT_IDS.TOOLS_CONTENT,
      CARD_ELEMENT_IDS.TIMELINE_PANEL,
      CARD_ELEMENT_IDS.TIMELINE_CONTENT,
    ]) {
      expect(hasElement(slimCard, id), id).toBe(false);
      expect(hasElement(fullCard, id), id).toBe(true);
    }
    expect(hasElement(slimCard, CARD_ELEMENT_IDS.THINKING_PANEL)).toBe(true);
    expect(hasElement(slimCard, CARD_ELEMENT_IDS.TASK_PANEL)).toBe(true);
  });

  test('T3 辅助刷新无 toolsContent / 轨迹，思考照常，且不 patch 已删槽位', async () => {
    const { controller } = makeController('streaming', 'group-slim');
    const backend = await (async () => {
      controller.setThinking();
      await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
      return (controller as any).streamingBackend as {
        drain(): Promise<void>;
        updateMarkdownContents(
          patches: Array<{ elementId: string; content: string }>,
        ): Promise<{ updated: string[]; failed: string[] }>;
      };
    })();
    const slotSpy = vi.spyOn(backend, 'updateMarkdownContents');
    await runToolTurn(controller);
    const patches = (controller as any).buildRichPanelPatches();
    expect(patches.toolsContent).toBeUndefined();
    expect(patches.timelineContent).toBeUndefined();
    expect(patches.thinkingContent).toContain('先看目录再回答');

    // 直接执行挂起的辅助刷新，不等 1500ms 节流计时。
    await (controller as any).auxFlushCtrl.executeFlush();
    expect(slotSpy).toHaveBeenCalled();
    await backend.drain();
    const patchedIds = slotSpy.mock.calls.flatMap((call) =>
      call[0].map((patch) => patch.elementId),
    );
    expect(patchedIds).toContain(CARD_ELEMENT_IDS.THINKING_CONTENT);
    expect(patchedIds).not.toContain(CARD_ELEMENT_IDS.TOOLS_CONTENT);
    expect(patchedIds).not.toContain(CARD_ELEMENT_IDS.TIMELINE_CONTENT);
  });

  test('状态栏与 footer 回显在工具运行中不显示工具名；full 照常显示', () => {
    const slim = makeController('streaming', 'group-slim').controller;
    const full = makeController('streaming', 'full').controller;
    for (const c of [slim, full]) {
      c.startTool('t1', 'read');
      c.updateToolSummary('t1', 'ls -la');
    }
    const slimPatches = (slim as any).buildRichPanelPatches();
    for (const text of [slimPatches.statusBanner, slimPatches.footerNote]) {
      expect(text).not.toContain('read');
      expect(text).not.toContain('ls -la');
      expect(text).not.toContain('调用工具');
    }
    expect((full as any).buildRichPanelPatches().statusBanner).toContain(
      'read',
    );
  });

  test('AskUserQuestion 运行中状态栏仍为等待输入（验收 4）', () => {
    const slim = makeController('streaming', 'group-slim').controller;
    slim.startTool('ask1', 'AskUserQuestion');
    expect((slim as any).derivePhase()).toBe('waiting');
  });

  test('legacy 降级路径的辅助状态不含工具调用与轨迹', async () => {
    const { controller } = makeController('legacy', 'group-slim');
    await runToolTurn(controller);
    const aux = (controller as any).getAuxiliaryState();
    expect(aux.toolCalls.size).toBe(0);
    expect(aux.recentEvents).toEqual([]);
    expect(aux.thinkingText).toContain('先看目录再回答');
  });
});

describe.each<Mode>(['streaming', 'v1', 'legacy'])(
  'T4/T5/T10 group-slim 终态 · %s 路径',
  (mode) => {
    test('完成卡只留正文、思考、模型、耗时', async () => {
      const mock = makeController(mode, 'group-slim');
      await runToolTurn(mock.controller);
      mock.cardUpdate.mockClear();
      mock.messagePatch.mockClear();
      await mock.controller.complete('回答');
      expect(mock.controller.currentState).toBe('completed');

      await mock.controller.patchUsageNote(USAGE);
      const card = lastCardPayload(mode, mock.cardUpdate, mock.messagePatch);
      const json = JSON.stringify(card);
      expect(json).toContain('回答');
      expect(json).toContain('⏱');
      expect(json).toContain('1.0s');
      expect(json).not.toContain('3 轮');
      expect(json).not.toContain('🔁');
      expect(json).not.toContain('🛠');
      expect(hasElement(card, CARD_ELEMENT_IDS.TOOLS_PANEL_FINAL)).toBe(false);

      if (mode !== 'streaming') return;
      expect(json).toContain('先看目录再回答');
      const meta = JSON.stringify(findElement(card, CARD_ELEMENT_IDS.META_ROW));
      expect(meta).toContain('⏱ 耗时');
      expect(meta).toContain('🤖 模型');
    });
  },
);

describe('T6 full 终态对照（私聊不变）', () => {
  test('streaming 路径完成卡仍有轮数、工具次数与工具面板', async () => {
    const mock = makeController('streaming', 'full');
    await runToolTurn(mock.controller);
    await mock.controller.complete('回答');
    await mock.controller.patchUsageNote(USAGE);
    const card = lastCardPayload(
      'streaming',
      mock.cardUpdate,
      mock.messagePatch,
    );
    const meta = JSON.stringify(findElement(card, CARD_ELEMENT_IDS.META_ROW));
    expect(meta).toContain('3 轮');
    expect(meta).toContain('🛠 工具');
    expect(hasElement(card, CARD_ELEMENT_IDS.TOOLS_PANEL_FINAL)).toBe(true);
  });
});

describe('T7 createStreamingSession 按 chat_type 选择展示', () => {
  beforeEach(() => {
    fakeInner.chatType = undefined;
    fakeInner.chatTypeKeys = [];
  });

  test.each([
    ['group', 'group-slim'],
    ['p2p', 'full'],
    [undefined, 'full'],
  ] as const)('chat_type=%s → %s', async (chatType, expected) => {
    fakeInner.chatType = chatType;
    const channel = createFeishuChannel({} as never);
    await channel.connect({} as never);
    const session = await channel.createStreamingSession!('oc_chat');
    expect(session).toBeInstanceOf(StreamingCardController);
    controllers.push(session as StreamingCardController);
    expect((session as any).presentation).toBe(expected);
    // chatTypeById 以原生 oc_ chat id 为键（入站写入同键）。
    expect(fakeInner.chatTypeKeys).toEqual(['oc_chat']);
  });
});
