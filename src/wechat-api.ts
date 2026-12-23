/**
 * WeChat iLink HTTP 客户端。
 *
 *   - ensureDispatcher：bypassProxy 派发的 undici Dispatcher 惰性单例；
 *   - publishState：connectionState 的唯一写点 + onConnectionStateChange 透传，
 *     读取用 getConnectionState()；
 *   - buildHeaders / baseInfo：iLink 请求头与渠道标识；
 *   - apiPost：fetch + AbortController 超时 + WECHAT_REQUEST_TIMEOUT 归一
 *     （trackAsPollRequest 为长轮询抢占通道）；
 *   - getUpdates：长轮询请求（longpollTimeoutMs + LONGPOLL_EXTRA_TIMEOUT_MS
 *     客户端超时）。
 *
 * 其余可变状态留在 src/wechat.ts，由 connect() / disconnect() 复位和清理，
 * 本模块经访问器读写当前值。parseWeChatApiResponse 由 src/wechat.ts 导出，
 * 经参数注入，避免反向 import。
 */
import crypto from 'crypto';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { weChatIlinkHeaders } from './wechat-onboarding.js';
import { createWeChatHttpDispatcher } from './wechat-http.js';
import type { WeChatConnectionState, WeixinMessage } from './wechat-types.js';

// ─── Constants ──────────────────────────────────────────────────

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';

const LONGPOLL_EXTRA_TIMEOUT_MS = 5000;

const CHANNEL_VERSION = '1.0.0';

// ─── Types ──────────────────────────────────────────────────────

interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: WeixinMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

// ─── Helpers ────────────────────────────────────────────────────

/**
 * Generate random X-WECHAT-UIN header value.
 * A random uint32 converted to string, then base64-encoded.
 */
function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf-8').toString('base64');
}

// ─── Wiring Types ────────────────────────────────────────────────

// src/wechat.ts 的 WeChatConnectionConfig 的结构子集——仅收 HTTP 层实际
// 消费的 botToken / baseUrl? / bypassProxy?；完整配置经结构化类型自然满足。
interface WeChatApiClientConfig {
  botToken: string;
  baseUrl?: string;
  bypassProxy?: boolean;
}

// src/wechat.ts 的 WeChatConnectionDeps（未导出）的结构子集——仅收 HTTP 层
// 实际消费的 fetch / createDispatcher（random / now 由 wechat.ts 留守的
// W6/W7 解析消费）；createWeChatConnection 收到的完整 deps 原样透传，经
// 结构化类型自然满足。
interface WeChatApiClientDeps {
  fetch?: typeof undiciFetch;
  createDispatcher?: (bypassProxy: boolean) => Dispatcher;
}

// src/wechat.ts 的 WeChatConnectOpts 的结构子集——仅收 publishState 实际
// 消费的 onConnectionStateChange 字段；activeOpts 的完整
// WeChatConnectOpts 运行时值经结构化类型自然满足。
interface WeChatApiConnectOpts {
  onConnectionStateChange?: (state: WeChatConnectionState) => void;
}

/** 留在 src/wechat.ts 的状态与依赖。 */
export interface WeChatApiClientState {
  parseWeChatApiResponse: <T>(
    response: Response,
    endpoint: string,
  ) => Promise<T>;
  getActiveOpts: () => WeChatApiConnectOpts | null;
  getDispatcher: () => Dispatcher | null;
  setDispatcher: (dispatcher: Dispatcher | null) => void;
  getActivePollController: () => AbortController | null;
  setActivePollController: (controller: AbortController | null) => void;
  getLongpollTimeoutMs: () => number;
  getCurrentGetUpdatesBuf: () => string;
}

// ─── Factory ─────────────────────────────────────────────────────

export function createWeChatApiClient(
  config: WeChatApiClientConfig,
  deps: WeChatApiClientDeps,
  state: WeChatApiClientState,
) {
  const {
    parseWeChatApiResponse,
    getActiveOpts,
    getDispatcher,
    setDispatcher,
    getActivePollController,
    setActivePollController,
    getLongpollTimeoutMs,
    getCurrentGetUpdatesBuf,
  } = state;

  const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
  const bypassProxy = config.bypassProxy !== false;
  const fetchImpl = deps.fetch ?? undiciFetch;
  const createDispatcher = deps.createDispatcher ?? createWeChatHttpDispatcher;

  let connectionState: WeChatConnectionState = { status: 'disconnected' };

  // Generate UIN once per connection instance (no need to regenerate per request)
  const wechatUin = randomWechatUin();

  // ─── HTTP Helpers ─────────────────────────────────────────

  function ensureDispatcher(): Dispatcher {
    const dispatcher = getDispatcher() ?? createDispatcher(bypassProxy);
    setDispatcher(dispatcher);
    return dispatcher;
  }

  function publishState(state: WeChatConnectionState): void {
    connectionState = state;
    getActiveOpts()?.onConnectionStateChange?.(state);
  }

  /** wechat.ts 留守读点（connect 状态重放 / pollLoop expired 判定）的活读访问器。 */
  function getConnectionState(): WeChatConnectionState {
    return connectionState;
  }

  function buildHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      Authorization: `Bearer ${config.botToken}`,
      'X-WECHAT-UIN': wechatUin,
      ...weChatIlinkHeaders(),
    };
  }

  function baseInfo(): Record<string, string> {
    return {
      channel_version: CHANNEL_VERSION,
      bot_agent: `CKQClaw/${CHANNEL_VERSION}`,
    };
  }

  /**
   * Make an HTTPS POST request to the iLink API using fetch.
   */
  async function apiPost<T = any>(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
    trackAsPollRequest = false,
  ): Promise<T> {
    const bodyStr = JSON.stringify(body);
    const url = new URL(endpoint, baseUrl);
    const headers = buildHeaders();

    const controller = new AbortController();
    if (trackAsPollRequest) setActivePollController(controller);
    const timer = timeoutMs
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;

    try {
      const res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': String(Buffer.byteLength(bodyStr, 'utf-8')),
        },
        body: bodyStr,
        signal: controller.signal,
        dispatcher: ensureDispatcher(),
      });

      return await parseWeChatApiResponse<T>(res, endpoint);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw Object.assign(
          new Error(`WeChat API ${endpoint} timed out`, { cause: err }),
          { code: 'WECHAT_REQUEST_TIMEOUT' },
        );
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (trackAsPollRequest && getActivePollController() === controller) {
        setActivePollController(null);
      }
    }
  }

  // ─── API Methods ──────────────────────────────────────────

  async function getUpdates(): Promise<GetUpdatesResponse> {
    const httpTimeout = getLongpollTimeoutMs() + LONGPOLL_EXTRA_TIMEOUT_MS;
    return apiPost<GetUpdatesResponse>(
      'ilink/bot/getupdates',
      {
        get_updates_buf: getCurrentGetUpdatesBuf(),
        base_info: baseInfo(),
      },
      httpTimeout,
      true,
    );
  }

  return {
    ensureDispatcher,
    publishState,
    getConnectionState,
    buildHeaders,
    baseInfo,
    apiPost,
    getUpdates,
  };
}
