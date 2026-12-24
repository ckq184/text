/**
 * QQ 入站消息处理。processQQInboundMessage 同时处理私聊（c2c）和群聊，
 * 差异用 kind 分支表达。dedup / processingLock / rejectTimestamps 由 src/qq.ts
 * 持有并在 disconnect 时清理；lastIncomingMsgId 与 qq-stream 共享同一 Map。
 */
import { getRegisteredGroup, storeChatMetadata, updateChatName } from './db.js';
import {
  parseChannelPairingCode,
  resolveAdmittedChannelRoute,
} from './channel-admission.js';
import { logger } from './logger.js';
import { markdownToPlainText } from './im-utils.js';
import {
  handlePairingAttempt,
  parseSlashCommand,
  sendRejectionOnce,
  stableMessageId,
  storeAndBroadcastInboundMessage,
} from './im-inbound-pipeline.js';
import { isStale } from './im-safety/index.js';

// 入站处理实际用到的连接回调（含透传给 processQQAttachment 的
// resolveGroupFolder）。
interface QQInboundConnectOpts {
  ignoreMessagesBefore?: number;
  normalizeIncomingJid?: (jid: string) => string;
  onPairAttempt?: (
    jid: string,
    chatName: string,
    code: string,
    senderImId?: string,
  ) => Promise<boolean>;
  isChatAuthorized: (jid: string) => boolean;
  resolveEffectiveChatJid?: (
    chatJid: string,
  ) => { effectiveJid: string; agentId: string | null } | null;
  onNewChat: (jid: string, name: string) => void;
  onCommand?: (
    chatJid: string,
    command: string,
    senderImId?: string,
  ) => Promise<string | null>;
  onAgentMessage?: (baseChatJid: string, agentId: string) => void;
  resolveGroupFolder?: (jid: string) => string | undefined;
}

/** 入站处理的外置状态与协作依赖。 */
export interface QQInboundDeps {
  sendQQMessage: (
    chatType: 'c2c' | 'group',
    openid: string,
    content: string,
  ) => Promise<void>;
  /** 附件处理入口。 */
  processQQAttachment: (
    attachment: { url?: string; filename?: string },
    msgId: string,
    jid: string,
    content: string,
    opts: { resolveGroupFolder?: (jid: string) => string | undefined },
    logContext: string,
  ) => Promise<{ content: string; attachmentsJson?: string }>;
  dedup: {
    isDuplicate: (id: string) => boolean;
    markSeen: (id: string) => void;
  };
  processingLock: {
    acquire: (id: string) => boolean;
    release: (id: string) => void;
  };
  rejectTimestamps: Map<string, number>;
  REJECT_COOLDOWN_MS: number;
  lastIncomingMsgId: Map<string, string>;
}

export function createQQInboundProcessor(deps: QQInboundDeps) {
  const {
    sendQQMessage,
    processQQAttachment,
    dedup,
    processingLock,
    rejectTimestamps,
    REJECT_COOLDOWN_MS,
    lastIncomingMsgId,
  } = deps;

  async function processQQInboundMessage(
    kind: 'c2c' | 'group',
    data: any,
    opts: QQInboundConnectOpts,
  ): Promise<void> {
    try {
      const msgId = data.id;
      if (!msgId) return;
      const msgTimeMs = data.timestamp ? new Date(data.timestamp).getTime() : 0;
      if (isStale(msgTimeMs)) {
        logger.debug(
          { msgId, msgTimeMs },
          kind === 'c2c'
            ? 'Stale QQ C2C message (>30min), dropping'
            : 'Stale QQ group message (>30min), dropping',
        );
        return;
      }
      if (dedup.isDuplicate(msgId)) return;
      if (!processingLock.acquire(msgId)) {
        logger.debug(
          { msgId },
          kind === 'c2c'
            ? 'QQ C2C message already in-flight, skipping'
            : 'QQ group message already in-flight, skipping',
        );
        return;
      }
      dedup.markSeen(msgId);
      try {
        // Skip stale messages from before connection (hot-reload scenario)
        if (opts.ignoreMessagesBefore && data.timestamp) {
          const msgTime = new Date(data.timestamp).getTime();
          if (!isNaN(msgTime) && msgTime < opts.ignoreMessagesBefore) return;
        }

        // ── chat id 来源、发送者身份、jid 前缀与 mention 剥离按 kind 区分 ──
        let peerOpenId: string;
        let userOpenId = ''; // c2c 独有下游引用
        let realName = ''; // c2c 独有下游引用
        let memberOpenId: string | undefined = undefined; // group 独有下游引用
        let senderName: string;
        let chatName: string;
        let jid: string;
        let content: string;
        if (kind === 'c2c') {
          userOpenId = data.author?.id || data.author?.user_openid;
          if (!userOpenId) return;
          peerOpenId = userOpenId;
          jid =
            opts.normalizeIncomingJid?.(`qq:c2c:${userOpenId}`) ??
            `qq:c2c:${userOpenId}`;
          realName = (data.author?.username || '').trim();
          senderName = realName || `QQ用户`;
          chatName = senderName;

          // Strip bot mention from content
          content = (data.content || '').trim();
        } else {
          const groupOpenId = data.group_openid;
          if (!groupOpenId) return;
          peerOpenId = groupOpenId;
          jid =
            opts.normalizeIncomingJid?.(`qq:group:${groupOpenId}`) ??
            `qq:group:${groupOpenId}`;
          memberOpenId = data.author?.member_openid;
          senderName = data.author?.username || `QQ群成员`;
          chatName = `QQ群 ${groupOpenId.slice(0, 8)}`;

          // Strip bot mention text (e.g. <@!bot_id>)
          content = (data.content || '').replace(/<@!\w+>/g, '').trim();
        }

        // ── /pair <code> command ──
        // 统一走共享解析（严格语义：拒绝 /pair abc extra 这类多余参数），
        // 与微信及 channel-admission 共享语义保持一致。
        // 同 c2c 分支：共享解析的严格语义（拒绝多余参数）。
        const pairCode = parseChannelPairingCode(content);
        if (pairCode !== null && opts.onPairAttempt) {
          await handlePairingAttempt({
            code: pairCode,
            jid,
            chatName,
            onPairAttempt: (...args) =>
              opts.onPairAttempt!(
                ...args,
                memberOpenId ? `group:${memberOpenId}` : undefined,
              ),
            send: (text) => sendQQMessage(kind, peerOpenId, text),
            texts: {
              success:
                kind === 'c2c'
                  ? '配对成功！此聊天已连接到你的账号。'
                  : '配对成功！此群聊已连接。',
              failure: '配对码无效或已过期，请在 Web 设置页重新生成。',
              error: '配对失败，请稍后重试。',
            },
            errorLogMessage:
              kind === 'c2c'
                ? 'QQ pair attempt error'
                : 'QQ group pair attempt error',
          });
          return;
        }

        // ── Authorization check ──
        if (!opts.isChatAuthorized(jid)) {
          await sendRejectionOnce({
            jid,
            rejectTimestamps,
            cooldownMs: REJECT_COOLDOWN_MS,
            text:
              kind === 'c2c'
                ? '此聊天尚未配对。请发送 /pair <code> 进行配对。\n' +
                  '你可以在 Web 设置页生成配对码。'
                : '此群聊尚未配对。请发送 /pair <code> 进行配对。',
            send: (text) => sendQQMessage(kind, peerOpenId, text),
          });
          return;
        }

        const resolvedRoute = resolveAdmittedChannelRoute(
          jid,
          opts.resolveEffectiveChatJid,
        );
        if (!resolvedRoute) {
          logger.warn(
            { jid },
            kind === 'c2c'
              ? 'QQ message dropped: binding resolver rejected route'
              : 'QQ group message dropped: binding resolver rejected route',
          );
          return;
        }
        const { targetJid, routing: agentRouting } = resolvedRoute;

        // Only a routable message may update reply context caches.
        if (kind === 'c2c') {
          lastIncomingMsgId.set(userOpenId, msgId);
        }

        // ── Authorized: process message ──
        storeChatMetadata(jid, new Date().toISOString());

        // ── 差异点（kind 双态保留）：onNewChat 触发条件 ──
        if (kind === 'c2c') {
          // QQ C2C payloads usually omit author.username, so naively writing
          // chatName here would clobber user-set names (the rename API writes
          // to both chats.name and registered_groups.name).  Only persist when
          // the platform gave us a real username; otherwise pass the existing
          // registered name through so buildOnNewChat's diff guard leaves it
          // untouched, and fall back to the placeholder only for first-time
          // registration.
          if (realName) {
            updateChatName(jid, realName);
            opts.onNewChat(jid, realName);
          } else {
            const existing = getRegisteredGroup(jid);
            opts.onNewChat(jid, existing?.name ?? chatName);
          }
        } else {
          // QQ group payloads don't carry a group name; chatName is always a
          // placeholder derived from groupOpenId.  Only write it on first-time
          // registration — otherwise we'd clobber user-set names (rename API).
          const existing = getRegisteredGroup(jid);
          if (!existing) {
            updateChatName(jid, chatName);
            opts.onNewChat(jid, chatName);
          } else {
            opts.onNewChat(jid, existing.name ?? chatName);
          }
        }

        // Handle slash commands
        const cmdBody = parseSlashCommand(content);
        if (cmdBody !== null && opts.onCommand) {
          try {
            // Namespace senderImId with `c2c:` prefix so owner_im_id 比对在
            // DM 与群聊上下文中独立——QQ Bot API v2 的 author.user_openid (C2C) 与
            // author.member_openid (Group) 是两个不同的 ID namespace，protocol
            // 层面不互通；前缀化让 DM 认领的 owner 与群里认领的 owner 各自落入
            // 独立记录，互不干扰。
            // Namespace senderImId with `group:` prefix——见 C2C 分支的注释。
            // member_openid 仅在群聊上下文有意义，与 C2C 的 user_openid 不互通。
            const reply = await opts.onCommand(
              jid,
              cmdBody,
              kind === 'c2c'
                ? `c2c:${userOpenId}`
                : memberOpenId
                  ? `group:${memberOpenId}`
                  : undefined,
            );
            if (reply) {
              await sendQQMessage(kind, peerOpenId, markdownToPlainText(reply));
              return;
            }
          } catch (err) {
            logger.error(
              { jid, err },
              kind === 'c2c'
                ? 'QQ slash command failed'
                : 'QQ group slash command failed',
            );
            await sendQQMessage(kind, peerOpenId, '命令执行失败，请稍后重试');
            return;
          }
        }

        // Handle attachments (images / files)
        let attachmentsJson: string | undefined;
        const images: unknown[] = [];
        // Each result is prepended to the text, so walk backwards to keep the
        // sender's order.
        for (const attachment of [...(data.attachments ?? [])].reverse()) {
          const result = await processQQAttachment(
            attachment,
            msgId,
            jid,
            content,
            opts,
            kind,
          );
          content = result.content;
          if (result.attachmentsJson) {
            images.unshift(...JSON.parse(result.attachmentsJson));
          }
        }
        if (images.length) attachmentsJson = JSON.stringify(images);

        // Store the already-resolved route. A configured resolver is
        // authoritative and was evaluated before registration/downloads.
        // Store the already-resolved route.
        // Stable across redelivery so it is not answered twice.
        const id = stableMessageId(jid, msgId);
        let timestamp: string;
        try {
          timestamp = data.timestamp
            ? new Date(data.timestamp).toISOString()
            : new Date().toISOString();
        } catch {
          timestamp = new Date().toISOString();
        }
        // ── 差异点（kind 双态保留）：senderId namespace ──
        const senderId =
          kind === 'c2c'
            ? `qq:${userOpenId}`
            : memberOpenId
              ? `qq:${memberOpenId}`
              : 'qq:unknown';
        storeChatMetadata(targetJid, timestamp);
        storeAndBroadcastInboundMessage({
          id,
          targetJid,
          sourceJid: jid,
          senderId,
          senderName,
          content,
          timestamp,
          attachmentsJson,
          agentId: agentRouting?.agentId ?? undefined,
        });

        // ── 差异点（kind 双态保留）：agent 路由日志（c2c 为 if/else 双
        // 日志，群为 if 后无条件 stored 日志——两侧结构逐态保留）──
        if (agentRouting?.agentId) {
          opts.onAgentMessage?.(jid, agentRouting.agentId);
          if (kind === 'c2c') {
            logger.info(
              { jid, effectiveJid: targetJid, agentId: agentRouting.agentId },
              'QQ C2C message routed to agent',
            );
          }
        } else if (kind === 'c2c') {
          logger.info(
            { jid, sender: senderName, msgId },
            'QQ C2C message stored',
          );
        }

        if (kind === 'group') {
          logger.info(
            { jid, sender: senderName, msgId },
            'QQ group message stored',
          );
        }
      } finally {
        processingLock.release(msgId);
      }
    } catch (err) {
      logger.error(
        { err },
        kind === 'c2c'
          ? 'Error handling QQ C2C message'
          : 'Error handling QQ group message',
      );
    }
  }

  async function handleC2CMessage(
    data: any,
    opts: QQInboundConnectOpts,
  ): Promise<void> {
    await processQQInboundMessage('c2c', data, opts);
  }

  async function handleGroupMessage(
    data: any,
    opts: QQInboundConnectOpts,
  ): Promise<void> {
    await processQQInboundMessage('group', data, opts);
  }

  return {
    handleC2CMessage,
    handleGroupMessage,
  };
}
