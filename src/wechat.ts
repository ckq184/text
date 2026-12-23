/**
 * WeChat iLink Bot API Connection Factory
 *
 * Implements WeChat Bot connection using iLink Bot API protocol:
 * - Long-polling message reception (getupdates)
 * - Message sending with context_token (sendmessage)
 * - Typing indicator (getconfig + sendtyping)
 * - CDN image download + AES decryption
 * - Message deduplication (LRU 1000 / 30min TTL)
 *
 * Base URL: https://ilinkai.weixin.qq.com
 * CDN URL:  https://novac2c.cdn.weixin.qq.com/c2c
 */
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { logger } from './logger.js';
import { createDedupCache } from './im-utils.js';
import { REJECT_COOLDOWN_MS } from './im-inbound-pipeline.js';
import { createWeChatApiClient, DEFAULT_BASE_URL } from './wechat-api.js';
import { createWeChatSender } from './wechat-outbound.js';
import { createWeChatMedia } from './wechat-media.js';
import { createWeChatInboundProcessor } from './wechat-inbound.js';
import { createWeChatPoller } from './wechat-poller.js';
import { ChannelProviderRejection } from './channel-errors.js';
import type { IMChannel, IMChannelConnectOpts } from './im-channel.js';
import type {
  WeChatConnectionErrorCode,
  WeChatConnectionState,
} from './wechat-types.js';

export type { WeChatConnectionState };

// ─── Constants ──────────────────────────────────────────────────

const DEFAULT_LONGPOLL_TIMEOUT_MS = 35000;

// ─── Types ──────────────────────────────────────────────────────

export interface WeChatConnectionConfig {
  botToken: string;
  ilinkBotId: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
  getUpdatesBuf?: string;
  /**
   * Reply tokens restored from the account secret (ISSUE-19), seeded into the
   * cache on every connect so proactive sends work before the next inbound.
   */
  contextTokens?: Record<string, string>;
  /** Bypass CKQClaw's HTTP(S) proxy. System TUN/VPN routing still applies. */
  bypassProxy?: boolean;
  logContext?: {
    accountId?: string;
    userId?: string;
  };
}

export interface WeChatConnectOpts extends Pick<
  IMChannelConnectOpts,
  | 'onNewChat'
  | 'ignoreMessagesBefore'
  | 'onCommand'
  | 'resolveGroupFolder'
  | 'resolveEffectiveChatJid'
  | 'onAgentMessage'
  | 'normalizeIncomingJid'
  | 'isChatAuthorized'
  | 'onPairAttempt'
> {
  onReady?: () => void;
  /** Publish authorization/transport loss (notably iLink errcode -14). */
  onConnectionStateChange?: (state: WeChatConnectionState) => void;
  /** Persist a fully processed getUpdates cursor before the next poll. */
  onUpdatesBuf?: (cursor: string) => void | Promise<void>;
  /** Persist a changed per-user reply token (ISSUE-19). */
  onContextToken?: (userId: string, token: string) => void;
}

export interface WeChatConnection extends Pick<
  Required<IMChannel>,
  'disconnect' | 'sendImage' | 'sendFile'
> {
  connect(opts: WeChatConnectOpts): Promise<void>;
  sendMessage(
    chatId: string,
    text: string,
    localImagePaths?: string[],
  ): Promise<void>;
  sendTyping(chatId: string, isTyping: boolean): Promise<void>;
  /** The polling worker exists, even if the upstream transport is reconnecting. */
  isRunning(): boolean;
  /** The last getUpdates call completed successfully. */
  isConnected(): boolean;
  getUpdatesBuf(): string;
}

interface WeChatConnectionDeps {
  fetch?: typeof undiciFetch;
  createDispatcher?: (bypassProxy: boolean) => Dispatcher;
  random?: () => number;
  now?: () => number;
}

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

/** iLink errcode for an expired bot session (also handled by the poller). */
const ILINK_SESSION_EXPIRED = -14;

function nonZeroApiCode(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric !== 0 : true;
}

/** Reject transport-success responses that encode a WeChat API failure. */
export function assertWeChatApiSuccess(
  response: WeChatApiEnvelope,
  operation: string,
): void {
  const codes: Array<[string, unknown]> = [
    ['ret', response.ret],
    ['errcode', response.errcode],
    ['error_code', response.error_code],
    ['errno', response.errno],
    ['code', response.code],
    ['base_resp.ret', response.base_resp?.ret],
    ['base_resp.errcode', response.base_resp?.errcode],
  ];
  const failures = codes.filter(([, value]) => nonZeroApiCode(value));
  const failure = failures[0];
  if (!failure) return;
  const message =
    response.errmsg ??
    response.error_msg ??
    response.message ??
    response.base_resp?.errmsg ??
    '';
  const text = `${operation} failed: ${failure[0]}=${String(failure[1])}${message ? ` message=${String(message)}` : ''}`;
  // ISSUE-23: -14 (bot session expired) proves iLink refused the request.
  // Mixed codes are ambiguous and stay ordinary errors.
  if (failures.every(([, value]) => Number(value) === ILINK_SESSION_EXPIRED)) {
    throw new ChannelProviderRejection(text);
  }
  throw new Error(text);
}

export async function parseWeChatApiResponse<T>(
  response: Response,
  endpoint: string,
): Promise<T> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `WeChat API ${endpoint} HTTP ${response.status}: ${text.slice(0, 200)}`,
    );
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(
      `WeChat API ${endpoint} invalid JSON: ${text.slice(0, 200)}`,
    );
  }
}

/**
 * Process one long-poll batch before acknowledging its cursor. If processing
 * or persistence fails, the caller keeps the previous cursor so the batch is
 * replayed after retry/restart instead of being acknowledged early.
 */
export async function processWeChatUpdateBatch<T>(input: {
  messages?: T[];
  nextCursor?: string;
  currentCursor: string;
  processMessage: (message: T) => Promise<void>;
  persistCursor?: (cursor: string) => void | Promise<void>;
}): Promise<string> {
  for (const message of input.messages ?? []) {
    await input.processMessage(message);
  }
  if (!input.nextCursor || input.nextCursor === input.currentCursor) {
    return input.currentCursor;
  }
  await input.persistCursor?.(input.nextCursor);
  return input.nextCursor;
}

// ─── Helpers ────────────────────────────────────────────────────

function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    chain.push(current as Record<string, unknown>);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export function classifyWeChatConnectionError(
  error: unknown,
): WeChatConnectionErrorCode {
  const chain = errorChain(error);
  const codes = chain.map((item) => String(item.code ?? '')).filter(Boolean);
  const message = chain
    .map((item) => String(item.message ?? ''))
    .join(' ')
    .toLowerCase();

  if (
    codes.includes('UND_ERR_CONNECT_TIMEOUT') ||
    codes.includes('ETIMEDOUT') ||
    message.includes('connect timeout')
  ) {
    return 'connect_timeout';
  }
  if (
    codes.includes('WECHAT_REQUEST_TIMEOUT') ||
    (message.includes('wechat api') && message.includes('timed out'))
  ) {
    return 'request_timeout';
  }
  if (
    codes.some((code) =>
      ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code),
    ) ||
    message.includes('socket disconnected') ||
    message.includes('connection reset')
  ) {
    return 'connection_reset';
  }
  if (
    codes.some((code) => code.startsWith('ERR_TLS')) ||
    message.includes('tls') ||
    message.includes('certificate')
  ) {
    return 'tls_error';
  }
  if (
    codes.includes('WECHAT_API_ERROR') ||
    message.includes('wechat getupdates error')
  ) {
    return 'api_error';
  }
  if (error instanceof TypeError && message.includes('fetch failed')) {
    return 'network_error';
  }
  return 'unknown';
}

export function jitteredWeChatRetryDelay(
  baseDelayMs: number,
  random: () => number = Math.random,
): number {
  // Full synchronization between multiple accounts makes outages noisier.
  // Keep the configured exponential curve while spreading retries by ±20%.
  const factor = 0.8 + Math.max(0, Math.min(1, random())) * 0.4;
  return Math.max(1, Math.round(baseDelayMs * factor));
}

function maskedBotId(ilinkBotId: string): string {
  if (ilinkBotId.length <= 8) return '***';
  return `${ilinkBotId.slice(0, 4)}…${ilinkBotId.slice(-7)}`;
}

// ─── Factory Function ───────────────────────────────────────────

export function createWeChatConnection(
  config: WeChatConnectionConfig,
  deps: WeChatConnectionDeps = {},
): WeChatConnection {
  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  const bypassProxy = config.bypassProxy !== false;
  const logContext = {
    accountId: config.logContext?.accountId,
    userId: config.logContext?.userId,
    botId: maskedBotId(config.ilinkBotId),
  };

  // Polling state
  let currentGetUpdatesBuf = config.getUpdatesBuf || '';
  let longpollTimeoutMs = DEFAULT_LONGPOLL_TIMEOUT_MS;
  let stopping = false;
  let running = false;
  let connected = false;
  let dispatcher: Dispatcher | null = null;
  let pollPromise: Promise<void> | null = null;
  let activePollController: AbortController | null = null;
  let cancelSleep: (() => void) | null = null;
  let activeOpts: WeChatConnectOpts | null = null;
  let consecutiveFailures = 0;
  let consecutivePollTimeouts = 0;
  let failureStartedAt = 0;
  let lastConnectedAt: string | undefined;

  // context_token cache: from_user_id -> latest context_token
  const contextTokenCache = new Map<string, string>();

  // Known JIDs — skip redundant storeChatMetadata/onNewChat for repeat messages
  const knownJids = new Set<string>();

  // Avoid turning an unauthorized sender into a reply-amplification source.
  const rejectTimestamps = new Map<string, number>();

  // Message deduplication: key -> timestamp
  // LRU deduplication cache（共享 helper）
  const dedup = createDedupCache({ ttlMs: 30 * 60 * 1000, max: 1000 });

  // ─── Deduplication ────────────────────────────────────────

  const {
    ensureDispatcher,
    publishState,
    baseInfo,
    apiPost,
    getUpdates,
    getConnectionState,
  } = createWeChatApiClient(config, deps, {
    parseWeChatApiResponse,
    getActiveOpts: () => activeOpts,
    getDispatcher: () => dispatcher,
    setDispatcher: (value) => {
      dispatcher = value;
    },
    getActivePollController: () => activePollController,
    setActivePollController: (value) => {
      activePollController = value;
    },
    getLongpollTimeoutMs: () => longpollTimeoutMs,
    getCurrentGetUpdatesBuf: () => currentGetUpdatesBuf,
  });

  const { sendMessageApi, sendMessage, sendImage, sendFile, sendTyping } =
    createWeChatSender(
      { apiPost, baseInfo, ensureDispatcher },
      contextTokenCache,
      config,
      assertWeChatApiSuccess,
    );

  const { processImageItem, processFileItem } = createWeChatMedia(
    { ensureDispatcher },
    config,
  );

  const { processMessage } = createWeChatInboundProcessor({
    sendMessageApi,
    processImageItem,
    processFileItem,
    dedup,
    knownJids,
    contextTokenCache,
    rejectTimestamps,
    REJECT_COOLDOWN_MS,
  });

  const { pollLoop, closeDispatcher } = createWeChatPoller({
    deps,
    logContext,
    publishState,
    getUpdates,
    processMessage,
    classifyWeChatConnectionError,
    jitteredWeChatRetryDelay,
    processWeChatUpdateBatch,
    getStopping: () => stopping,
    getConnected: () => connected,
    setConnected: (value) => {
      connected = value;
    },
    getConsecutiveFailures: () => consecutiveFailures,
    setConsecutiveFailures: (value) => {
      consecutiveFailures = value;
    },
    getConsecutivePollTimeouts: () => consecutivePollTimeouts,
    setConsecutivePollTimeouts: (value) => {
      consecutivePollTimeouts = value;
    },
    getFailureStartedAt: () => failureStartedAt,
    setFailureStartedAt: (value) => {
      failureStartedAt = value;
    },
    getLastConnectedAt: () => lastConnectedAt,
    setLastConnectedAt: (value) => {
      lastConnectedAt = value;
    },
    getActiveOpts: () => activeOpts,
    getCurrentGetUpdatesBuf: () => currentGetUpdatesBuf,
    setCurrentGetUpdatesBuf: (value) => {
      currentGetUpdatesBuf = value;
    },
    getLongpollTimeoutMs: () => longpollTimeoutMs,
    setLongpollTimeoutMs: (value) => {
      longpollTimeoutMs = value;
    },
    getCancelSleep: () => cancelSleep,
    setCancelSleep: (value) => {
      cancelSleep = value;
    },
    getDispatcher: () => dispatcher,
    setDispatcher: (value) => {
      dispatcher = value;
    },
  });

  // ─── Connection Interface ─────────────────────────────────

  const connection: WeChatConnection = {
    async connect(opts: WeChatConnectOpts): Promise<void> {
      if (!config.botToken || !config.ilinkBotId) {
        logger.info(
          logContext,
          'WeChat botToken/ilinkBotId not configured, skipping',
        );
        return;
      }

      if (running && pollPromise) {
        logger.debug(
          logContext,
          'WeChat connect ignored: poller already running',
        );
        opts.onReady?.();
        opts.onConnectionStateChange?.(getConnectionState());
        return;
      }

      activeOpts = opts;

      try {
        ensureDispatcher();
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        publishState({ status: 'disconnected', error });
        activeOpts = null;
        throw err;
      }

      stopping = false;
      running = true;
      connected = false;
      consecutiveFailures = 0;
      consecutivePollTimeouts = 0;
      failureStartedAt = 0;
      dedup.clear();
      contextTokenCache.clear();
      for (const [userId, token] of Object.entries(
        config.contextTokens ?? {},
      )) {
        contextTokenCache.set(userId, token);
      }
      knownJids.clear();

      logger.info(
        { ...logContext, baseUrl, bypassProxy },
        'WeChat iLink poller starting',
      );

      publishState({ status: 'connecting' });
      // onReady means the local poller is running. Upstream health is
      // published separately after the first successful getUpdates response.
      opts.onReady?.();

      // Start poll loop in background (non-blocking)
      pollPromise = pollLoop()
        .catch((err) => {
          connected = false;
          if (!stopping && getConnectionState().status !== 'expired') {
            const error = '微信轮询意外退出，请重新连接';
            publishState({ status: 'disconnected', error, lastConnectedAt });
            logger.error(
              { ...logContext, err },
              'WeChat poll loop exited unexpectedly',
            );
          }
        })
        .finally(async () => {
          running = false;
          if (!stopping) await closeDispatcher();
          pollPromise = null;
        });
    },

    async disconnect(): Promise<void> {
      stopping = true;
      connected = false;
      activePollController?.abort();
      activePollController = null;

      // Abort any pending sleep
      cancelSleep?.();
      cancelSleep = null;

      const pendingPoll = pollPromise;
      if (pendingPoll) await pendingPoll;
      running = false;
      publishState({ status: 'disconnected', lastConnectedAt });
      activeOpts = null;

      await closeDispatcher();

      dedup.clear();
      contextTokenCache.clear();
      knownJids.clear();
      rejectTimestamps.clear();
      logger.info(logContext, 'WeChat iLink poller disconnected');
    },

    async sendMessage(
      chatId: string,
      text: string,
      _localImagePaths?: string[],
    ): Promise<void> {
      return sendMessage(chatId, text);
    },

    async sendImage(
      chatId: string,
      imageBuffer: Buffer,
      mimeType: string,
      caption?: string,
      fileName?: string,
    ): Promise<void> {
      return sendImage(chatId, imageBuffer, mimeType, caption, fileName);
    },

    async sendFile(
      chatId: string,
      filePath: string,
      fileName: string,
    ): Promise<void> {
      return sendFile(chatId, filePath, fileName);
    },

    async sendTyping(chatId: string, isTyping: boolean): Promise<void> {
      return sendTyping(chatId, isTyping);
    },

    isRunning(): boolean {
      return running && !stopping;
    },

    isConnected(): boolean {
      return running && connected && !stopping;
    },

    getUpdatesBuf(): string {
      return currentGetUpdatesBuf;
    },
  };

  return connection;
}
