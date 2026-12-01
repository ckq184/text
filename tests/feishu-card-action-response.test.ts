/**
 * BUG-07 (smoke 2026-11-30): clicking 立即发送 / 删除 on the queued-message
 * card ran the action and PATCHed the message (code 0), but the clicker's card
 * never changed: the callback returned an empty response, so the Feishu client
 * kept its local card. The callback response itself must carry the result
 * card (and a toast) so the clicking client re-renders immediately.
 */
import { describe, expect, test, vi } from 'vitest';
import { buildFeishuEventHandlers } from '../src/feishu-events.js';
import { buildFollowUpActionResultCard } from '../src/feishu-cards/builder.js';

function cardActionHandler(options: {
  result: { ok: boolean; message: string };
  patch?: ReturnType<typeof vi.fn>;
}) {
  const patch =
    options.patch ?? vi.fn(async () => ({ code: 0, msg: 'success' }));
  const dispatcher = buildFeishuEventHandlers({
    handleIncomingMessage: async () => {},
    toEpochMs: () => 0,
    getConnectOptions: () => ({
      onFollowUpCardAction: async () => ({
        ...options.result,
        state: 'queued' as const,
      }),
    }),
    getClient: () => ({ im: { v1: { message: { patch } } } }) as never,
  });
  const handle = (
    dispatcher as unknown as {
      handles: Map<string, (data: unknown) => Promise<unknown>>;
    }
  ).handles.get('card.action.trigger');
  if (!handle) throw new Error('card.action.trigger handler not registered');
  return { handle, patch };
}

const clickSteer = {
  operator: { open_id: 'ou_clicker' },
  action: {
    value: {
      action: 'steer_queued',
      sourceJid: 'feishu:oc_dm#account:a1',
      targetJid: 'web:main#agent:x',
      messageId: 'msg-1',
      expectedRunId: 'run-1',
    },
    tag: 'button',
  },
  context: { open_message_id: 'om_card', open_chat_id: 'oc_dm' },
};

describe('Feishu queued-card action response', () => {
  test('returns the result card and a toast in the callback response', async () => {
    const message = '正在根据这条消息调整当前任务。';
    const { handle } = cardActionHandler({ result: { ok: true, message } });

    const response = await handle(clickSteer);

    expect(response).toEqual({
      toast: { type: 'success', content: message },
      card: {
        type: 'raw',
        data: buildFollowUpActionResultCard(message, true),
      },
    });
  });

  test('still answers the clicker when the PATCH for other viewers fails', async () => {
    const patch = vi.fn(async () => {
      throw new Error('network down');
    });
    const { handle } = cardActionHandler({
      result: { ok: true, message: '已删除' },
      patch,
    });

    const response = (await handle(clickSteer)) as { card?: unknown };

    expect(patch).toHaveBeenCalledOnce();
    expect(response.card).toBeDefined();
  });

  test('a rejected action keeps the warning toast and the card unchanged', async () => {
    const { handle } = cardActionHandler({
      result: {
        ok: false,
        message: '为保证消息顺序，只能中断后立即执行队首消息。',
      },
    });

    expect(await handle(clickSteer)).toEqual({
      toast: {
        type: 'warning',
        content: '为保证消息顺序，只能中断后立即执行队首消息。',
      },
    });
  });
});
