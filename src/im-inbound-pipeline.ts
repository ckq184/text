/**
 * QQ / 微信入站管线共享段（SLIM-04，审计 #6）。
 *
 * 只收敛两处逐字平行的四段：配对回复、未授权冷却拒绝、斜杠命令解析、
 * 落库 + 广播。差异全部经参数/回调传入；两侧 process 函数、锁、路由、
 * 注册、附件与日志保持原样（见 docs/SLIM-04-plan.md 非目标）。
 */
import { createHash } from 'node:crypto';

import { inboundMessageTimestamp, storeMessageDirect } from './db.js';
import { notifyNewImMessage } from './message-notifier.js';
import { broadcastNewMessage } from './web.js';
import { logger } from './logger.js';

/** 未授权拒绝回复的最小间隔（原 qq.ts / wechat.ts 各声明一份）。 */
export const REJECT_COOLDOWN_MS = 5 * 60 * 1000;

/** A. 配对尝试：成功 / 失败 / 异常三条回复路径与错误日志。 */
export async function handlePairingAttempt(input: {
  code: string;
  jid: string;
  chatName: string;
  onPairAttempt: (
    jid: string,
    chatName: string,
    code: string,
  ) => Promise<boolean>;
  send: (text: string) => Promise<void>;
  texts: { success: string; failure: string; error: string };
  errorLogMessage: string;
}): Promise<void> {
  try {
    const success = await input.onPairAttempt(
      input.jid,
      input.chatName,
      input.code,
    );
    await input.send(success ? input.texts.success : input.texts.failure);
  } catch (err) {
    logger.error({ err, jid: input.jid }, input.errorLogMessage);
    await input.send(input.texts.error);
  }
}

/** B. 未授权拒绝：冷却到达且允许发送时更新一次时间戳并回复。 */
export async function sendRejectionOnce(input: {
  jid: string;
  rejectTimestamps: Map<string, number>;
  cooldownMs: number;
  text: string;
  send: (text: string) => Promise<void>;
  /** 缺省 true；微信传 Boolean(msg.context_token)。 */
  canSend?: boolean;
}): Promise<void> {
  const { jid, rejectTimestamps, cooldownMs, text, send } = input;
  const now = Date.now();
  const lastReject = rejectTimestamps.get(jid) ?? 0;
  if ((input.canSend ?? true) && now - lastReject >= cooldownMs) {
    rejectTimestamps.set(jid, now);
    await send(text);
  }
}

/** C. 斜杠命令纯解析：返回 cmdBody，非命令返回 null。 */
export function parseSlashCommand(content: string): string | null {
  const match = content.match(/^\/(\S+)(?:\s+(.*))?$/i);
  if (!match) return null;
  return (match[1] + (match[2] ? ' ' + match[2] : '')).trim();
}

/** Message id derived from the platform's, for channels without their own. */
export function stableMessageId(sourceJid: string, platformId: string): string {
  return createHash('sha256')
    .update(`${sourceJid}\n${platformId}`)
    .digest('hex')
    .slice(0, 32);
}

/** D. 入站消息落库 + Web 广播 + 通知；字段与顺序沿用两侧原文。 */
export function storeAndBroadcastInboundMessage(input: {
  id: string;
  targetJid: string;
  sourceJid: string;
  senderId: string;
  senderName: string;
  content: string;
  timestamp: string;
  attachmentsJson?: string;
  agentId?: string;
}): void {
  const { id, targetJid, sourceJid, senderId, senderName, content } = input;
  const timestamp = inboundMessageTimestamp(targetJid, id, input.timestamp);
  storeMessageDirect(
    id,
    targetJid,
    senderId,
    senderName,
    content,
    timestamp,
    false,
    { attachments: input.attachmentsJson, sourceJid },
  );
  broadcastNewMessage(
    targetJid,
    {
      id,
      chat_jid: targetJid,
      source_jid: sourceJid,
      sender: senderId,
      sender_name: senderName,
      content,
      timestamp,
      attachments: input.attachmentsJson,
      is_from_me: false,
    },
    input.agentId,
  );
  notifyNewImMessage(targetJid, id);
}
