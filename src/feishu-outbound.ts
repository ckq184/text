import crypto from 'node:crypto';
import fs from 'fs';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type * as lark from '@larksuiteoapi/node-sdk';
import { ChannelPreSendRejection } from './channel-errors.js';
import type { ChannelMessageDeliveryOptions } from './im-channel.js';
import { logger } from './logger.js';
import { parsePrebuiltInteractiveCardText } from './feishu-cards/builder.js';
import { splitCodeBlockSafe } from './feishu-card-shared.js';
import {
  processingIndicatorKey,
  type ExactAsyncIndicatorRegistry,
} from './processing-indicator.js';

// 飞书底层发送链：反应、发送者名称、文本/卡片/图片/文件发送。
// sendMessage 图片附件失败必须原样抛出（tests/im-send-strict-ack.test.ts 锁定，
// 不得改成静默降级）。

// Keeps a card of Chinese text (3 bytes a character) under the ~30KB limit.
const PLAIN_CARD_MAX_CHARS = 7000;

interface FeishuRouteTarget {
  raw: string;
  chatId: string;
  threadId?: string;
  rootMessageId?: string;
  replyInThread: boolean;
}

export interface FeishuSenderDeps {
  getClient: () => lark.Client | null;
  senderNameCache: Map<string, string>;
  lastMessageIdByChat: Map<string, string>;
  chatTypeById: Map<string, string>;
  ackReactions: ExactAsyncIndicatorRegistry<{
    messageId: string;
    reactionId: string;
  }>;
  parseFeishuRouteTarget: (raw: string) => FeishuRouteTarget;
  resolveFeishuMessageAnchor: (input: {
    target: FeishuRouteTarget;
    chatType?: string;
    lastMessageId?: string;
  }) => string | undefined;
  requireFeishuRouteTarget: (raw: string) => FeishuRouteTarget;
  assertFeishuApiSuccess: (operation: string, response: unknown) => void;
  feishuApiErrorCode: (error: unknown) => number | undefined;
  requireFeishuUploadKey: (
    operation: string,
    response: unknown,
    key: 'image_key' | 'file_key',
  ) => string;
  getFileType: (
    ext: string,
  ) => 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';
  buildInteractiveCard: (text: string) => object;
  buildPostMdFallback: (text: string) => string;
  CARD_TABLE_LIMIT: number;
  FEISHU_THREAD_REPLY_UNSUPPORTED_CODES: Set<number>;
}

export function createFeishuSender(deps: FeishuSenderDeps) {
  const {
    getClient,
    senderNameCache,
    lastMessageIdByChat,
    chatTypeById,
    ackReactions,
    parseFeishuRouteTarget,
    resolveFeishuMessageAnchor,
    requireFeishuRouteTarget,
    assertFeishuApiSuccess,
    feishuApiErrorCode,
    requireFeishuUploadKey,
    getFileType,
    buildInteractiveCard,
    buildPostMdFallback,
    CARD_TABLE_LIMIT,
    FEISHU_THREAD_REPLY_UNSUPPORTED_CODES,
  } = deps;

  function getSenderName(openId: string): string {
    return senderNameCache.get(openId) || openId;
  }

  async function addReaction(
    messageId: string,
    emojiType: string,
  ): Promise<string | null> {
    const client = getClient();
    try {
      const res = (await client!.im.messageReaction.create({
        path: { message_id: messageId },
        data: {
          reaction_type: { emoji_type: emojiType },
        },
      })) as { data?: { reaction_id?: string } };
      return res.data?.reaction_id || null;
    } catch (err) {
      logger.debug({ err, messageId, emojiType }, 'Failed to add reaction');
      return null;
    }
  }

  async function removeReactionStrict(
    messageId: string,
    reactionId: string,
  ): Promise<void> {
    const client = getClient();
    await client!.im.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  }

  function clearAckForInput(
    rawTarget: string,
    inputMessageId: string,
  ): Promise<void> {
    const target = parseFeishuRouteTarget(rawTarget);
    return ackReactions.clear(
      processingIndicatorKey(target.raw, inputMessageId),
    );
  }

  function p2pLastMessageId(target: FeishuRouteTarget): string | undefined {
    return resolveFeishuMessageAnchor({
      target,
      chatType: chatTypeById.get(target.chatId),
      lastMessageId: lastMessageIdByChat.get(target.chatId),
    });
  }

  async function replyToFeishuMessage(
    messageId: string,
    msgType: string,
    content: string,
    replyInThread: boolean,
    uuid?: string,
  ): Promise<string | undefined> {
    const client = getClient();
    if (!client) throw new Error('Feishu client is not initialized');
    const reply = async (threaded: boolean): Promise<string | undefined> => {
      const response = await client!.im.message.reply({
        path: { message_id: messageId },
        data: {
          content,
          msg_type: msgType,
          ...(threaded ? { reply_in_thread: true } : {}),
          ...(uuid ? { uuid } : {}),
        },
      });
      assertFeishuApiSuccess('Feishu message.reply', response);
      return response?.data?.message_id;
    };
    try {
      return await reply(replyInThread);
    } catch (error) {
      const code = feishuApiErrorCode(error);
      if (
        !replyInThread ||
        !code ||
        !FEISHU_THREAD_REPLY_UNSUPPORTED_CODES.has(code)
      ) {
        throw error;
      }
      logger.info(
        { messageId, msgType, code },
        'Feishu reply_in_thread unsupported; retrying this message as a plain reply',
      );
      // Retry exactly this physical send step. Uploads and any already-sent
      // sibling attachments remain untouched.
      return await reply(false);
    }
  }

  /**
   * Low-level send: explicit roots use reply_in_thread; known P2P chats may
   * reply to their latest inbound message. A bare group target always creates
   * a top-level message and can never inherit the group's most recent topic.
   */
  async function sendToFeishu(
    chatId: string,
    msgType: string,
    content: string,
    uuid?: string,
  ): Promise<string | undefined> {
    const client = getClient();
    if (!client) throw new Error('Feishu client is not initialized');
    const target = requireFeishuRouteTarget(chatId);
    const receiveIdType = target.chatId.startsWith('oc_')
      ? 'chat_id'
      : 'open_id';
    const replyMsgId = target.rootMessageId || p2pLastMessageId(target);
    if (replyMsgId) {
      return replyToFeishuMessage(
        replyMsgId,
        msgType,
        content,
        target.replyInThread,
        uuid,
      );
    } else {
      const response = await client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: {
          receive_id: target.chatId,
          msg_type: msgType,
          content,
          ...(uuid ? { uuid } : {}),
        },
      });
      assertFeishuApiSuccess('Feishu message.create', response);
      return response?.data?.message_id;
    }
  }

  async function sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
    options?: ChannelMessageDeliveryOptions,
  ): Promise<void> {
    const client = getClient();
    if (!client) {
      throw new Error('Feishu client is not initialized');
    }

    requireFeishuRouteTarget(chatId);

    // Feishu delivers one message per uuid (50 chars max) within an hour. A
    // retry rebuilds the same parts in the same order, so each keeps its uuid.
    let sends = 0;
    const send = (msgType: string, content: string) => {
      const key = options?.idempotencyKey;
      const uuid =
        key &&
        crypto
          .createHash('sha256')
          .update(`${key}:${sends++}:${msgType}`)
          .digest('hex')
          .slice(0, 32);
      return sendToFeishu(chatId, msgType, content, uuid);
    };

    try {
      // Proactive-mode workspace Agents speak as ordinary native rich-text
      // messages. They never enter the interactive-card presentation lane.
      if (options?.presentation === 'native') {
        await send('post', buildPostMdFallback(text));
      } else {
        const bareCard = parsePrebuiltInteractiveCardText(text);
        if (bareCard) {
          // Pre-built Feishu interactive card JSON — send the bare card
          // object directly (the {type:'interactive'} wrapper is rejected
          // by message.create with Feishu 200621, see builder.ts).
          await send('interactive', JSON.stringify(bareCard));
          return;
        }

        // Count markdown tables to decide format upfront — Feishu cards have
        // a table limit. Each table has exactly one separator row.
        const tableCount = (text.match(/^\|[\s:-]+\|/gm) || []).length;
        const usePostMd = tableCount > CARD_TABLE_LIMIT;

        if (usePostMd) {
          await send('post', buildPostMdFallback(text));
        } else {
          // One card keeps at most four sections and Feishu limits its size,
          // so long text goes out as several cards.
          for (const part of splitCodeBlockSafe(text, PLAIN_CARD_MAX_CHARS)) {
            const content = JSON.stringify(buildInteractiveCard(part));
            try {
              await send('interactive', content);
            } catch (err) {
              // Without a Feishu code the card may already be in the chat.
              if (feishuApiErrorCode(err) === undefined) throw err;
              logger.warn(
                { err, chatId },
                'Feishu interactive send failed, fallback to post+md',
              );
              await send('post', buildPostMdFallback(part));
            }
          }
        }
      }
      logger.debug(
        { chatId, presentation: options?.presentation ?? 'default' },
        'Sent Feishu message',
      );

      for (const localImagePath of localImagePaths || []) {
        try {
          const uploadRes = (await client.im.v1.image.create({
            data: {
              image_type: 'message',
              image: fs.createReadStream(localImagePath),
            },
          })) as
            | { image_key?: string; data?: { image_key?: string } }
            | null
            | undefined;
          const imageKey = requireFeishuUploadKey(
            'Feishu image.create',
            uploadRes,
            'image_key',
          );
          await send('image', JSON.stringify({ image_key: imageKey }));
        } catch (imageErr) {
          logger.error(
            { chatId, localImagePath, err: imageErr },
            'Failed to send Feishu image attachment',
          );
          throw imageErr;
        }
      }
    } catch (err) {
      logger.error({ err, chatId }, 'Failed to send Feishu message');
      throw err;
    }
  }

  async function sendImage(
    chatId: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    _fileName?: string /* Feishu image API has no filename field, intentionally unused */,
  ): Promise<void> {
    const client = getClient();
    if (!client) {
      throw new ChannelPreSendRejection('Feishu client is not initialized');
    }

    requireFeishuRouteTarget(chatId);

    try {
      // Step 1: Upload image to Feishu to get image_key
      const uploadResult = (await client.im.v1.image.create({
        data: {
          image_type: 'message',
          image: imageBuffer,
        },
      })) as
        | { image_key?: string; data?: { image_key?: string } }
        | null
        | undefined;

      const imageKey = requireFeishuUploadKey(
        'Feishu image.create',
        uploadResult,
        'image_key',
      );

      // Step 2: Send image message
      await sendToFeishu(
        chatId,
        'image',
        JSON.stringify({ image_key: imageKey }),
      );

      // Step 3: If caption provided, send it as a follow-up text message
      if (caption) {
        await sendToFeishu(chatId, 'text', JSON.stringify({ text: caption }));
      }
      logger.info(
        { chatId, imageKey, mimeType, size: imageBuffer.length },
        'Feishu image sent',
      );
    } catch (err) {
      logger.error({ err, chatId, mimeType }, 'Failed to send Feishu image');
      throw err;
    }
  }

  async function sendFile(
    chatId: string,
    filePath: string,
    fileName: string,
  ): Promise<void> {
    const client = getClient();
    if (!client) {
      throw new ChannelPreSendRejection('Feishu client is not initialized');
    }

    requireFeishuRouteTarget(chatId);

    try {
      const buffer = await fsPromises.readFile(filePath);

      // Check file size limit (30MB)
      const MAX_FILE_SIZE = 30 * 1024 * 1024;
      if (buffer.length > MAX_FILE_SIZE) {
        throw new ChannelPreSendRejection(
          `文件大小超过 30MB 限制 (${(buffer.length / 1024 / 1024).toFixed(2)}MB)`,
        );
      }

      const ext = path.extname(fileName);
      const fileType = getFileType(ext);

      // Upload file
      const uploadResult = (await client.im.v1.file.create({
        data: {
          file_type: fileType,
          file_name: fileName,
          file: buffer,
        },
      })) as
        | { file_key?: string; data?: { file_key?: string } }
        | null
        | undefined;

      const fileKey = requireFeishuUploadKey(
        'Feishu file.create',
        uploadResult,
        'file_key',
      );

      // Determine msg_type: Feishu requires upload file_type and send msg_type to match.
      // mp4 → media (video message), opus → audio (audio message), others → file.
      const msgType =
        fileType === 'mp4' ? 'media' : fileType === 'opus' ? 'audio' : 'file';

      // Send file message
      await sendToFeishu(
        chatId,
        msgType,
        JSON.stringify({ file_key: fileKey }),
      );
      logger.info(
        { chatId, fileName, fileSize: buffer.length },
        'File sent to Feishu',
      );
    } catch (err) {
      logger.error({ err, chatId, filePath }, 'Failed to send file to Feishu');
      throw err;
    }
  }

  return {
    sendMessage,
    sendImage,
    sendFile,
    sendToFeishu,
    getSenderName,
    addReaction,
    removeReactionStrict,
    clearAckForInput,
    p2pLastMessageId,
  };
}
