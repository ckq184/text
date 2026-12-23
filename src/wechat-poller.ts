/**
 * WeChat iLink 长轮询。pollLoop → handlePollFailure → sleep 互相调用，与轮询
 * 超时控制须放在一起。
 *
 * 可变状态留在 src/wechat.ts，由 connect() / disconnect() 复位和清理，本模块经
 * 访问器读写当前值；lastLoggedErrorCode / lastRepeatedErrorLogAt 只在本模块使用。
 * src/wechat.ts 导出的几个函数经参数注入，避免反向 import。
 *
 * processMessage 的 msg / opts 用 any 原样透传（函数逆变，子集类型接不住
 * 完整类型的 handler）。
 */
import { type Dispatcher } from 'undici';
import { logger } from './logger.js';
import type {
  WeChatConnectionErrorCode,
  WeChatConnectionState,
} from './wechat-types.js';

// ─── Constants ──────────────────────────────────────────────────

const RECONNECT_MIN_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 60000;
const REPEATED_ERROR_LOG_INTERVAL_MS = 5 * 60 * 1000;

// errcode for session expired
const ERRCODE_SESSION_EXPIRED = -14;

// ─── Types ──────────────────────────────────────────────────────

// getUpdates 返回值中 pollLoop 用到的字段；msgs 元素原样透传给 processMessage。
interface WeChatPollerUpdates {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: any[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

// src/wechat.ts 的 WeChatConnectOpts（已导出，外层门面约束不动）的结构
// 子集——仅收 pollLoop 实际消费的 onUpdatesBuf 字段；activeOpts 的完整
// WeChatConnectOpts 运行时值经结构化类型自然满足，透传给 processMessage
// 时以 any 形参保持完整类型。
interface WeChatPollerConnectOpts {
  /** Persist a fully processed getUpdates cursor before the next poll. */
  onUpdatesBuf?: (cursor: string) => void | Promise<void>;
}

// src/wechat.ts 的 WeChatConnectionDeps（未导出）的结构子集——仅收轮询簇
// 实际消费的 now / random；createWeChatConnection 收到的完整 deps 原样
// 透传，经结构化类型自然满足（wechat-connection-lifecycle 注入链）。
interface WeChatPollerDeps {
  random?: () => number;
  now?: () => number;
}

/** 留在 src/wechat.ts 的状态与其它模块提供的函数。 */
export interface WeChatPollerInput {
  deps: WeChatPollerDeps;
  logContext: { accountId?: string; userId?: string; botId: string };
  publishState: (state: WeChatConnectionState) => void;
  getUpdates: () => Promise<WeChatPollerUpdates>;
  /** 入站处理入口；msg / opts 原样透传。 */
  processMessage: (msg: any, opts: any) => Promise<void>;
  /** src/wechat.ts 既有导出，同名参数注入。 */
  classifyWeChatConnectionError: (error: unknown) => WeChatConnectionErrorCode;
  /** src/wechat.ts 既有导出，同名参数注入。 */
  jitteredWeChatRetryDelay: (
    baseDelayMs: number,
    random: () => number,
  ) => number;
  /** src/wechat.ts 既有导出（游标最后提交语义的载体），同名参数注入。 */
  processWeChatUpdateBatch: <T>(input: {
    messages?: T[];
    nextCursor?: string;
    currentCursor: string;
    processMessage: (message: T) => Promise<void>;
    persistCursor?: (cursor: string) => void | Promise<void>;
  }) => Promise<string>;
  getStopping: () => boolean;
  getConnected: () => boolean;
  setConnected: (value: boolean) => void;
  getConsecutiveFailures: () => number;
  setConsecutiveFailures: (value: number) => void;
  getConsecutivePollTimeouts: () => number;
  setConsecutivePollTimeouts: (value: number) => void;
  getFailureStartedAt: () => number;
  setFailureStartedAt: (value: number) => void;
  getLastConnectedAt: () => string | undefined;
  setLastConnectedAt: (value: string | undefined) => void;
  getActiveOpts: () => WeChatPollerConnectOpts | null;
  getCurrentGetUpdatesBuf: () => string;
  setCurrentGetUpdatesBuf: (value: string) => void;
  getLongpollTimeoutMs: () => number;
  setLongpollTimeoutMs: (value: number) => void;
  getCancelSleep: () => (() => void) | null;
  setCancelSleep: (value: (() => void) | null) => void;
  getDispatcher: () => Dispatcher | null;
  setDispatcher: (value: Dispatcher | null) => void;
}

// ─── Helpers ────────────────────────────────────────────────────

function weChatConnectionErrorMessage(code: WeChatConnectionErrorCode): string {
  switch (code) {
    case 'connect_timeout':
      return '连接微信服务超时，CKQClaw 正在自动重试';
    case 'request_timeout':
      return '微信长轮询暂时无响应，CKQClaw 正在自动重试';
    case 'connection_reset':
      return '微信连接在 TLS 建立前被中断，CKQClaw 正在自动重试';
    case 'tls_error':
      return '微信服务 TLS 连接失败，CKQClaw 正在自动重试';
    case 'api_error':
      return '微信服务返回异常，CKQClaw 正在自动重试';
    case 'network_error':
      return '暂时无法访问微信服务，CKQClaw 正在自动重试';
    default:
      return '微信连接暂时异常，CKQClaw 正在自动重试';
  }
}

// ─── Factory ─────────────────────────────────────────────────────

export function createWeChatPoller(input: WeChatPollerInput) {
  const {
    deps,
    logContext,
    publishState,
    getUpdates,
    processMessage,
    classifyWeChatConnectionError,
    jitteredWeChatRetryDelay,
    processWeChatUpdateBatch,
    getStopping,
    getConnected,
    setConnected,
    getConsecutiveFailures,
    setConsecutiveFailures,
    getConsecutivePollTimeouts,
    setConsecutivePollTimeouts,
    getFailureStartedAt,
    setFailureStartedAt,
    getLastConnectedAt,
    setLastConnectedAt,
    getActiveOpts,
    getCurrentGetUpdatesBuf,
    setCurrentGetUpdatesBuf,
    setLongpollTimeoutMs,
    getCancelSleep,
    setCancelSleep,
    getDispatcher,
    setDispatcher,
  } = input;

  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  // Repeated-error throttling state.
  let lastLoggedErrorCode: WeChatConnectionErrorCode | null = null;
  let lastRepeatedErrorLogAt = 0;

  // ─── Long-Polling Loop ────────────────────────────────────

  function markConnectionHealthy(): void {
    const recoveredFailures = getConsecutiveFailures();
    const downtimeMs = getFailureStartedAt()
      ? Math.max(0, now() - getFailureStartedAt())
      : 0;
    const wasConnected = getConnected();
    setConnected(true);
    setConsecutiveFailures(0);
    setConsecutivePollTimeouts(0);
    setFailureStartedAt(0);
    lastLoggedErrorCode = null;
    lastRepeatedErrorLogAt = 0;
    if (wasConnected) return;
    const lastConnectedAt = new Date(now()).toISOString();
    setLastConnectedAt(lastConnectedAt);
    publishState({ status: 'connected', lastConnectedAt });
    if (!wasConnected && recoveredFailures === 0) {
      logger.info(logContext, 'WeChat poll connection established');
    } else if (!wasConnected && recoveredFailures > 0) {
      logger.info(
        { ...logContext, recoveredFailures, downtimeMs },
        'WeChat poll connection recovered',
      );
    }
  }

  async function handlePollFailure(
    err: unknown,
    baseDelayMs: number,
  ): Promise<void> {
    setConnected(false);
    const consecutiveFailures = getConsecutiveFailures() + 1;
    setConsecutiveFailures(consecutiveFailures);
    if (!getFailureStartedAt()) setFailureStartedAt(now());
    const errorCode = classifyWeChatConnectionError(err);
    const nextRetryMs = jitteredWeChatRetryDelay(baseDelayMs, random);
    const userMessage = weChatConnectionErrorMessage(errorCode);
    publishState({
      status: 'reconnecting',
      error: userMessage,
      errorCode,
      consecutiveFailures,
      nextRetryMs,
      lastConnectedAt: getLastConnectedAt(),
    });

    const currentTime = now();
    const shouldLogDetails =
      consecutiveFailures === 1 ||
      errorCode !== lastLoggedErrorCode ||
      currentTime - lastRepeatedErrorLogAt >= REPEATED_ERROR_LOG_INTERVAL_MS;
    if (shouldLogDetails) {
      logger.warn(
        {
          ...logContext,
          err,
          errorCode,
          consecutiveFailures,
          nextRetryMs,
        },
        'WeChat poll connection unavailable; retry scheduled',
      );
      lastLoggedErrorCode = errorCode;
      lastRepeatedErrorLogAt = currentTime;
    } else {
      logger.debug(
        { ...logContext, errorCode, consecutiveFailures, nextRetryMs },
        'WeChat poll retry scheduled',
      );
    }
    await sleep(nextRetryMs);
  }

  async function pollLoop(): Promise<void> {
    let reconnectDelay = RECONNECT_MIN_DELAY_MS;

    while (!getStopping()) {
      try {
        const response = await getUpdates();
        if (getStopping()) break;

        // Update longpoll timeout from server
        if (response.longpolling_timeout_ms) {
          setLongpollTimeoutMs(response.longpolling_timeout_ms);
        }

        const responseCode = response.ret ?? response.errcode;

        // Check for session expiry
        if (responseCode === ERRCODE_SESSION_EXPIRED) {
          const error = '微信授权已过期，请重新扫码连接';
          logger.warn(
            { ...logContext, errorCode: 'session_expired' },
            'WeChat session expired; polling stopped',
          );
          setConnected(false);
          publishState({ status: 'expired', error });
          break;
        }

        // ret/errcode are absent when the request succeeds — treat as 0.
        if (responseCode !== undefined && responseCode !== 0) {
          throw Object.assign(
            new Error(
              `WeChat getUpdates error: code=${responseCode}, message=${response.errmsg ?? ''}`,
            ),
            { code: 'WECHAT_API_ERROR' },
          );
        }

        // Reset backoff on success
        markConnectionHealthy();
        reconnectDelay = RECONNECT_MIN_DELAY_MS;

        const opts = getActiveOpts();
        if (!opts || getStopping()) break;

        // Cursor acknowledgement is deliberately last. A crash or processing
        // failure replays the whole batch from the previous durable cursor.
        setCurrentGetUpdatesBuf(
          await processWeChatUpdateBatch({
            messages: response.msgs,
            nextCursor: response.get_updates_buf,
            currentCursor: getCurrentGetUpdatesBuf(),
            processMessage: (msg) => processMessage(msg, opts),
            persistCursor: opts.onUpdatesBuf,
          }),
        );
      } catch (err) {
        if (getStopping()) break;

        // Once healthy, a client-side long-poll timeout only means the server
        // kept the request open longer than advertised. It is not an outage.
        const errorCode = classifyWeChatConnectionError(err);
        if (getConnected() && errorCode === 'request_timeout') {
          setConsecutivePollTimeouts(getConsecutivePollTimeouts() + 1);
        }
        if (
          getConnected() &&
          errorCode === 'request_timeout' &&
          getConsecutivePollTimeouts() === 1
        ) {
          logger.debug(
            { ...logContext, errorCode },
            'WeChat long poll reached client timeout; retrying',
          );
          continue;
        }

        await handlePollFailure(err, reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_DELAY_MS);
      }
    }
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        if (getCancelSleep() === cancel) setCancelSleep(null);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const cancel = () => {
        clearTimeout(timer);
        finish();
      };
      setCancelSleep(cancel);
    });
  }

  async function closeDispatcher(): Promise<void> {
    const activeDispatcher = getDispatcher();
    setDispatcher(null);
    if (!activeDispatcher) return;
    await activeDispatcher.close().catch((err) => {
      logger.debug(
        { ...logContext, err },
        'Failed to close WeChat HTTP dispatcher cleanly',
      );
    });
  }

  return {
    pollLoop,
    closeDispatcher,
  };
}
