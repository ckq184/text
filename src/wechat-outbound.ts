/**
 * WeChat iLink 出站发送链。
 *
 *   - sendMessageApi：文本 sendmessage（client_id 随机 + strict ack）；
 *   - getTypingTicket / sendTypingApi：getconfig + sendtyping（失败仅
 *     debug 日志静默降级）；
 *   - sendMessage / sendImage / sendFile / sendTyping：context_token 查缓存、
 *     caption 先行分片、CDN 上传、MAX_FILE_SIZE 上限、失败原样上抛——strict
 *     ack 语义不得改成静默降级。
 *
 * contextTokens 与 src/wechat.ts 的 contextTokenCache 是同一个 Map。
 * assertWeChatApiSuccess 由 src/wechat.ts 导出，经参数注入，避免反向 import。
 */
import crypto from 'crypto';
import fs from 'fs';
import { type Dispatcher } from 'undici';
import {
  ChannelPreSendRejection,
  ChannelProviderRejection,
} from './channel-errors.js';
import { logger } from './logger.js';
import { MAX_FILE_SIZE } from './im-downloader.js';
import { uploadMediaBuffer } from './wechat-crypto.js';
import { markdownToPlainText, splitTextChunks } from './im-utils.js';
import { imageExtensionForMime } from './image-mime.js';
import { DEFAULT_BASE_URL } from './wechat-api.js';

// ─── Constants ──────────────────────────────────────────────────

export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';

const MSG_SPLIT_LIMIT = 2000; // WeChat has stricter text limits than other channels

// iLink 协议常数；注释里是未使用的备选值。
// iLink message types
// const MESSAGE_TYPE_USER = 1;
export const MESSAGE_TYPE_BOT = 2;

// iLink message item types
export const MESSAGE_ITEM_TYPE_TEXT = 1;
export const MESSAGE_ITEM_TYPE_IMAGE = 2;
// const MESSAGE_ITEM_TYPE_VOICE = 3;
export const MESSAGE_ITEM_TYPE_FILE = 4;
// const MESSAGE_ITEM_TYPE_VIDEO = 5;

// iLink message state
// const MESSAGE_STATE_NEW = 0;
// const MESSAGE_STATE_GENERATING = 1;
const MESSAGE_STATE_FINISH = 2;

// ─── Types ──────────────────────────────────────────────────────

type WeChatApiEnvelope = {
  ret?: unknown;
  errcode?: unknown;
  error_code?: unknown;
  errno?: unknown;
  code?: unknown;
  errmsg?: unknown;
  error_msg?: unknown;
  message?: unknown;
  base_resp?: { ret?: unknown; errcode?: unknown; errmsg?: unknown };
};

export interface WeChatSenderApi {
  apiPost: <T = any>(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
    trackAsPollRequest?: boolean,
  ) => Promise<T>;
  baseInfo: () => Record<string, string>;
  ensureDispatcher: () => Dispatcher;
}

// src/wechat.ts 的 WeChatConnectionConfig 的结构子集——仅收发送链实际消费
// 的 botToken / baseUrl? / cdnBaseUrl?；完整配置经结构化类型自然满足。
interface WeChatSenderConfig {
  botToken: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
}

/**
 * ISSUE-23: a provider rejection only proves nothing was delivered when no
 * earlier call of the same send (text chunk, image caption) became visible.
 * Once something did, the outcome is partial and must stay ambiguous.
 */
function demoteAfterVisibleOutput(err: unknown, visibleSent: boolean): unknown {
  if (!visibleSent || !(err instanceof ChannelProviderRejection)) return err;
  return new Error(err.message, { cause: err });
}

// ─── Factory ─────────────────────────────────────────────────────

export function createWeChatSender(
  api: WeChatSenderApi,
  contextTokens: Map<string, string>,
  config: WeChatSenderConfig,
  assertWeChatApiSuccess: (
    response: WeChatApiEnvelope,
    operation: string,
  ) => void,
) {
  const { apiPost, baseInfo, ensureDispatcher } = api;

  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  const cdnBaseUrl = config.cdnBaseUrl || DEFAULT_CDN_BASE_URL;

  // ─── API Methods ──────────────────────────────────────────

  async function sendItem(
    toUserId: string,
    contextToken: string,
    item: Record<string, unknown>,
    operation: string,
  ): Promise<void> {
    const resp = await apiPost<WeChatApiEnvelope>('ilink/bot/sendmessage', {
      msg: {
        to_user_id: toUserId,
        context_token: contextToken,
        item_list: [item],
        message_type: MESSAGE_TYPE_BOT,
        message_state: MESSAGE_STATE_FINISH,
        client_id: String(crypto.randomBytes(4).readUInt32BE(0)),
      },
      base_info: baseInfo(),
    });

    assertWeChatApiSuccess(resp, operation);
  }

  async function sendMessageApi(
    toUserId: string,
    contextToken: string,
    text: string,
  ): Promise<void> {
    await sendItem(
      toUserId,
      contextToken,
      { type: MESSAGE_ITEM_TYPE_TEXT, text_item: { text } },
      'sendMessage',
    );
  }

  async function getTypingTicket(
    ilinkUserId: string,
    contextToken: string,
  ): Promise<string | null> {
    try {
      const res = await apiPost<{ typing_ticket?: string }>(
        'ilink/bot/getconfig',
        {
          ilink_user_id: ilinkUserId,
          context_token: contextToken,
          base_info: baseInfo(),
        },
      );
      return res.typing_ticket || null;
    } catch (err) {
      logger.debug({ err }, 'WeChat getconfig failed');
      return null;
    }
  }

  async function sendTypingApi(
    ilinkUserId: string,
    typingTicket: string,
    status: 1 | 2,
  ): Promise<void> {
    try {
      await apiPost('ilink/bot/sendtyping', {
        ilink_user_id: ilinkUserId,
        typing_ticket: typingTicket,
        status,
        base_info: baseInfo(),
      });
    } catch (err) {
      logger.debug({ err, status }, 'WeChat sendtyping failed');
    }
  }

  // ─── Sender Methods ───────────────────────────────────────

  async function sendMessage(chatId: string, text: string): Promise<void> {
    // chatId is the raw WeChat user ID (prefix already stripped by IM manager)
    const userId = chatId;

    const contextToken = contextTokens.get(userId);
    if (!contextToken) {
      logger.warn(
        { chatId },
        'No context_token available for WeChat user, cannot send message',
      );
      throw new ChannelPreSendRejection(
        `No context_token available for WeChat chat ${chatId}`,
      );
    }

    let visibleSent = false;
    try {
      const plainText = markdownToPlainText(text);
      const chunks = splitTextChunks(plainText, MSG_SPLIT_LIMIT);

      for (const chunk of chunks) {
        await sendMessageApi(userId, contextToken, chunk);
        visibleSent = true;
      }

      logger.info({ chatId }, 'WeChat message sent');
    } catch (err) {
      logger.error({ err, chatId }, 'Failed to send WeChat message');
      throw demoteAfterVisibleOutput(err, visibleSent);
    }
  }

  async function sendImage(
    chatId: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
  ): Promise<void> {
    const userId = chatId;

    const contextToken = contextTokens.get(userId);
    if (!contextToken) {
      logger.warn(
        { chatId },
        'No context_token for WeChat user, cannot send image',
      );
      throw new ChannelPreSendRejection(
        `No context_token available for WeChat chat ${chatId}`,
      );
    }

    if (imageBuffer.length > MAX_FILE_SIZE) {
      throw new ChannelPreSendRejection(
        `WeChat image size ${imageBuffer.length} exceeds max ${MAX_FILE_SIZE}`,
      );
    }

    const ext = imageExtensionForMime(mimeType);
    const resolvedFileName = fileName ?? `image_${Date.now()}${ext}`;

    let visibleSent = false;
    try {
      // Optional caption is sent first as a separate text message — WeChat's
      // sendmessage API does not accept mixed text+image item_list payloads.
      if (caption) {
        const plain = markdownToPlainText(caption);
        for (const chunk of splitTextChunks(plain, MSG_SPLIT_LIMIT)) {
          await sendMessageApi(userId, contextToken, chunk);
          visibleSent = true;
        }
      }

      // Upload to WeChat CDN (getuploadurl → AES-128-ECB encrypt → PUT ciphertext).
      const upload = await uploadMediaBuffer({
        buf: imageBuffer,
        fileName: resolvedFileName,
        toUserId: userId,
        baseUrl,
        token: config.botToken,
        cdnBaseUrl,
        mediaType: 1, // MEDIA_IMAGE
        dispatcher: ensureDispatcher(),
      });

      await sendItem(
        userId,
        contextToken,
        {
          type: MESSAGE_ITEM_TYPE_IMAGE,
          image_item: {
            media: {
              encrypt_query_param: upload.downloadEncryptedQueryParam,
              aes_key: upload.aeskey,
              encrypt_type: 1,
            },
            mid_size: upload.fileSizeCiphertext,
          },
        },
        'sendImage',
      );

      logger.info(
        { chatId, size: imageBuffer.length, fileName: resolvedFileName },
        'WeChat image sent',
      );
    } catch (err) {
      logger.error({ err, chatId }, 'Failed to send WeChat image');
      throw demoteAfterVisibleOutput(err, visibleSent);
    }
  }

  async function sendFile(
    chatId: string,
    filePath: string,
    fileName: string,
  ): Promise<void> {
    const userId = chatId;

    const contextToken = contextTokens.get(userId);
    if (!contextToken) {
      logger.warn(
        { chatId },
        'No context_token for WeChat user, cannot send file',
      );
      throw new ChannelPreSendRejection(
        `No context_token available for WeChat chat ${chatId}`,
      );
    }

    // Single readFile + size check, then pass buffer to uploadMediaBuffer.
    const buf = await fs.promises.readFile(filePath);
    if (buf.length > MAX_FILE_SIZE) {
      throw new ChannelPreSendRejection(
        `WeChat file size ${buf.length} exceeds max ${MAX_FILE_SIZE}`,
      );
    }

    try {
      // Upload raw bytes to WeChat CDN as FILE attachment (mediaType=3).
      const upload = await uploadMediaBuffer({
        buf,
        fileName,
        toUserId: userId,
        baseUrl,
        token: config.botToken,
        cdnBaseUrl,
        mediaType: 3, // MEDIA_FILE
        dispatcher: ensureDispatcher(),
      });

      await sendItem(
        userId,
        contextToken,
        {
          type: MESSAGE_ITEM_TYPE_FILE,
          file_item: {
            media: {
              encrypt_query_param: upload.downloadEncryptedQueryParam,
              aes_key: upload.aeskey,
              encrypt_type: 1,
            },
            file_name: fileName,
            // 'len' is the raw (plaintext) file size as a string — per
            // nightsailer/wechat-clawbot reference.
            len: String(upload.fileSize),
          },
        },
        'sendFile',
      );

      logger.info({ chatId, size: buf.length, fileName }, 'WeChat file sent');
    } catch (err) {
      logger.error({ err, chatId, fileName }, 'Failed to send WeChat file');
      throw err;
    }
  }

  async function sendTyping(chatId: string, isTyping: boolean): Promise<void> {
    // chatId is the raw WeChat user ID (prefix already stripped by IM manager)
    const userId = chatId;

    const contextToken = contextTokens.get(userId);
    if (!contextToken) return;

    const ticket = await getTypingTicket(userId, contextToken);
    if (!ticket) return;

    await sendTypingApi(userId, ticket, isTyping ? 1 : 2);
  }

  return {
    sendMessageApi,
    sendMessage,
    sendImage,
    sendFile,
    sendTyping,
  };
}
