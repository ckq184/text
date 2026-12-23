import type { MessageFinalizationReason, MessageSourceKind } from '../types.js';

/** IM 投递模块需要的宿主动作；src/index.ts 在启动前调用 setImDeliveryHost 注入。 */
export interface ImDeliveryHost {
  /** 连续发送失败达阈值后的自动清理（index.ts 导出给 Web/路由依赖）。 */
  removeImGroupRecord(jid: string, reason: string): void;
  /** 主动回退失败后把正文投影到 Web 会话（回复主路径，仍在 index.ts）。 */
  sendMessageWithOutcome(
    jid: string,
    text: string,
    options: {
      sendToIM?: boolean;
      messageId?: string;
      messageMeta?: {
        turnId?: string;
        sessionId?: string;
        sourceKind?: MessageSourceKind;
        finalizationReason?: MessageFinalizationReason;
      };
    },
  ): Promise<{ targetDelivered: boolean }>;
}

let host: ImDeliveryHost | null = null;

export function setImDeliveryHost(next: ImDeliveryHost): void {
  host = next;
}

export function getImDeliveryHost(): ImDeliveryHost {
  if (!host) {
    throw new Error('ImDeliveryHost 未配置：请在 src/index.ts 启动前注入');
  }
  return host;
}
