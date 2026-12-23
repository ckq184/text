import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from './logger.js';

// 飞书 WS 状态探查、健康监控与重连。
// 探查读取的是 lark SDK 未公开的 wsConfig / isConnecting 私有属性，与重连判定
// 强相关，两者须放在一起；探查失败返回 null，健康检查跳过状态判断，不触发
// 误重连。
// 可变状态留在 src/feishu.ts（由 connect()/stop() 复位和清理），本模块经
// 访问器读写。

const FEISHU_WS_READY_STATE_OPEN = 1;
const WS_HEALTH_CHECK_INTERVAL_MS = 15_000;
const WS_RECONNECT_CHECK_THRESHOLD = 4;
const WS_RECONNECT_MIN_INTERVAL_MS = 30_000;

interface WsConnectionState {
  connected: boolean;
  isConnecting: boolean;
  nextConnectTime: number;
}

interface FeishuWsConnectOptions {
  onReady: () => void;
}

// src/feishu.ts 的 FeishuConnectionConfig 的结构子集——仅收重连建链所需
// 的 appId / appSecret；完整配置经结构化类型自然满足。
interface FeishuWsLifecycleConfig {
  appId: string;
  appSecret: string;
}

export interface FeishuWsLifecycleState {
  config: FeishuWsLifecycleConfig;
  getWsClient: () => lark.WSClient | null;
  setWsClient: (ws: lark.WSClient | null) => void;
  getDispatcher: () => lark.EventDispatcher | null;
  getConnectOptions: () => FeishuWsConnectOptions | null;
  getReconnecting: () => boolean;
  setReconnecting: (value: boolean) => void;
  getReconnectRequestedAt: () => number;
  setReconnectRequestedAt: (at: number) => void;
  getDisconnectedChecks: () => number;
  setDisconnectedChecks: (checks: number) => void;
  getLastWsStateConnected: () => boolean;
  setLastWsStateConnected: (connected: boolean) => void;
  getHealthTimer: () => NodeJS.Timeout | null;
  setHealthTimer: (timer: NodeJS.Timeout | null) => void;
  /** 只用来探测 bot open_id。 */
  botInfoRefresher: { getOpenId: () => string };
  ensureBotOpenIdFresh: (reason: string) => Promise<void>;
  recoverQueuedInbox: (reason: string) => Promise<void>;
  runBackfill: (reason: string) => Promise<void>;
}

export function createFeishuWsLifecycle(state: FeishuWsLifecycleState) {
  const {
    config,
    getWsClient,
    setWsClient,
    getDispatcher,
    getConnectOptions,
    getReconnecting,
    setReconnecting,
    getReconnectRequestedAt,
    setReconnectRequestedAt,
    getDisconnectedChecks,
    setDisconnectedChecks,
    getLastWsStateConnected,
    setLastWsStateConnected,
    getHealthTimer,
    setHealthTimer,
    botInfoRefresher,
    ensureBotOpenIdFresh,
    recoverQueuedInbox,
    runBackfill,
  } = state;

  /**
   * 通过访问飞书 SDK 的私有属性（wsConfig、isConnecting）获取 WebSocket 连接状态。
   *
   * 注意事项：
   * 1. 该函数依赖 @larksuiteoapi/node-sdk 内部未公开的属性结构，SDK 版本升级可能导致失效
   * 2. 失效时函数会静默降级（捕获异常后返回 null），健康检查将跳过状态判断，不会触发误重连
   * 3. 后续可考虑使用 SDK 公开 API getReconnectInfo() 替代私有属性访问
   */
  function getWsConnectionState(): WsConnectionState | null {
    const rawClient = getWsClient() as unknown as {
      wsConfig?: {
        getWSInstance?: () => { readyState?: number } | undefined;
      };
      getReconnectInfo?: () => { nextConnectTime?: number };
      isConnecting?: boolean;
    };
    try {
      const wsInstance = rawClient.wsConfig?.getWSInstance?.();
      const reconnectInfo = rawClient.getReconnectInfo?.() || {};
      return {
        connected: wsInstance?.readyState === FEISHU_WS_READY_STATE_OPEN,
        isConnecting: rawClient.isConnecting === true,
        nextConnectTime: Number(reconnectInfo.nextConnectTime || 0),
      };
    } catch (err) {
      logger.debug({ err }, 'Failed to inspect Feishu WebSocket state');
      return null;
    }
  }

  function stopHealthMonitor(): void {
    const healthTimer = getHealthTimer();
    if (healthTimer) {
      clearInterval(healthTimer);
      setHealthTimer(null);
    }
  }

  function startHealthMonitor(): void {
    stopHealthMonitor();
    const healthTimer = setInterval(() => {
      void checkConnectionHealth();
      // 兜底：botOpenId 缺失时让健康检查顺手 lazy refetch；
      // 启动期 retry 失败 / 飞书短暂抖动后能在几分钟内自动恢复 mention 守卫。
      if (!botInfoRefresher.getOpenId()) {
        void ensureBotOpenIdFresh('health-check');
      }
    }, WS_HEALTH_CHECK_INTERVAL_MS);
    setHealthTimer(healthTimer);
    healthTimer.unref?.();
  }

  async function reconnectWebSocket(reason: string): Promise<void> {
    if (getReconnecting() || !getConnectOptions()) return;
    setReconnecting(true);
    setReconnectRequestedAt(Date.now());
    setDisconnectedChecks(0);

    try {
      if (!getDispatcher()) {
        logger.warn(
          { reason },
          'Skip Feishu reconnect: event dispatcher is missing',
        );
        return;
      }
      const wsClient = getWsClient();
      if (wsClient) {
        try {
          await wsClient.close();
        } catch (err) {
          logger.debug(
            { err },
            'Error closing stale Feishu WS client before reconnect',
          );
        }
      }

      setWsClient(
        new lark.WSClient({
          appId: config.appId,
          appSecret: config.appSecret,
          loggerLevel: lark.LoggerLevel.info,
        }),
      );
      await getWsClient()!.start({ eventDispatcher: getDispatcher()! });

      setLastWsStateConnected(true);
      logger.info({ reason }, 'Feishu WebSocket reconnected');
      await recoverQueuedInbox('reconnect');
      await runBackfill('reconnect');
      getConnectOptions()!.onReady();
    } catch (err) {
      logger.error({ err, reason }, 'Feishu WebSocket reconnect failed');
    } finally {
      setReconnecting(false);
    }
  }

  async function checkConnectionHealth(): Promise<void> {
    if (!getWsClient() || getReconnecting()) return;

    // Inbox retry is independent from WS state. A provider connection can be
    // healthy while one local admission/download attempt needs replay.
    await recoverQueuedInbox('health-check');

    const state = getWsConnectionState();
    if (!state) return;

    if (state.connected) {
      setDisconnectedChecks(0);
      if (!getLastWsStateConnected()) {
        logger.info('Feishu WebSocket is back online');
        await recoverQueuedInbox('recovered');
        await runBackfill('recovered');
      }
      setLastWsStateConnected(true);
      return;
    }

    if (getLastWsStateConnected()) {
      logger.warn(
        { isConnecting: state.isConnecting },
        'Feishu WebSocket appears offline',
      );
    }
    setLastWsStateConnected(false);

    const now = Date.now();
    const reconnectWindowReady =
      state.nextConnectTime <= 0 || state.nextConnectTime <= now;
    if (!reconnectWindowReady) return;

    setDisconnectedChecks(getDisconnectedChecks() + 1);
    if (
      getDisconnectedChecks() >= WS_RECONNECT_CHECK_THRESHOLD &&
      now - getReconnectRequestedAt() >= WS_RECONNECT_MIN_INTERVAL_MS
    ) {
      await reconnectWebSocket('health-check');
    }
  }

  return {
    getWsConnectionState,
    startHealthMonitor,
    stopHealthMonitor,
    checkConnectionHealth,
    reconnectWebSocket,
  };
}
