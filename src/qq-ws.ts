/**
 * QQ Bot WebSocket 会话与重连调度。
 *
 * 各函数互递归成环（reconnectTimer 回调引用 connectWs，connectWs 的 close
 * handler 引用 scheduleReconnect），须放在一起。可变状态留在 src/qq.ts，由
 * connect() / disconnect() 复位和清理，本模块经访问器读写；await 之后要用
 * getX() 取当前值，不要缓存。
 *
 * clearTimers 只清心跳与重连定时器，不影响 qq-media 的 persistent retry。
 */
import WebSocket from 'ws';
import { logger } from './logger.js';
import {
  isTransientError,
  getReconnectDelay,
  classifyCloseCode,
} from './qq-reconnect.js';

const MAX_RECONNECT_ATTEMPTS = 100;
const RATE_LIMIT_DELAY_MS = 60_000;
const QUICK_DISCONNECT_THRESHOLD_MS = 5_000;
const MAX_QUICK_DISCONNECT_COUNT = 3;
// After exhausting MAX_RECONNECT_ATTEMPTS we don't give up; we fall back to a
// long-tail keepalive so a multi-hour outage eventually self-recovers.
const KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
// Safety net: if we ever end up disconnected with no reconnect pending,
// the watchdog kicks a fresh attempt instead of leaving the bot dead.
const WATCHDOG_INTERVAL_MS = 60_000;
const READY_TIMEOUT_MS = 30_000;

// Intents: PUBLIC_MESSAGES (C2C + group @bot)
const INTENTS = 1 << 25;

// WebSocket opcodes
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_RESUME = 6;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
const OP_HELLO = 10;
const OP_HEARTBEAT_ACK = 11;

interface QQWsPayload {
  op: number;
  d?: any;
  s?: number;
  t?: string;
}

// src/qq.ts 的 QQConnectOpts（未导出）的结构子集——仅收 WS 簇直接消费的
// 可选 onReady 字段；完整 QQConnectOpts 经结构化类型自然满足（connect()
// 实参原样透传）。OP_DISPATCH 分发的 opts 传给注入的 onC2CMessage /
// onGroupMessage 时以 any 形参透传（见 QQWsSessionState 注释）。
interface QQWsConnectOpts {
  onReady?: () => void;
}

/**
 * WS 簇的外置状态与依赖。opts 用 any：本模块只直接使用 onReady，其余字段
 * 原样传给 qq.ts 的 handler，子集类型接不住完整类型的 handler（函数逆变）。
 */
export interface QQWsSessionState {
  getWs: () => WebSocket | null;
  setWs: (ws: WebSocket | null) => void;
  getHeartbeatTimer: () => NodeJS.Timeout | null;
  setHeartbeatTimer: (timer: NodeJS.Timeout | null) => void;
  getReconnectTimer: () => NodeJS.Timeout | null;
  setReconnectTimer: (timer: NodeJS.Timeout | null) => void;
  getWatchdogTimer: () => NodeJS.Timeout | null;
  setWatchdogTimer: (timer: NodeJS.Timeout | null) => void;
  getReconnectAttempts: () => number;
  setReconnectAttempts: (attempts: number) => void;
  getLastSequence: () => number | null;
  setLastSequence: (seq: number | null) => void;
  getSessionId: () => string | null;
  setSessionId: (id: string | null) => void;
  getResumeGatewayUrl: () => string | null;
  setResumeGatewayUrl: (url: string | null) => void;
  /** 门面独写（connect()/disconnect() 置 stopping），本簇只读。 */
  getStopping: () => boolean;
  getReadyFired: () => boolean;
  setReadyFired: (fired: boolean) => void;
  getQuickDisconnectCount: () => number;
  setQuickDisconnectCount: (count: number) => void;
  getLastConnectTime: () => number;
  setLastConnectTime: (at: number) => void;
  getKeepaliveMode: () => boolean;
  setKeepaliveMode: (mode: boolean) => void;
  getLastErrorIsTransient: () => boolean;
  setLastErrorIsTransient: (transient: boolean) => void;
  getAccessToken: () => Promise<string>;
  resetToken: () => void;
  getGatewayUrl: () => Promise<string>;
  /** 门面 isConnected 前向引用（闭包延迟求值，运行时序不变）。 */
  isConnected: () => boolean;
  onC2CMessage: (data: any, opts: any) => Promise<void>;
  onGroupMessage: (data: any, opts: any) => Promise<void>;
}

export function createQQWsSession(state: QQWsSessionState) {
  const {
    getWs,
    setWs,
    getHeartbeatTimer,
    setHeartbeatTimer,
    getReconnectTimer,
    setReconnectTimer,
    getWatchdogTimer,
    setWatchdogTimer,
    getReconnectAttempts,
    setReconnectAttempts,
    getLastSequence,
    setLastSequence,
    getSessionId,
    setSessionId,
    getResumeGatewayUrl,
    setResumeGatewayUrl,
    getStopping,
    getReadyFired,
    setReadyFired,
    getQuickDisconnectCount,
    setQuickDisconnectCount,
    getLastConnectTime,
    setLastConnectTime,
    getKeepaliveMode,
    setKeepaliveMode,
    getLastErrorIsTransient,
    setLastErrorIsTransient,
    getAccessToken,
    resetToken,
    getGatewayUrl,
    isConnected,
    onC2CMessage,
    onGroupMessage,
  } = state;

  function clearTimers(): void {
    const heartbeatTimer = getHeartbeatTimer();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      setHeartbeatTimer(null);
    }
    const reconnectTimer = getReconnectTimer();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      setReconnectTimer(null);
    }
  }

  function stopWatchdog(): void {
    const watchdogTimer = getWatchdogTimer();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      setWatchdogTimer(null);
    }
  }

  function startWatchdog(opts: QQWsConnectOpts): void {
    stopWatchdog();
    const timer = setInterval(() => {
      if (getStopping()) return;
      if (isConnected()) return;
      // A reconnect is already in flight (including keepalive ticks).
      if (getReconnectTimer()) return;
      // Invariant violation: disconnected, not stopping, no retry pending.
      // Reset the budget and kick a fresh attempt — this is the safety net
      // that prevents the bot from staying permanently dead.
      logger.warn(
        {
          reconnectAttempts: getReconnectAttempts(),
          keepaliveMode: getKeepaliveMode(),
        },
        'QQ watchdog detected stale disconnected state, kicking fresh reconnect',
      );
      setReconnectAttempts(0);
      setKeepaliveMode(false);
      setLastErrorIsTransient(false);
      scheduleReconnect(opts);
    }, WATCHDOG_INTERVAL_MS);
    setWatchdogTimer(timer);
  }

  function sendWs(payload: QQWsPayload): void {
    const ws = getWs();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function startHeartbeat(intervalMs: number): void {
    const heartbeatTimer = getHeartbeatTimer();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    const timer = setInterval(() => {
      sendWs({ op: OP_HEARTBEAT, d: getLastSequence() });
    }, intervalMs);
    setHeartbeatTimer(timer);
  }

  async function connectWs(
    opts: QQWsConnectOpts,
    gatewayUrl: string,
  ): Promise<void> {
    if (getStopping()) return;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      // True only once READY/RESUMED dispatched. Distinguishes a real
      // mid-session disconnect from a connect-time error so the close handler
      // doesn't double-schedule a reconnect that the rejection's catch path
      // is already handling.
      let connectionEstablished = false;

      const ws = new WebSocket(gatewayUrl);
      setWs(ws);
      // A gateway that accepts the socket and then stays silent would leave this
      // pending for ever; the close handler below rejects it.
      const readyTimer = setTimeout(() => ws.terminate(), READY_TIMEOUT_MS);

      const onSessionReady = (): void => {
        connectionEstablished = true;
        clearTimeout(readyTimer);
        setLastConnectTime(Date.now());
        setReconnectAttempts(0);
        setKeepaliveMode(false);
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      ws.on('open', () => {
        logger.info(
          { gatewayUrl: gatewayUrl.slice(0, 50) },
          'QQ WebSocket connected',
        );
        // Don't reset reconnectAttempts here — wait until READY/RESUMED
      });

      ws.on('message', async (data) => {
        try {
          const payload: QQWsPayload = JSON.parse(data.toString());
          await handleWsMessage(payload, opts, gatewayUrl, onSessionReady);
        } catch (err) {
          logger.error({ err }, 'Error parsing QQ WebSocket message');
        }
      });

      ws.on('close', (code, reason) => {
        logger.info({ code, reason: reason.toString() }, 'QQ WebSocket closed');
        clearTimeout(readyTimer);
        clearTimers();

        if (!settled) {
          settled = true;
          reject(new Error(`QQ WebSocket closed before ready: ${code}`));
          return;
        }
        // settled but not established → ws.on('error') already rejected;
        // let the rejection's catch path handle the reconnect (avoids the
        // double-increment that drained the old budget in ~3 minutes).
        if (!connectionEstablished) return;
        if (getStopping()) return;

        // Quick-disconnect detection: server flapping us right after READY
        // usually signals a permission / auth issue. Back off harder.
        if (
          getLastConnectTime() > 0 &&
          Date.now() - getLastConnectTime() < QUICK_DISCONNECT_THRESHOLD_MS
        ) {
          setQuickDisconnectCount(getQuickDisconnectCount() + 1);
          if (getQuickDisconnectCount() >= MAX_QUICK_DISCONNECT_COUNT) {
            logger.error(
              { quickDisconnectCount: getQuickDisconnectCount(), code },
              'QQ too many quick disconnects, backing off (check appId/secret/permissions)',
            );
            setQuickDisconnectCount(0);
            scheduleReconnect(opts, RATE_LIMIT_DELAY_MS);
            return;
          }
        } else {
          setQuickDisconnectCount(0);
        }

        const action = classifyCloseCode(code);
        switch (action.kind) {
          case 'refresh-token':
            logger.info(
              { code },
              'QQ invalid token close, forcing token refresh',
            );
            resetToken();
            setSessionId(null);
            setLastSequence(null);
            scheduleReconnect(opts);
            break;
          case 'rate-limit':
            logger.warn({ code }, 'QQ rate limited, applying long delay');
            scheduleReconnect(opts, RATE_LIMIT_DELAY_MS);
            break;
          case 'reset-session':
            logger.info({ code }, 'QQ server internal error, dropping session');
            setSessionId(null);
            setLastSequence(null);
            scheduleReconnect(opts);
            break;
          default:
            scheduleReconnect(opts);
        }
      });

      ws.on('error', (err) => {
        logger.error({ err }, 'QQ WebSocket error');
        setLastErrorIsTransient(isTransientError(err));
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
    });
  }

  async function handleWsMessage(
    payload: QQWsPayload,
    opts: QQWsConnectOpts,
    gatewayUrl: string,
    onSessionReady?: () => void,
  ): Promise<void> {
    switch (payload.op) {
      case OP_HELLO: {
        const heartbeatInterval = payload.d?.heartbeat_interval || 41250;
        startHeartbeat(heartbeatInterval);

        const token = await getAccessToken();
        if (getSessionId()) {
          // Resume existing session (after reconnect)
          sendWs({
            op: OP_RESUME,
            d: {
              token: `QQBot ${token}`,
              session_id: getSessionId(),
              seq: getLastSequence(),
            },
          });
        } else {
          // Fresh identify
          sendWs({
            op: OP_IDENTIFY,
            d: {
              token: `QQBot ${token}`,
              intents: INTENTS,
              shard: [0, 1],
            },
          });
        }
        break;
      }

      case OP_DISPATCH: {
        if (payload.s !== undefined) {
          setLastSequence(payload.s);
        }

        const eventType = payload.t;
        const eventData = payload.d;

        if (eventType === 'READY') {
          setSessionId(eventData.session_id);
          setResumeGatewayUrl(gatewayUrl);
          logger.info({ sessionId: getSessionId() }, 'QQ bot session ready');
          onSessionReady?.();
          if (!getReadyFired()) {
            setReadyFired(true);
            opts.onReady?.();
          }
        } else if (eventType === 'RESUMED') {
          logger.info('QQ bot session resumed');
          onSessionReady?.();
        } else if (eventType === 'C2C_MESSAGE_CREATE') {
          await onC2CMessage(eventData, opts);
        } else if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
          await onGroupMessage(eventData, opts);
        }
        break;
      }

      case OP_HEARTBEAT_ACK:
        // Heartbeat acknowledged, all good
        break;

      case OP_RECONNECT:
        logger.info('QQ server requested reconnect');
        getWs()?.close();
        break;

      case OP_INVALID_SESSION: {
        const canResume = payload.d === true;
        logger.warn({ canResume }, 'QQ invalid session');
        if (!canResume) {
          setSessionId(null);
          setLastSequence(null);
        }
        getWs()?.close();
        break;
      }

      default:
        logger.debug({ op: payload.op }, 'QQ unknown WebSocket opcode');
    }
  }

  function scheduleReconnect(
    opts: QQWsConnectOpts,
    customDelay?: number,
  ): void {
    if (getStopping()) return;
    // Idempotent: if a reconnect is already pending, don't double-schedule
    // (the close handler and the connect-failure catch can both fire for the
    // same disconnect event).
    if (getReconnectTimer()) return;

    // Transition to keepalive mode once we exhaust the regular budget.
    // We never hard-stop trying — a long network outage should self-recover.
    if (
      !getKeepaliveMode() &&
      !getLastErrorIsTransient() &&
      getReconnectAttempts() >= MAX_RECONNECT_ATTEMPTS
    ) {
      setKeepaliveMode(true);
      logger.error(
        { attempts: getReconnectAttempts() },
        'QQ max reconnect attempts reached, falling back to keepalive mode',
      );
    }

    let delay: number;
    if (customDelay !== undefined) {
      delay = customDelay;
    } else if (getKeepaliveMode()) {
      delay = KEEPALIVE_INTERVAL_MS;
    } else {
      delay = getReconnectDelay(getReconnectAttempts());
      // Transient errors (DNS hiccups, brief TCP resets) shouldn't burn our
      // attempt budget — otherwise a 3-minute network blip kills the bot.
      if (!getLastErrorIsTransient()) {
        setReconnectAttempts(getReconnectAttempts() + 1);
      }
    }
    const wasTransient = getLastErrorIsTransient();
    setLastErrorIsTransient(false);

    logger.info(
      {
        delay,
        attempt: getReconnectAttempts(),
        keepaliveMode: getKeepaliveMode(),
        wasTransient,
      },
      'QQ scheduling reconnect',
    );
    const timer = setTimeout(async () => {
      setReconnectTimer(null);
      if (getStopping()) return;

      try {
        if (getSessionId() && getResumeGatewayUrl()) {
          // Try to resume
          await connectWs(opts, getResumeGatewayUrl()!);
        } else {
          // Fresh connection
          const url = await getGatewayUrl();
          await connectWs(opts, url);
        }
      } catch (err) {
        logger.error({ err }, 'QQ reconnect failed');
        setLastErrorIsTransient(isTransientError(err));
        scheduleReconnect(opts);
      }
    }, delay);
    setReconnectTimer(timer);
  }

  return {
    startWatchdog,
    stopWatchdog,
    clearTimers,
    connectWs,
  };
}
