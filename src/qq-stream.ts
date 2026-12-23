/**
 * QQ 普通消息与流式分片的发送端点，以及被动回复所需的状态。
 * msgSeqCounters 由 src/qq.ts 持有，disconnect 时清理；lastIncomingMsgId 在
 * 本工厂内，disconnect 不清（被动回复引用要跨连接保留）。
 */

// src/qq.ts 的 createQQApi 返回面的结构子集——仅收流式端点实际消费的
// apiRequest；完整 api 对象经结构化类型自然满足。
export interface QQStreamApi {
  apiRequest: <T = any>(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ) => Promise<T>;
}

export interface QQStreamMessageParams {
  input_mode: string;
  input_state: number;
  content_type: string;
  content_raw: string;
  msg_seq: number;
  index: number;
  stream_msg_id?: string;
  msg_id?: string;
  event_id?: string;
}

export function createQQStreamState(
  api: QQStreamApi,
  msgSeqCounters: Map<string, number>,
) {
  const { apiRequest } = api;

  // Latest incoming msg_id per C2C openid, used as passive-reply reference
  // for stream_messages (QQ API rejects the endpoint without msg_id).
  const lastIncomingMsgId = new Map<string, string>();

  function getNextMsgSeq(chatId: string): number {
    const current = msgSeqCounters.get(chatId) ?? 0;
    const next = current + 1;
    msgSeqCounters.set(chatId, next);
    return next;
  }

  /** 发一条普通消息：按会话取下一个 msg_seq，并选好私聊或群的地址。 */
  async function postQQMessage(
    chatType: 'c2c' | 'group',
    openid: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const msgSeq = getNextMsgSeq(`${chatType}:${openid}`);
    const scope = chatType === 'c2c' ? 'users' : 'groups';
    await apiRequest('POST', `/v2/${scope}/${openid}/messages`, {
      ...body,
      msg_seq: msgSeq,
    });
  }

  async function sendStreamMessage(
    openid: string,
    params: QQStreamMessageParams,
  ): Promise<{ id?: string }> {
    const endpoint = `/v2/users/${openid}/stream_messages`;
    const body: Record<string, unknown> = {
      input_mode: params.input_mode,
      input_state: params.input_state,
      content_type: params.content_type,
      content_raw: params.content_raw,
      msg_seq: params.msg_seq,
      index: params.index,
    };
    if (params.stream_msg_id) {
      body.stream_msg_id = params.stream_msg_id;
    }
    if (params.msg_id) {
      body.msg_id = params.msg_id;
    }
    if (params.event_id) {
      body.event_id = params.event_id;
    }
    return apiRequest<{ id?: string }>('POST', endpoint, body);
  }

  return {
    getNextMsgSeq,
    postQQMessage,
    sendStreamMessage,
    lastIncomingMsgId,
  };
}
