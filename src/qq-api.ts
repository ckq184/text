/**
 * QQ Bot REST API 层。
 *
 *   - apiRequest：QQBot token 注入 + JSON 收发 + 响应体 2MB 上限 + 30s 超时
 *     + 错误归一（QQApiError，bizCode 提取）；
 *   - getGatewayUrl：/gateway/bot 拉取 + validateQQGatewayUrl 门校验
 *     （该函数由 src/qq.ts 导出，经参数注入，避免反向 import）。
 */
import https from 'node:https';
import { QQ_MAX_JSON_RESPONSE_BYTES } from './qq-token.js';

const QQ_API_BASE = 'https://api.sgroup.qq.com';
const QQ_API_REQUEST_TIMEOUT_MS = 30_000;

export class QQApiError extends Error {
  constructor(
    message: string,
    public readonly bizCode?: number,
  ) {
    super(message);
    this.name = 'QQApiError';
  }
}

// src/qq.ts 的 createQQTokenManager 返回面的结构子集——仅收 apiRequest
// 实际消费的 getAccessToken；完整 tokenManager 经结构化类型自然满足。
export interface QQApiTokens {
  getAccessToken: () => Promise<string>;
}

export function createQQApi(
  tokens: QQApiTokens,
  validateQQGatewayUrl: (value: string) => string,
) {
  const { getAccessToken } = tokens;

  async function apiRequest<T = any>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const token = await getAccessToken();
    const url = new URL(path, QQ_API_BASE);
    const bodyStr = body ? JSON.stringify(body) : undefined;

    return new Promise<T>((resolve, reject) => {
      const req = https.request(
        {
          hostname: url.hostname,
          path: url.pathname + url.search,
          method,
          headers: {
            Authorization: `QQBot ${token}`,
            'Content-Type': 'application/json',
            ...(bodyStr
              ? { 'Content-Length': String(Buffer.byteLength(bodyStr)) }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let responseBytes = 0;
          res.on('data', (chunk: Buffer) => {
            responseBytes += chunk.length;
            if (responseBytes > QQ_MAX_JSON_RESPONSE_BYTES) {
              res.destroy(new Error('QQ API response is too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            try {
              const data = JSON.parse(text);
              if (res.statusCode && res.statusCode >= 400) {
                const errMsg = data.message || data.msg || text;
                const bizCode =
                  typeof data.code === 'number' ? data.code : undefined;
                reject(
                  new QQApiError(
                    `QQ API ${method} ${path} failed (${res.statusCode}): ${errMsg}`,
                    bizCode,
                  ),
                );
                return;
              }
              resolve(data as T);
            } catch {
              if (res.statusCode && res.statusCode >= 400) {
                reject(
                  new QQApiError(
                    `QQ API ${method} ${path} failed (${res.statusCode}): ${text}`,
                  ),
                );
              } else {
                // Some endpoints return empty body on success
                resolve({} as T);
              }
            }
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.setTimeout(QQ_API_REQUEST_TIMEOUT_MS, () => {
        req.destroy(new Error(`QQ API ${method} ${path} timed out`));
      });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  }

  async function getGatewayUrl(): Promise<string> {
    const data = await apiRequest<{ url: string }>('GET', '/gateway/bot');
    if (!data.url) throw new Error('QQ gateway response did not include url');
    return validateQQGatewayUrl(data.url);
  }

  return {
    apiRequest,
    getGatewayUrl,
  };
}
