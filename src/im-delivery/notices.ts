import crypto from 'crypto';
import { ASSISTANT_NAME } from '../config.js';
import type { ContainerEnvironmentNotice } from '../container-image-failure.js';
import { PROACTIVE_TAIL_INTERRUPTION_NOTICE } from '../workspace-interaction-runtime.js';
import {
  channelConversationJid,
  parseChannelAddress,
} from '../channel-address.js';
import {
  ensureChatExists,
  getRegisteredGroup,
  storeMessageDirect,
} from '../db.js';
import { broadcastNewMessage } from '../web.js';
import { activeChannelOutboxScopes } from '../host-state.js';
import type { ActiveChannelOutboxScope } from '../channel-outbox-runtime-scope.js';
import { getUncertainChannelOutboxForTurn } from '../channel-reliability-store.js';
import { ChannelTurnRuntime } from '../channel-turn-runtime.js';
import type { ProactiveFinalFallbackDelivery } from '../proactive-final-recovery.js';
import type { MessageFinalizationReason, MessageSourceKind } from '../types.js';
import { bindChannelOutboxScope } from './outbox.js';
import { sendImWithRetry } from './send.js';
import { getImDeliveryHost } from './host.js';

const CHANNEL_MANUAL_RECONCILIATION_NOTICE =
  '⚠️ 上一次回复异常中断，内容可能只送达了一部分，也可能完全没有送达。为避免重复发送，系统已停止自动重放；请核对附件与结论是否送达，需要时重新发起请求。';

/**
 * Surface a crash-after-delivery fence to the exact native route. The notice
 * itself uses an independent auxiliary Turn: an uncertain effect on the
 * original Turn must not block the warning that tells the user why automatic
 * replay stopped.
 */
export async function deliverChannelManualReconciliationNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string;
  runtime: ChannelTurnRuntime;
  agentId?: string | null;
  presentation?: 'default' | 'native';
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}): Promise<boolean> {
  const delivered = await deliverIndependentChannelSystemNotice({
    logicalChatJid: input.logicalChatJid,
    scopeKey: input.scopeKey,
    targetJid: input.targetJid,
    route: input.route,
    agentId: input.agentId,
    originalInputTurnId: input.runtime.inputTurnId,
    originalRunId: input.runtime.runId,
    noticeKey: 'manual-reconciliation',
    text: CHANNEL_MANUAL_RECONCILIATION_NOTICE,
    presentation: input.presentation,
  });
  if (delivered) return true;

  // The native warning can itself fail. Preserve an auditable Web-visible
  // terminal error instead of leaving the session looking permanently stuck.
  sendSystemMessage(
    input.logicalChatJid,
    'delivery_uncertain',
    CHANNEL_MANUAL_RECONCILIATION_NOTICE,
  );
  return true;
}

export async function deliverIndependentChannelSystemNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  targetJid: string;
  originalInputTurnId: string;
  originalRunId: string;
  noticeKey: string;
  text: string;
  sender?: string;
  senderName?: string;
  agentId?: string | null;
  presentation?: 'default' | 'native';
  /** Override the dedupe key; defaults to `${originalInputTurnId}:system-notice:${noticeKey}`. */
  externalMessageId?: string;
  /** Outbox operation prefix; defaults to 'system-notice'. */
  operationPrefix?: string;
  /** Store a web-chat copy of the notice; default true. */
  storeMessage?: boolean;
  messageMeta?: {
    turnId?: string;
    sessionId?: string;
    sourceKind?: MessageSourceKind;
    finalizationReason?: MessageFinalizationReason;
  };
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}): Promise<boolean> {
  const operationPrefix = input.operationPrefix ?? 'system-notice';
  const noticeRuntime = ChannelTurnRuntime.start({
    ...input.route,
    externalMessageId:
      input.externalMessageId ??
      `${input.originalInputTurnId}:system-notice:${input.noticeKey}`,
    correlationId: input.originalInputTurnId,
    agentId: input.agentId,
  });
  if (noticeRuntime.executionDisposition === 'defer') {
    noticeRuntime.dispose();
    return false;
  }
  const scope = bindChannelOutboxScope(
    input.scopeKey,
    noticeRuntime,
    input.route,
  );
  try {
    // An uncertain notice might already be visible. Never send a sibling;
    // preserve the Web audit record and let an operator reconcile provider
    // state instead of risking duplicate warnings.
    let acknowledged = Boolean(
      getUncertainChannelOutboxForTurn(noticeRuntime.runId),
    );
    if (!acknowledged) {
      acknowledged = await sendImWithRetry(
        input.targetJid,
        input.text,
        [],
        {
          scopeKey: input.scopeKey,
          scopeToken: scope.token,
          operationKey: `${operationPrefix}:${input.noticeKey}`,
          ordinalSlot: `${operationPrefix}:${input.noticeKey}`,
        },
        input.presentation === 'native'
          ? { presentation: 'native' }
          : undefined,
      );
    }
    const becameUncertain = Boolean(
      getUncertainChannelOutboxForTurn(noticeRuntime.runId),
    );
    if (!acknowledged && !becameUncertain) {
      if (noticeRuntime.executionDisposition === 'execute') {
        noticeRuntime.retry('System notice delivery failed before ACK');
      }
      return false;
    }

    if (noticeRuntime.executionDisposition === 'execute') {
      if (becameUncertain) {
        noticeRuntime.interrupt(
          `System notice ${input.noticeKey} delivery is uncertain; manual reconciliation required`,
        );
      } else {
        noticeRuntime.markFinalizing();
        noticeRuntime.complete({
          originalRunId: input.originalRunId,
          noticeKey: input.noticeKey,
          delivered: true,
        });
      }
    }

    const msgId = `sys_notice_${noticeRuntime.runId}`;
    const timestamp = new Date().toISOString();
    if (input.storeMessage !== false) {
      ensureChatExists(input.logicalChatJid);
      storeMessageDirect(
        msgId,
        input.logicalChatJid,
        input.sender ?? '__reconciliation__',
        input.senderName ?? ASSISTANT_NAME,
        input.text,
        timestamp,
        true,
        {
          sourceJid: input.targetJid,
          meta: {
            turnId: input.messageMeta?.turnId,
            sessionId: input.messageMeta?.sessionId,
            sourceKind: input.messageMeta?.sourceKind,
            finalizationReason: input.messageMeta?.finalizationReason,
          },
        },
      );
      broadcastNewMessage(input.logicalChatJid, {
        id: msgId,
        chat_jid: input.logicalChatJid,
        sender: input.sender ?? '__reconciliation__',
        sender_name: input.senderName ?? ASSISTANT_NAME,
        content: input.text,
        timestamp,
        is_from_me: true,
        source_jid: input.targetJid,
        turn_id: input.messageMeta?.turnId ?? null,
        session_id: input.messageMeta?.sessionId ?? null,
        source_kind: input.messageMeta?.sourceKind ?? null,
        finalization_reason: input.messageMeta?.finalizationReason ?? null,
      });
    }
    return true;
  } finally {
    activeChannelOutboxScopes.unbind(input.scopeKey, scope);
    noticeRuntime.dispose();
  }
}

/** Native route for a turn-scoped system notice: exact turn scope first, then the reply JID. */
export function resolveSystemNoticeRoute(
  scope: ActiveChannelOutboxScope | undefined,
  targetJid: string | null | undefined,
) {
  const scopeRoute = scope?.chatId
    ? {
        provider: scope.provider,
        accountId: scope.accountId,
        sourceJid: scope.sourceJid,
        chatId: scope.chatId,
        rootId: scope.rootId,
        threadId: scope.threadId,
      }
    : null;
  return (
    scopeRoute ?? (targetJid ? resolveDurableChannelRoute(targetJid) : null)
  );
}

export async function deliverProactiveTailInterruptionNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  inputTurnId: string;
  agentId?: string | null;
  targetJid?: string | null;
  scope?: ActiveChannelOutboxScope;
}): Promise<boolean> {
  const route = resolveSystemNoticeRoute(input.scope, input.targetJid);
  if (input.targetJid && route) {
    const delivered = await deliverIndependentChannelSystemNotice({
      logicalChatJid: input.logicalChatJid,
      scopeKey: input.scopeKey,
      targetJid: input.targetJid,
      originalInputTurnId: input.inputTurnId,
      originalRunId: input.scope?.turnRunId ?? `proactive:${input.inputTurnId}`,
      noticeKey: 'proactive-tail-interruption',
      text: PROACTIVE_TAIL_INTERRUPTION_NOTICE,
      sender: '__system__',
      senderName: 'system',
      agentId: input.agentId,
      presentation: 'native',
      route,
    });
    if (delivered) return true;
  }

  // Web-only sessions, and native notices that could not be acknowledged,
  // still receive a durable system record explaining why no replay occurred.
  sendSystemMessage(
    input.logicalChatJid,
    'proactive_interrupted',
    PROACTIVE_TAIL_INTERRUPTION_NOTICE,
  );
  return true;
}

/**
 * ISSUE-20：容器镜像不可用时，把同一份用户文案回复给 IM 发送方（拍板 3b）。
 * NEW-04：Docker 未运行共用本 helper，文案与 noticeKey 由调用方按失败类型传入。
 * Web 工作区已由调用方发 agent_error 系统消息，这里不再存 Web 副本。
 * Web-only 会话（无 IM 路由）直接跳过。
 */
export async function deliverContainerImageUnavailableNotice(input: {
  logicalChatJid: string;
  scopeKey: string;
  inputTurnId: string;
  targetJid?: string | null;
  scope?: ActiveChannelOutboxScope;
  notice: ContainerEnvironmentNotice;
}): Promise<boolean> {
  const route = resolveSystemNoticeRoute(input.scope, input.targetJid);
  if (!input.targetJid || !route) return false;
  return deliverIndependentChannelSystemNotice({
    logicalChatJid: input.logicalChatJid,
    scopeKey: input.scopeKey,
    targetJid: input.targetJid,
    originalInputTurnId: input.inputTurnId,
    originalRunId:
      input.scope?.turnRunId ?? `container-image:${input.inputTurnId}`,
    noticeKey: input.notice.key,
    text: input.notice.text,
    sender: '__system__',
    senderName: 'system',
    presentation: 'native',
    storeMessage: false,
    route,
  });
}

/**
 * Recover non-empty SDK final text that a Proactive model forgot to send.
 *
 * Native delivery gets a fresh, durable Outbox turn because the original turn
 * may already be finalizing. A failed/unavailable native route still projects
 * the exact answer into the canonical Web session so the result is never
 * silently lost; it deliberately does not claim a physical provider ACK.
 */
export async function deliverProactiveFinalFallback(input: {
  logicalChatJid: string;
  scopeKey: string;
  inputTurnId: string;
  text: string;
  sessionId?: string;
  agentId?: string | null;
  targetJid?: string | null;
  scope?: ActiveChannelOutboxScope;
}): Promise<ProactiveFinalFallbackDelivery> {
  const scopeRoute = input.scope?.chatId
    ? {
        provider: input.scope.provider,
        accountId: input.scope.accountId,
        sourceJid: input.scope.sourceJid,
        chatId: input.scope.chatId,
        rootId: input.scope.rootId,
        threadId: input.scope.threadId,
      }
    : null;
  const route =
    scopeRoute ??
    (input.targetJid ? resolveDurableChannelRoute(input.targetJid) : null);
  if (input.targetJid && route) {
    const delivered = await deliverIndependentChannelSystemNotice({
      logicalChatJid: input.logicalChatJid,
      scopeKey: input.scopeKey,
      targetJid: input.targetJid,
      originalInputTurnId: input.inputTurnId,
      originalRunId: input.scope?.turnRunId ?? `proactive:${input.inputTurnId}`,
      noticeKey: 'proactive-final-fallback',
      text: input.text,
      sender: 'ckqclaw-agent',
      senderName: ASSISTANT_NAME,
      agentId: input.agentId,
      presentation: 'native',
      messageMeta: {
        turnId: input.inputTurnId,
        sessionId: input.sessionId,
        sourceKind: 'proactive_sdk_fallback',
        finalizationReason: 'completed',
      },
      route,
    });
    if (delivered) {
      return { projected: true, targetDelivered: true, path: 'native' };
    }
  }

  const messageId = `proactive_final_${crypto
    .createHash('sha256')
    .update(`${input.logicalChatJid}\0${input.inputTurnId}\0${input.text}`)
    .digest('hex')
    .slice(0, 32)}`;
  const webDelivery = await getImDeliveryHost().sendMessageWithOutcome(
    input.logicalChatJid,
    input.text,
    {
      sendToIM: false,
      messageId,
      messageMeta: {
        turnId: input.inputTurnId,
        sessionId: input.sessionId,
        sourceKind: 'proactive_sdk_fallback',
        finalizationReason: 'completed',
      },
    },
  );
  return {
    projected: webDelivery.targetDelivered,
    targetDelivered: !input.targetJid && webDelivery.targetDelivered,
    path: input.targetJid ? 'web_after_native_failure' : 'web',
  };
}

export function resolveDurableChannelRoute(targetJid: string): {
  provider: string;
  accountId: string;
  sourceJid: string;
  chatId: string;
  rootId: string | null;
  threadId: string | null;
} | null {
  const address = parseChannelAddress(targetJid);
  if (!address) return null;
  const group = getRegisteredGroup(channelConversationJid(targetJid));
  const accountId = address.channelAccountId ?? group?.channel_account_id;
  if (!accountId) return null;
  return {
    provider: address.provider,
    accountId,
    sourceJid: targetJid,
    chatId: address.externalChatId,
    rootId: address.rootMessageId ?? null,
    threadId: address.threadId ?? null,
  };
}

export function sendSystemMessage(
  jid: string,
  type: string,
  detail: string,
): void {
  const msgId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  ensureChatExists(jid);
  storeMessageDirect(
    msgId,
    jid,
    '__system__',
    'system',
    `${type}:${detail}`,
    timestamp,
    true,
  );
  broadcastNewMessage(jid, {
    id: msgId,
    chat_jid: jid,
    sender: '__system__',
    sender_name: 'system',
    content: `${type}:${detail}`,
    timestamp,
    is_from_me: true,
  });
}
