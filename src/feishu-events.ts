import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from './logger.js';
import { resolveJidByMessageId } from './feishu-streaming-card.js';
import {
  buildFollowUpActionResultCard,
  parseCardCallbackEnvelope,
} from './feishu-cards/builder.js';
import type { FollowUpAction, FollowUpActionResult } from './types.js';
import type {
  FeishuMentionLike,
  IncomingMessagePayload,
} from './feishu-inbox.js';

// 飞书 WS 事件注册：创建 EventDispatcher 并注册 5 个事件键。
// connectOptions / client 在事件到达时才读取，必须经访问器取当前值
// （stop()/connect() 会置空或替换它们）。

// 5 个事件 handler 实际用到的连接回调。
interface FeishuEventConnectOptions {
  /** Bot 被添加到群聊时调用（自动注册群组） */
  onBotAddedToGroup?: (chatJid: string, chatName: string) => void;
  /** Bot 被移出群聊或群被解散时调用（自动解绑 IM 绑定） */
  onBotRemovedFromGroup?: (chatJid: string) => void;
  /** 飞书流式卡片按钮中断回调 */
  onCardInterrupt?: (
    chatJid: string,
    operatorImId: string,
  ) => FollowUpActionResult;
  /** Handle buttons on the compact queued-message card. */
  onFollowUpCardAction?: (input: {
    sourceJid: string;
    targetJid: string;
    messageId: string;
    action: FollowUpAction;
    expectedRunId: string;
    operatorImId: string;
  }) => Promise<FollowUpActionResult> | FollowUpActionResult;
  normalizeIncomingJid?: (jid: string) => string;
}

export interface FeishuEventsDeps {
  handleIncomingMessage: (
    payload: IncomingMessagePayload,
    source: 'ws' | 'backfill',
  ) => Promise<void>;
  toEpochMs: (value: string | number | undefined) => number;
  getConnectOptions: () => FeishuEventConnectOptions | null;
  getClient: () => lark.Client | null;
}

export function buildFeishuEventHandlers(
  deps: FeishuEventsDeps,
): lark.EventDispatcher {
  const { handleIncomingMessage, toEpochMs, getConnectOptions, getClient } =
    deps;

  return new lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      try {
        const message = data.message;
        const sender = data.sender as typeof data.sender & {
          sender_type?: string;
          tenant_key?: string;
          sender_name?: string;
          sender_id?: {
            open_id?: string;
            user_id?: string;
            union_id?: string;
          };
        };
        await handleIncomingMessage(
          {
            chatId: message.chat_id,
            messageId: message.message_id,
            rootId: message.root_id,
            parentId: message.parent_id,
            threadId: message.thread_id,
            createTimeMs: toEpochMs(message.create_time),
            messageType: message.message_type,
            content: message.content,
            chatType: message.chat_type,
            mentions: message.mentions as FeishuMentionLike[] | undefined,
            senderOpenId: sender.sender_id?.open_id || '',
            senderUserId: sender.sender_id?.user_id,
            senderUnionId: sender.sender_id?.union_id,
            senderName: sender.sender_name,
            senderTenantKey: sender.tenant_key,
            senderType: sender.sender_type,
          },
          'ws',
        );
      } catch (err) {
        logger.error({ err }, 'Error handling Feishu message');
      }
    },
    'im.chat.member.bot.added_v1': async (data) => {
      try {
        const chatId = data.chat_id;
        if (!chatId) return;
        const rawJid = `feishu:${chatId}`;
        const chatJid =
          getConnectOptions()?.normalizeIncomingJid?.(rawJid) ?? rawJid;
        const chatName = data.name || '飞书群聊';
        logger.info({ chatJid, chatName }, 'Bot added to Feishu group');
        getConnectOptions()?.onBotAddedToGroup?.(chatJid, chatName);
      } catch (err) {
        logger.error({ err }, 'Error handling bot added to group event');
      }
    },
    'im.chat.member.bot.deleted_v1': async (data) => {
      try {
        const chatId = data.chat_id;
        if (!chatId) return;
        const rawJid = `feishu:${chatId}`;
        const chatJid =
          getConnectOptions()?.normalizeIncomingJid?.(rawJid) ?? rawJid;
        logger.info({ chatJid }, 'Bot removed from Feishu group');
        getConnectOptions()?.onBotRemovedFromGroup?.(chatJid);
      } catch (err) {
        logger.error({ err }, 'Error handling bot removed from group event');
      }
    },
    'im.chat.disbanded_v1': async (data) => {
      try {
        const chatId = data.chat_id;
        if (!chatId) return;
        const rawJid = `feishu:${chatId}`;
        const chatJid =
          getConnectOptions()?.normalizeIncomingJid?.(rawJid) ?? rawJid;
        logger.info({ chatJid }, 'Feishu group disbanded');
        getConnectOptions()?.onBotRemovedFromGroup?.(chatJid);
      } catch (err) {
        logger.error({ err }, 'Error handling group disbanded event');
      }
    },
    'card.action.trigger': async (data: any) => {
      try {
        const envelope = parseCardCallbackEnvelope(data);
        if (!envelope) {
          logger.debug(
            { keys: Object.keys(data ?? {}).join(',') },
            'Feishu card action ignored: no actionable button value',
          );
          return;
        }
        const { value, cardMessageId, operatorImId } = envelope;
        const action = value.action;
        if (!cardMessageId) return;

        let result: FollowUpActionResult | undefined;
        if (action === 'interrupt_stream') {
          const chatJid = resolveJidByMessageId(cardMessageId);
          if (!chatJid) {
            logger.debug(
              { cardMessageId },
              'Card action: no mapping for messageId',
            );
            return;
          }
          result = getConnectOptions()?.onCardInterrupt?.(
            chatJid,
            operatorImId,
          );
        } else if (
          action === 'steer_queued' ||
          action === 'cancel_queued' ||
          action === 'interrupt_and_run'
        ) {
          const mappedAction: FollowUpAction =
            action === 'steer_queued'
              ? 'steer'
              : action === 'cancel_queued'
                ? 'cancel'
                : 'interrupt_and_run';
          if (
            typeof value.sourceJid !== 'string' ||
            typeof value.targetJid !== 'string' ||
            typeof value.messageId !== 'string' ||
            typeof value.expectedRunId !== 'string'
          ) {
            return;
          }
          result = await getConnectOptions()?.onFollowUpCardAction?.({
            sourceJid: value.sourceJid,
            targetJid: value.targetJid,
            messageId: value.messageId,
            action: mappedAction,
            expectedRunId: value.expectedRunId,
            operatorImId,
          });
        }

        if (!result) return;
        if (!result.ok) {
          return {
            toast: {
              type: 'warning',
              content: result.message,
            },
          };
        }
        const resultCard = buildFollowUpActionResultCard(
          result.message,
          result.ok,
        );
        // BUG-07: the clicking client renders the callback response; an empty
        // response kept its stale queued card even after a successful PATCH.
        // Answer with the result card + toast; PATCH remains for other viewers.
        const response = {
          toast: { type: 'success', content: result.message },
          card: { type: 'raw', data: resultCard },
        };
        const client = getClient();
        if (!client) return response;
        try {
          // 业务错误码不抛异常（HTTP 200 + code!=0 时尤其如此），必须记录响应，
          // 否则卡片更新失败会退化成无痕迹的静默成功。
          const patchResp = await client.im.v1.message.patch({
            path: { message_id: cardMessageId },
            data: { content: JSON.stringify(resultCard) },
          });
          logger.info(
            {
              cardMessageId,
              code: (patchResp as { code?: number } | undefined)?.code,
              msg: (patchResp as { msg?: string } | undefined)?.msg,
            },
            'Feishu follow-up card patched',
          );
        } catch (err) {
          logger.warn(
            { err, cardMessageId },
            'Feishu follow-up card patch failed; callback response still updates the clicker',
          );
        }
        return response;
      } catch (err) {
        logger.error({ err }, 'Error handling card action trigger');
      }
    },
  });
}
