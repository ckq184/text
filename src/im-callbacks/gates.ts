import {
  channelConversationJid,
  parseChannelAddress,
} from '../channel-address.js';
import {
  getQueuedFollowUp,
  getRegisteredGroup,
  listQueuedFollowUps,
  setMessageFollowUp,
} from '../db.js';
import { getStreamingSession } from '../feishu-streaming-card.js';
import { resolveFeishuFollowUpMode } from '../follow-up-policy.js';
import { getRegisteredGroups } from '../host-state.js';
import {
  effectiveAudienceMode,
  isSenderAllowedByAudience,
  isUnknownFeishuSenderAllowed,
} from '../im-audience-policy.js';
import { getChannelType } from '../im-channel.js';
import { readChannelAccountOwnerOpenId } from '../im-commands/owner.js';
import { logger } from '../logger.js';
import type { FollowUpActionResult, FollowUpMode } from '../types.js';
import { stripVirtualJidSuffix } from '../utils.js';
import { getImCallbacksHost } from './host.js';

/**
 * Mention gating callback: when bot is NOT @mentioned in a group chat,
 * return true to process the message anyway, false to drop it.
 *
 * @param senderImId - 发送者的 IM 标识符（如飞书 open_id），用于 owner_mentioned 模式
 */
export function shouldProcessGroupMessage(
  chatJid: string,
  senderImId?: string,
): boolean {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return false;

  // activation_mode 直接存在 IM 群组自身的 registered_groups 记录上（绑定时设置），
  // 无需追溯 target_main_jid
  const mode = group.activation_mode ?? 'auto';

  switch (mode) {
    case 'always':
      return true; // 群聊不需要 @bot
    case 'when_mentioned':
      return false; // 必须 @bot
    case 'owner_mentioned':
      return false; // 需要 @bot，且后续还需检查 sender 是否为 owner
    case 'disabled':
      return false; // 忽略所有消息（在调用方处理 disabled 的 DM 忽略）
    case 'auto':
    default:
      // 兼容旧行为：require_mention defaults to false; if true → only process @mentions
      return group.require_mention !== true;
  }
}

/**
 * 检查发送者是否为群组 owner（用于 owner_mentioned 模式）。
 * 当 activation_mode 为 'owner_mentioned' 且 bot 被 @mention 时调用。
 * owner_im_id 通过 /owner_mention 命令设置，确保身份准确。
 */
export function isGroupOwnerMessage(
  chatJid: string,
  senderImId?: string,
): boolean {
  if (!senderImId) return false;
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return false;
  if (group.activation_mode !== 'owner_mentioned') return true; // 非 owner_mentioned 模式不检查
  if (!group.owner_im_id) return false; // 未设置 owner，拒绝所有（需要先执行 /owner_mention）
  return group.owner_im_id === senderImId;
}

/**
 * 群聊发言者白名单检查。
 * sender_allowlist 为 null/undefined 时不限制（默认），为空数组时无人可触发，
 * 为字符串数组时仅列表中的 open_id 可触发。
 */
export function isSenderAllowedInGroup(
  chatJid: string,
  senderImId?: string,
): boolean {
  const conversationJid = channelConversationJid(
    stripVirtualJidSuffix(chatJid),
  );
  const group =
    getRegisteredGroups()[conversationJid] ??
    getRegisteredGroup(conversationJid);
  // The first Feishu DM is also the trusted owner-discovery event. Let an
  // unknown chat reach admission only if there is no known account owner yet,
  // or this sender already matches that owner.
  if (!group) {
    if (getChannelType(conversationJid) !== 'feishu') return false;
    const accountId = parseChannelAddress(conversationJid)?.channelAccountId;
    const knownOwner = readChannelAccountOwnerOpenId(accountId);
    return isUnknownFeishuSenderAllowed(knownOwner, senderImId);
  }

  // The explicit response audience is evaluated for p2p, ordinary groups and
  // every topic message. It is deliberately independent from mention policy.
  if (effectiveAudienceMode(group) === 'owner_only') {
    return isSenderAllowedByAudience(group, senderImId);
  }

  // v58 Feishu uses the explicit two-state audience policy as the source of
  // truth. Legacy allowlists are retained only for migration/audit and for
  // other connectors that still expose multi-member allowlists.
  if (getChannelType(conversationJid) === 'feishu') return true;

  // Keep the legacy multi-member allowlist as an additional restriction for
  // existing installations. New UI only exposes everyone/owner-only.
  const allowlist = group.sender_allowlist;
  if (allowlist === undefined || allowlist === null) return true;
  if (!senderImId) return false;
  return allowlist.includes(senderImId);
}

export function handleIncomingFollowUp(input: {
  targetJid: string;
  sourceJid: string;
  messageId: string;
  senderImId: string;
  requestedMode?: FollowUpMode;
  repliedToActiveCard: boolean;
}): import('../types.js').FollowUpDisposition {
  const { queue, promoteFollowUp } = getImCallbacksHost();
  const activeRunId = queue.getActiveQueryId(input.targetJid);
  if (!activeRunId) return { disposition: 'started' };
  const mode = resolveFeishuFollowUpMode(
    input.requestedMode,
    input.repliedToActiveCard,
  );
  setMessageFollowUp(input.targetJid, input.messageId, {
    mode,
    status: 'queued',
    runId: activeRunId,
  });
  if (mode === 'steer') {
    const result = promoteFollowUp(
      input.targetJid,
      input.messageId,
      activeRunId,
    );
    if (result.ok) {
      return { disposition: 'steered', runId: activeRunId };
    }
  }
  const position =
    listQueuedFollowUps(input.targetJid).findIndex(
      (item) => item.id === input.messageId,
    ) + 1;
  return {
    disposition: 'queued',
    runId: activeRunId,
    position: Math.max(position, 1),
  };
}

export async function handleFollowUpCardAction(input: {
  sourceJid: string;
  targetJid: string;
  messageId: string;
  action: import('../types.js').FollowUpAction;
  expectedRunId: string;
  operatorImId: string;
}): Promise<FollowUpActionResult> {
  const { promoteFollowUp, cancelFollowUp, interruptAndRunFollowUp } =
    getImCallbacksHost();
  const item = getQueuedFollowUp(input.targetJid, input.messageId);
  if (!item) return { ok: false, message: '这条排队消息已被处理或取消。' };
  if (
    !input.operatorImId ||
    item.sender !== input.operatorImId ||
    !isSenderAllowedInGroup(input.sourceJid, input.operatorImId)
  ) {
    return { ok: false, message: '只有这条消息的发送者可以操作它。' };
  }
  if (input.action === 'cancel') {
    return cancelFollowUp(input.targetJid, input.messageId);
  }
  if (input.action === 'steer') {
    return promoteFollowUp(
      input.targetJid,
      input.messageId,
      input.expectedRunId,
    );
  }
  return interruptAndRunFollowUp(
    input.targetJid,
    input.messageId,
    input.expectedRunId,
  );
}

/**
 * 飞书流式卡片按钮中断回调。
 * 仅由飞书卡片按钮触发，不涉及自动关键词检测。
 */
export function handleCardInterrupt(
  chatJid: string,
  operatorImId: string,
): FollowUpActionResult {
  const { queue } = getImCallbacksHost();
  if (!operatorImId) {
    return { ok: false, message: '无法验证操作者身份，未执行中断。' };
  }
  const sourceChatJid = channelConversationJid(stripVirtualJidSuffix(chatJid));
  if (
    getChannelType(sourceChatJid) === 'feishu' &&
    !isSenderAllowedInGroup(sourceChatJid, operatorImId)
  ) {
    return { ok: false, message: '你没有中断这个会话的权限。' };
  }
  const interrupted = queue.interruptQuery(chatJid);
  if (!interrupted) {
    return { ok: false, message: '当前回复已经结束，无需中断。' };
  }
  logger.info({ chatJid, operatorImId }, 'Card interrupt: query interrupted');

  const session = getStreamingSession(chatJid);
  if (session?.isActive()) {
    session.abort('已停止').catch((err) => {
      logger.debug({ err, chatJid }, 'Failed to abort streaming card');
    });
  }
  return { ok: true, state: 'interrupting', message: '已停止当前回复。' };
}
