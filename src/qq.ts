/**
 * QQ Bot API v2 Connection Factory
 *
 * Implements QQ Bot connection using official API v2 protocol:
 * - OAuth Token management with auto-refresh
 * - WebSocket connection for receiving events
 * - REST API for sending messages
 * - Message deduplication (LRU 1000 / 30min TTL)
 *
 * Reference: https://github.com/sliverp/qqbot (QQ Bot API v2)
 */
import fs from 'node:fs';
import WebSocket from 'ws';
import { logger } from './logger.js';
import { splitTextChunks, createDedupCache } from './im-utils.js';
import { REJECT_COOLDOWN_MS } from './im-inbound-pipeline.js';
import { ProcessingLock } from './im-safety/index.js';
import { isTransientError } from './qq-reconnect.js';
import { createQQTokenManager } from './qq-token.js';
import { createQQApi } from './qq-api.js';
import { createQQMediaSender } from './qq-media.js';
import { createQQWsSession } from './qq-ws.js';
import { createQQInboundProcessor } from './qq-inbound.js';
import {
  createQQStreamState,
  type QQStreamMessageParams,
} from './qq-stream.js';
import type { IMChannel, IMChannelConnectOpts } from './im-channel.js';
// ─── Constants ──────────────────────────────────────────────────

const MSG_SPLIT_LIMIT = 5000;

// ─── Types ──────────────────────────────────────────────────────

export interface QQConnectionConfig {
  appId: string;
  appSecret: string;
}

/** onCommand 的 senderImId 是发送者的裸 QQ open_id（不含 `qq:` 前缀），
 *  与飞书一致，用于主进程 owner-only 检查。 */
interface QQConnectOpts extends Pick<
  IMChannelConnectOpts,
  | 'onNewChat'
  | 'ignoreMessagesBefore'
  | 'onPairAttempt'
  | 'onCommand'
  | 'resolveGroupFolder'
  | 'resolveEffectiveChatJid'
  | 'onAgentMessage'
  | 'normalizeIncomingJid'
> {
  onReady?: () => void;
  isChatAuthorized: (jid: string) => boolean;
}

export interface QQConnection extends Pick<
  Required<IMChannel>,
  'disconnect' | 'sendImage' | 'sendFile' | 'isConnected'
> {
  connect(opts: QQConnectOpts): Promise<void>;
  sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
  ): Promise<void>;
  /** Send a C2C stream message chunk. Returns { id } on first chunk. */
  sendStreamMessage(
    openid: string,
    params: QQStreamMessageParams,
  ): Promise<{ id?: string }>;
  /** Get next msg_seq for a chat (for stream session). */
  getNextMsgSeq(chatId: string): number;
  /** Latest msg_id received from a C2C openid, for passive reply. */
  getLastIncomingMsgId(openid: string): string | undefined;
}

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Parse JID to determine chat type and extract openid.
 * qq:c2c:{user_openid} → { type: 'c2c', openid }
 * qq:group:{group_openid} → { type: 'group', openid }
 */
function parseQQChatId(
  chatId: string,
  purpose = '',
): { type: 'c2c' | 'group'; openid: string } {
  if (chatId.startsWith('c2c:')) {
    return { type: 'c2c', openid: chatId.slice(4) };
  }
  if (chatId.startsWith('group:')) {
    return { type: 'group', openid: chatId.slice(6) };
  }
  logger.error({ chatId }, `Invalid QQ chat ID format${purpose}`);
  throw new Error(`Invalid QQ chat ID format${purpose}: ${chatId}`);
}

export function validateQQGatewayUrl(value: string): string {
  const url = new URL(value);
  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== 'wss:' ||
    url.username ||
    url.password ||
    (hostname !== 'qq.com' && !hostname.endsWith('.qq.com'))
  ) {
    throw new Error('QQ gateway returned an untrusted WebSocket URL');
  }
  return url.toString();
}

// ─── Factory Function ───────────────────────────────────────────

export function createQQConnection(config: QQConnectionConfig): QQConnection {
  // WebSocket state
  let ws: WebSocket | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let watchdogTimer: NodeJS.Timeout | null = null;
  let reconnectAttempts = 0;
  let lastSequence: number | null = null;
  let sessionId: string | null = null;
  let resumeGatewayUrl: string | null = null;
  let stopping = false;
  let readyFired = false;

  // Reconnect control state. Mutated by ws lifecycle handlers and the
  // reconnect timer; read by scheduleReconnect to pick the next strategy.
  let quickDisconnectCount = 0;
  let lastConnectTime = 0;
  let keepaliveMode = false;
  let lastErrorIsTransient = false;

  // Message deduplication
  // LRU deduplication cache（共享 helper）
  const dedup = createDedupCache({ ttlMs: 30 * 60 * 1000, max: 1000 });
  const processingLock = new ProcessingLock();

  // Per-chat msg_seq counter for active messages
  const msgSeqCounters = new Map<string, number>();

  // Rate-limit rejection messages
  const rejectTimestamps = new Map<string, number>();

  const { getAccessToken, resetToken } = createQQTokenManager(config);

  const { apiRequest, getGatewayUrl } = createQQApi(
    { getAccessToken },
    validateQQGatewayUrl,
  );

  // ─── Message Sending ──────────────────────────────────────

  async function sendQQMessage(
    chatType: 'c2c' | 'group',
    openid: string,
    content: string,
  ): Promise<void> {
    await postQQMessage(chatType, openid, {
      markdown: { content },
      msg_type: 2, // markdown
    });
  }

  const { getNextMsgSeq, postQQMessage, sendStreamMessage, lastIncomingMsgId } =
    createQQStreamState({ apiRequest }, msgSeqCounters);

  const { sendQQImageMessage, sendQQFileMessage, processQQAttachment } =
    createQQMediaSender({ apiRequest }, postQQMessage);

  // 须在 WS 接线之前：入口是 const 解构，下方会直接取它的值。
  const { handleC2CMessage, handleGroupMessage } = createQQInboundProcessor({
    sendQQMessage,
    processQQAttachment,
    dedup,
    processingLock,
    rejectTimestamps,
    REJECT_COOLDOWN_MS,
    lastIncomingMsgId,
  });

  const { startWatchdog, stopWatchdog, clearTimers, connectWs } =
    createQQWsSession({
      getWs: () => ws,
      setWs: (value) => {
        ws = value;
      },
      getHeartbeatTimer: () => heartbeatTimer,
      setHeartbeatTimer: (value) => {
        heartbeatTimer = value;
      },
      getReconnectTimer: () => reconnectTimer,
      setReconnectTimer: (value) => {
        reconnectTimer = value;
      },
      getWatchdogTimer: () => watchdogTimer,
      setWatchdogTimer: (value) => {
        watchdogTimer = value;
      },
      getReconnectAttempts: () => reconnectAttempts,
      setReconnectAttempts: (value) => {
        reconnectAttempts = value;
      },
      getLastSequence: () => lastSequence,
      setLastSequence: (value) => {
        lastSequence = value;
      },
      getSessionId: () => sessionId,
      setSessionId: (value) => {
        sessionId = value;
      },
      getResumeGatewayUrl: () => resumeGatewayUrl,
      setResumeGatewayUrl: (value) => {
        resumeGatewayUrl = value;
      },
      getStopping: () => stopping,
      getReadyFired: () => readyFired,
      setReadyFired: (value) => {
        readyFired = value;
      },
      getQuickDisconnectCount: () => quickDisconnectCount,
      setQuickDisconnectCount: (value) => {
        quickDisconnectCount = value;
      },
      getLastConnectTime: () => lastConnectTime,
      setLastConnectTime: (value) => {
        lastConnectTime = value;
      },
      getKeepaliveMode: () => keepaliveMode,
      setKeepaliveMode: (value) => {
        keepaliveMode = value;
      },
      getLastErrorIsTransient: () => lastErrorIsTransient,
      setLastErrorIsTransient: (value) => {
        lastErrorIsTransient = value;
      },
      getAccessToken,
      resetToken,
      getGatewayUrl,
      isConnected: () => connection.isConnected(),
      onC2CMessage: handleC2CMessage,
      onGroupMessage: handleGroupMessage,
    });

  const connection: QQConnection = {
    async connect(opts: QQConnectOpts): Promise<void> {
      if (!config.appId || !config.appSecret) {
        logger.info('QQ appId/appSecret not configured, skipping');
        return;
      }

      stopping = false;
      readyFired = false;
      reconnectAttempts = 0;
      sessionId = null;
      lastSequence = null;
      quickDisconnectCount = 0;
      lastConnectTime = 0;
      keepaliveMode = false;
      lastErrorIsTransient = false;

      startWatchdog(opts);

      try {
        // Validate token first
        await getAccessToken();

        // Get gateway and connect WebSocket
        const gatewayUrl = await getGatewayUrl();
        await connectWs(opts, gatewayUrl);
      } catch (err) {
        logger.error({ err }, 'QQ initial connection failed');
        lastErrorIsTransient = isTransientError(err);
        // The manager has not accepted/tracked this connector yet. Starting a
        // watchdog reconnect here would create a background "ghost" Bot after
        // the adapter returns false and its credential claim is released.
        // The outer adapter immediately calls disconnect() for deterministic
        // timer/socket cleanup; a later explicit reload performs the retry.
      }
    },

    async disconnect(): Promise<void> {
      stopping = true;
      stopWatchdog();
      clearTimers();

      if (ws) {
        try {
          ws.close(1000, 'Disconnecting');
        } catch (err) {
          logger.debug({ err }, 'Error closing QQ WebSocket');
        }
        ws = null;
      }

      resetToken();
      sessionId = null;
      lastSequence = null;
      resumeGatewayUrl = null;
      reconnectAttempts = 0;
      quickDisconnectCount = 0;
      lastConnectTime = 0;
      keepaliveMode = false;
      lastErrorIsTransient = false;
      dedup.clear();
      msgSeqCounters.clear();
      rejectTimestamps.clear();
      processingLock.dispose();
      logger.info('QQ bot disconnected');
    },

    async sendMessage(
      chatId: string,
      text: string,
      localImagePaths?: string[],
    ): Promise<void> {
      const parsed = parseQQChatId(chatId);

      try {
        const chunks = splitTextChunks(text, MSG_SPLIT_LIMIT);

        for (const chunk of chunks) {
          await sendQQMessage(parsed.type, parsed.openid, chunk);
        }

        // Send local images after text (same pattern as Feishu)
        for (const imgPath of localImagePaths || []) {
          try {
            const buf = fs.readFileSync(imgPath);
            await sendQQImageMessage(parsed.type, parsed.openid, buf);
            logger.info({ chatId, imgPath }, 'QQ local image sent');
          } catch (imgErr) {
            logger.error(
              { err: imgErr, chatId, imgPath },
              'Failed to send local image via QQ',
            );
            throw imgErr;
          }
        }

        logger.info({ chatId }, 'QQ message sent');
      } catch (err) {
        logger.error({ err, chatId }, 'Failed to send QQ message');
        throw err;
      }
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      _mimeType: string,
      caption?: string,
      _fileName?: string,
    ): Promise<void> {
      const parsed = parseQQChatId(chatId, ' for image');

      try {
        await sendQQImageMessage(
          parsed.type,
          parsed.openid,
          imageBuffer,
          caption,
        );
        logger.info({ chatId }, 'QQ image sent');
      } catch (err) {
        logger.error({ err, chatId }, 'Failed to send QQ image');
        throw err;
      }
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      const parsed = parseQQChatId(chatId, ' for file');

      try {
        await sendQQFileMessage(parsed.type, parsed.openid, filePath, fileName);
        logger.info({ chatId, fileName }, 'QQ file sent');
      } catch (err) {
        logger.error({ err, chatId, fileName }, 'Failed to send QQ file');
        throw err;
      }
    },

    isConnected(): boolean {
      return ws !== null && ws.readyState === WebSocket.OPEN;
    },

    sendStreamMessage,
    getNextMsgSeq,

    getLastIncomingMsgId(openid: string): string | undefined {
      return lastIncomingMsgId.get(openid);
    },
  };

  return connection;
}
