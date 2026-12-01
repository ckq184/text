/**
 * NEW-05 ④ / ⑤：trace 链接功能彻底下线后的飞书卡片契约。
 *
 * - 三条卡片路径（streaming 后端 / CardKit v1 / legacy message.patch）完成
 *   后不再出现「查看完整运行轨迹」（卡片负载级的回归守卫；符号级由 T6 锁定）；
 * - `patchUsageNote` 的「⏱ 用时 · 轮次」文案在三路径上原样保留；
 * - 源码契约：`src/` 与 `CLAUDE.md` 不再出现 trace 链接相关符号与环境变量。
 *
 * TDD 记录：红转绿的载体是 T6（基线 `src/` 含这些符号）。T5 在当前形态下是
 * 卡片负载级的回归守卫——测试不配置链接，基线上卡片本就不带链接，T5 在基线
 * 即为绿，守住的是「耗时文案与面板不随链接删除而丢失」。
 */

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

import { CARD_ELEMENT_IDS } from '../src/feishu-cards/sections.js';
import { StreamingCardController } from '../src/feishu-streaming-card.js';

type Mode = 'streaming' | 'v1' | 'legacy';

/** 与 feishu-cardkit-controller 同构的假 Lark client；按 mode 选定建卡后端。 */
function makeClient(mode: Mode) {
  let cardCreates = 0;
  const cardCreate = vi.fn().mockImplementation(async () => {
    cardCreates += 1;
    // streaming 后端先尝试；v1 模式下首次失败即落到 CardKit v1。
    if (mode === 'legacy' || (mode === 'v1' && cardCreates === 1)) {
      throw new Error('backend unavailable');
    }
    return { code: 0, data: { card_id: `card_${cardCreates}` } };
  });
  const cardUpdate = vi.fn().mockResolvedValue({ code: 0 });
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
          content: vi.fn().mockResolvedValue({ code: 0 }),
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
  return { client, cardUpdate, messagePatch };
}

/** 最近一次终态写入的卡片 JSON（streaming / v1 走 card.update，legacy 走 message.patch）。 */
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

function findElement(
  value: unknown,
  elementId: string,
): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findElement(item, elementId);
      if (found !== null) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.element_id === elementId) return record;
  for (const child of Object.values(record)) {
    const found = findElement(child, elementId);
    if (found !== null) return found;
  }
  return null;
}

const controllers: StreamingCardController[] = [];

async function makeCompletedController(mode: Mode, chatId: string) {
  const mock = makeClient(mode);
  const controller = new StreamingCardController({
    client: mock.client as never,
    chatId,
  });
  controllers.push(controller);
  controller.appendThinking('先看目录再回答');
  controller.startTool('t1', 'read');
  controller.endTool('t1', false);
  controller.append('回答');
  await vi.waitFor(() => expect(controller.currentState).toBe('streaming'));
  mock.cardUpdate.mockClear();
  mock.messagePatch.mockClear();
  await controller.complete('回答');
  expect(controller.currentState).toBe('completed');
  return { ...mock, controller };
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  vi.restoreAllMocks();
});

describe.each<Mode>(['streaming', 'v1', 'legacy'])(
  'trace 链接下线 · %s 卡片路径',
  (mode) => {
    test('T5 完成后的卡片不含「查看完整运行轨迹」，耗时文案仍在', async () => {
      const mock = await makeCompletedController(mode, `oc_${mode}`);
      const card = lastCardPayload(mode, mock.cardUpdate, mock.messagePatch);
      const completed = JSON.stringify(card);
      expect(completed).not.toContain('查看完整运行轨迹');
      expect(completed).not.toContain('trace=1');

      await mock.controller.patchUsageNote({ durationMs: 1000, numTurns: 3 });

      const withUsage = JSON.stringify(
        lastCardPayload(mode, mock.cardUpdate, mock.messagePatch),
      );
      expect(withUsage).toContain('⏱');
      expect(withUsage).toContain('1.0s');
      expect(withUsage).toContain('3 轮');
      expect(withUsage).not.toContain('查看完整运行轨迹');
      expect(withUsage).not.toContain('trace=1');

      if (mode !== 'streaming') return;
      // streaming 终态卡原本用 footer 槽位承载链接：删掉后思考过程、工具
      // 调用面板与 meta 行（用量事件晚于 result 到达，定稿时只有工具统计）
      // 必须原样保留。
      expect(completed).toContain('先看目录再回答');
      expect(completed).toContain('read');
      const metaBeforeUsage = JSON.stringify(
        findElement(card, CARD_ELEMENT_IDS.META_ROW),
      );
      expect(metaBeforeUsage).toContain('🛠 工具');
      expect(metaBeforeUsage).not.toContain('⏱ 耗时');
    });
  },
);

describe('T6 源码契约：trace 链接符号彻底删除', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const sourceFiles = fs
    .readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'));

  test.each([
    'CKQCLAW_WEB_URL',
    'buildWebTraceUrl',
    'setTraceUrl',
    'traceUrl',
    'traceFooterLink',
    'mergeFooterNote',
    '查看完整运行轨迹',
  ])('src/ 下不再出现 %s', (token) => {
    const offenders = sourceFiles.filter((file) =>
      fs.readFileSync(path.join(root, 'src', file), 'utf8').includes(token),
    );
    expect(offenders).toEqual([]);
  });

  test('CLAUDE.md 环境变量表不再列出 CKQCLAW_WEB_URL', () => {
    expect(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8')).not.toContain(
      'CKQCLAW_WEB_URL',
    );
  });
});
