/**
 * IM Connection Pool Manager
 *
 * Manages channel-account-scoped IM connections using the unified IMChannel
 * interface. Multiple accounts of the same provider are independent: the
 * connection key is the channel type plus the account id.
 */
import {
  type IMChannel,
  type IMChannelConnectOpts,
  type ChannelMessageDeliveryOptions,
  getChannelType,
  createFeishuChannel,
  createQQChannel,
  createWeChatChannel,
} from './im-channel.js';
import type { FeishuConversationPlan } from './feishu-conversation-policy.js';
import type { WeChatConnectionState } from './wechat.js';
import crypto from 'node:crypto';
import type { StreamingSession } from './im-channel.js';
import type { StreamingCardLifecycle } from './feishu-streaming-card.js';
import type { StreamingCardRecord } from './channel-reliability-store.js';
import {
  getRegisteredGroup,
  getLegacyChannelAccount,
  getChannelAccount,
  isDatabaseInitialized,
} from './db.js';
import { logger } from './logger.js';
import type {
  ChannelMessageMeta,
  ChannelTurnContext,
  FollowUpAction,
  FollowUpActionResult,
  FollowUpDisposition,
  FollowUpMode,
} from './types.js';
import type {
  FeishuCapabilityRequest,
  FeishuCapabilityResult,
} from './feishu-capability.js';
import {
  channelConversationJid,
  extractProviderTarget,
  parseChannelAddress,
  scopeChannelJid,
} from './channel-address.js';
import { ChannelRouteRejectedError } from './channel-admission.js';
import { ChannelPreSendRejection } from './channel-errors.js';

export interface FeishuConnectConfig {
  appId: string;
  appSecret: string;
  enabled?: boolean;
}

export interface QQConnectConfig {
  appId: string;
  appSecret: string;
  enabled?: boolean;
}

export interface WeChatConnectConfig {
  botToken: string;
  ilinkBotId: string;
  baseUrl?: string;
  cdnBaseUrl?: string;
  getUpdatesBuf?: string;
  /** Reply tokens restored from the account secret (ISSUE-19). */
  contextTokens?: Record<string, string>;
  bypassProxy?: boolean;
  enabled?: boolean;
}

interface ConnectFeishuOptions {
  accountId?: string;
  scopeIncomingJids?: boolean;
  onCommand?: (
    chatJid: string,
    command: string,
    senderImId?: string,
    mentions?: Array<{
      key?: string;
      name?: string;
      id?: { open_id?: string };
    }>,
  ) => Promise<string | null>;
  resolveGroupFolder?: (chatJid: string) => string | undefined;
  resolveEffectiveChatJid?: (
    chatJid: string,
    messageMeta?: ChannelMessageMeta,
  ) => {
    effectiveJid: string;
    agentId: string | null;
    sourceJid?: string;
  } | null;
  onAgentMessage?: (baseChatJid: string, agentId: string) => void;
  onFollowUpMessage?: (input: {
    targetJid: string;
    sourceJid: string;
    messageId: string;
    senderImId: string;
    requestedMode?: FollowUpMode;
    repliedToActiveCard: boolean;
  }) => FollowUpDisposition;
  onFollowUpCardAction?: (input: {
    sourceJid: string;
    targetJid: string;
    messageId: string;
    action: FollowUpAction;
    expectedRunId: string;
    operatorImId: string;
  }) => Promise<FollowUpActionResult> | FollowUpActionResult;
  onBotAddedToGroup?: (chatJid: string, chatName: string) => void;
  onBotRemovedFromGroup?: (chatJid: string) => void;
  shouldProcessGroupMessage?: (chatJid: string, senderImId?: string) => boolean;
  resolveFeishuConversationPlan?: (
    chatJid: string,
    messageMeta: ChannelMessageMeta,
  ) => FeishuConversationPlan;
  isGroupOwnerMessage?: (chatJid: string, senderImId?: string) => boolean;
  isSenderAllowedInGroup?: (chatJid: string, senderImId?: string) => boolean;
  onCardInterrupt?: (
    chatJid: string,
    operatorImId: string,
  ) => FollowUpActionResult;
  onP2pSender?: (senderOpenId: string) => void;
}

export class IMConnectionManager {
  // One live connector per channel-account key. The key maps 1:1 to the
  // `channel_accounts.id` row (legacy unscoped connectors use the bare channel
  // type), so multi-account setups keep independent sockets.
  private channels = new Map<string, IMChannel>();
  // Per-channel-account 串行化锁。connectChannel / disconnectChannel 必须按
  // 顺序排队，否则两次重叠的 reconnect 会让旧 disconnect 的清理跨过新
  // connect 的 channels.set，留下一条悬挂的 live channel（双发消息）。
  private channelLocks = new Map<string, Promise<unknown>>();
  // A provider credential must own at most one live connector. Duplicate
  // Feishu/QQ accounts otherwise compete for the
  // same event stream (409 polling conflicts or duplicate replies).
  private credentialClaims = new Map<string, string>();
  private connectionCredentialClaims = new Map<string, string>();
  private feishuGroupSync: Promise<number> | null = null;
  private channelReadyListeners = new Set<
    (event: { channelType: string; accountId: string | null }) => void
  >();
  /**
   * Process-wide inbound admission gate used by graceful shutdown. It stops
   * every account-scoped callback without disconnecting the underlying IM
   * clients, so active runs can still use those clients to terminalize cards
   * and flush outbound acknowledgements before transport teardown.
   */
  private inboundPaused = false;
  private inboundDeferred = false;

  pauseInbound(): void {
    this.inboundPaused = true;
    logger.info('IM inbound callbacks paused');
  }

  resumeInbound(): void {
    this.inboundPaused = false;
    logger.info('IM inbound callbacks resumed');
  }

  deferInbound(): void {
    this.inboundDeferred = true;
    logger.info('Durable IM inbound execution deferred for recovery');
  }

  resumeDeferredInbound(): void {
    this.inboundDeferred = false;
    logger.info('Durable IM inbound execution resumed after recovery');
  }

  onChannelReady(
    listener: (event: {
      channelType: string;
      accountId: string | null;
    }) => void,
  ): () => void {
    this.channelReadyListeners.add(listener);
    return () => this.channelReadyListeners.delete(listener);
  }

  private channelKey(channelType: string, accountId?: string | null): string {
    return accountId ? `${channelType}\u0000${accountId}` : channelType;
  }

  private claimCredential(
    provider: string,
    credentialIdentity: string,
    accountId?: string | null,
  ): void {
    const fingerprint = crypto
      .createHash('sha256')
      .update(`${provider}\0${credentialIdentity}`)
      .digest('hex');
    const credentialKey = `${provider}\0${fingerprint}`;
    const channelKey = this.channelKey(provider, accountId);
    const claimedBy = this.credentialClaims.get(credentialKey);
    if (claimedBy && claimedBy !== channelKey) {
      throw new Error(
        `The same ${provider} credential is already connected by another channel account`,
      );
    }
    const previousCredential = this.connectionCredentialClaims.get(channelKey);
    if (previousCredential && previousCredential !== credentialKey) {
      this.credentialClaims.delete(previousCredential);
    }
    this.credentialClaims.set(credentialKey, channelKey);
    this.connectionCredentialClaims.set(channelKey, credentialKey);
  }

  private releaseCredentialClaim(channelKey: string): void {
    const credentialKey = this.connectionCredentialClaims.get(channelKey);
    if (!credentialKey) return;
    if (this.credentialClaims.get(credentialKey) === channelKey) {
      this.credentialClaims.delete(credentialKey);
    }
    this.connectionCredentialClaims.delete(channelKey);
  }

  private scopeConnectOpts(
    opts: IMChannelConnectOpts,
    accountId?: string | null,
    scopeJids = true,
  ): IMChannelConnectOpts {
    // The account-enabled gate and JID scoping are independent: a legacy
    // default account keeps unscoped JIDs but must still stop processing once
    // the account row is disabled.
    const scope = (jid: string) =>
      accountId && scopeJids ? scopeChannelJid(jid, accountId) : jid;
    const inboundAllowed = (): boolean => {
      if (this.inboundPaused) return false;
      // Most lifecycle unit tests intentionally use the manager without a DB.
      // The production process always initializes SQLite before connecting IM.
      if (!accountId || !isDatabaseInitialized()) return true;
      try {
        const account = getChannelAccount(accountId);
        return Boolean(account && account.enabled);
      } catch (error) {
        logger.error(
          { error, accountId },
          'Failed to verify inbound IM account; rejecting message',
        );
        return false;
      }
    };
    return {
      ...opts,
      shouldDeferInbound: () =>
        this.inboundDeferred ||
        this.inboundPaused ||
        opts.shouldDeferInbound?.() === true,
      normalizeIncomingJid: scope,
      onNewChat: (jid, name) => {
        if (inboundAllowed()) opts.onNewChat(scope(jid), name);
      },
      ...(opts.onMessage
        ? {
            onMessage: (jid: string, text: string, sender: string) => {
              if (inboundAllowed()) {
                opts.onMessage!(scope(jid), text, sender);
              }
            },
          }
        : {}),
      ...(opts.isChatAuthorized
        ? {
            isChatAuthorized: (jid: string) =>
              inboundAllowed() && opts.isChatAuthorized!(scope(jid)),
          }
        : {}),
      ...(opts.onPairAttempt
        ? {
            onPairAttempt: (jid: string, name: string, code: string) =>
              inboundAllowed()
                ? opts.onPairAttempt!(scope(jid), name, code)
                : Promise.resolve(false),
          }
        : {}),
      ...(opts.onNativeContextDetected
        ? {
            onNativeContextDetected: (jid: string, contextType: 'thread') =>
              inboundAllowed()
                ? opts.onNativeContextDetected!(scope(jid), contextType)
                : false,
          }
        : {}),
      ...(opts.onCommand
        ? {
            onCommand: (jid: string, command: string, sender?: string) =>
              inboundAllowed()
                ? opts.onCommand!(scope(jid), command, sender)
                : Promise.resolve(null),
          }
        : {}),
      ...(opts.resolveGroupFolder
        ? {
            resolveGroupFolder: (jid: string) =>
              inboundAllowed()
                ? opts.resolveGroupFolder!(scope(jid))
                : undefined,
          }
        : {}),
      ...(opts.resolveEffectiveChatJid
        ? {
            resolveEffectiveChatJid: (
              jid: string,
              meta?: ChannelMessageMeta,
            ) => {
              if (!inboundAllowed()) {
                throw new ChannelRouteRejectedError(
                  scope(jid),
                  'connection_inactive',
                );
              }
              const resolved = opts.resolveEffectiveChatJid!(scope(jid), meta);
              if (!resolved) {
                throw new ChannelRouteRejectedError(
                  scope(jid),
                  'binding_unresolved',
                );
              }
              return {
                ...resolved,
                ...(resolved.sourceJid
                  ? { sourceJid: scope(resolved.sourceJid) }
                  : {}),
              };
            },
          }
        : {}),
      ...(opts.onAgentMessage
        ? {
            onAgentMessage: (jid: string, agentId: string) => {
              if (inboundAllowed()) {
                opts.onAgentMessage!(scope(jid), agentId);
              }
            },
          }
        : {}),
      ...(opts.onFollowUpMessage
        ? {
            onFollowUpMessage: (
              input: Parameters<
                NonNullable<IMChannelConnectOpts['onFollowUpMessage']>
              >[0],
            ) =>
              inboundAllowed()
                ? opts.onFollowUpMessage!(input)
                : { disposition: 'queued' as const },
          }
        : {}),
      ...(opts.onFollowUpCardAction
        ? {
            onFollowUpCardAction: (
              input: Parameters<
                NonNullable<IMChannelConnectOpts['onFollowUpCardAction']>
              >[0],
            ) =>
              inboundAllowed()
                ? opts.onFollowUpCardAction!(input)
                : {
                    ok: false,
                    message: '当前连接已停用，无法执行操作。',
                  },
          }
        : {}),
      ...(opts.onBotAddedToGroup
        ? {
            onBotAddedToGroup: (jid: string, name: string) => {
              if (inboundAllowed()) {
                opts.onBotAddedToGroup!(scope(jid), name);
              }
            },
          }
        : {}),
      ...(opts.onBotRemovedFromGroup
        ? {
            onBotRemovedFromGroup: (jid: string) => {
              if (inboundAllowed()) opts.onBotRemovedFromGroup!(scope(jid));
            },
          }
        : {}),
      ...(opts.shouldProcessGroupMessage
        ? {
            shouldProcessGroupMessage: (jid: string, sender?: string) =>
              inboundAllowed() &&
              opts.shouldProcessGroupMessage!(scope(jid), sender),
          }
        : {}),
      ...(opts.resolveFeishuConversationPlan
        ? {
            resolveFeishuConversationPlan: (
              jid: string,
              meta: ChannelMessageMeta,
            ) => {
              if (!inboundAllowed()) {
                throw new ChannelRouteRejectedError(
                  scope(jid),
                  'connection_inactive',
                );
              }
              return opts.resolveFeishuConversationPlan!(scope(jid), meta);
            },
          }
        : {}),
      ...(opts.isGroupOwnerMessage
        ? {
            isGroupOwnerMessage: (jid: string, sender?: string) =>
              inboundAllowed() && opts.isGroupOwnerMessage!(scope(jid), sender),
          }
        : {}),
      ...(opts.isSenderAllowedInGroup
        ? {
            isSenderAllowedInGroup: (jid: string, sender?: string) =>
              inboundAllowed() &&
              opts.isSenderAllowedInGroup!(scope(jid), sender),
          }
        : {}),
      ...(opts.resolveRegisteredGroup
        ? {
            resolveRegisteredGroup: (jid: string) =>
              inboundAllowed()
                ? opts.resolveRegisteredGroup!(scope(jid))
                : undefined,
          }
        : {}),
      ...(opts.onCardInterrupt
        ? {
            onCardInterrupt: (jid: string, operatorImId: string) =>
              inboundAllowed()
                ? opts.onCardInterrupt!(scope(jid), operatorImId)
                : { ok: false, message: '当前连接已停用，无法执行操作。' },
          }
        : {}),
      ...(opts.onP2pSender
        ? {
            onP2pSender: (senderOpenId: string) => {
              if (inboundAllowed()) opts.onP2pSender!(senderOpenId);
            },
          }
        : {}),
    };
  }

  private async withChannelLock<T>(
    channelKey: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = channelKey;
    const prev = this.channelLocks.get(key) ?? Promise.resolve();
    let release: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Chain `next` after the previous holder finishes (success or failure).
    const chain = prev.catch(() => undefined).then(() => next);
    this.channelLocks.set(key, chain);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release!();
      // 长跑回收：若没人在我之后排队，移除 Map 项；否则后人继续持有。
      if (this.channelLocks.get(key) === chain) {
        this.channelLocks.delete(key);
      }
    }
  }

  // ─── Generic Channel Methods ────────────────────────────────

  /**
   * Connect an IMChannel for one channel account.
   */
  async connectChannel(
    channelType: string,
    channel: IMChannel,
    opts: IMChannelConnectOpts,
    accountId?: string | null,
    scopeIncomingJids = true,
    credentialIdentity?: string,
  ): Promise<boolean> {
    const channelKey = this.channelKey(channelType, accountId);
    return this.withChannelLock(channelKey, async () => {
      // Disconnect existing channel of the same account
      await this.disconnectChannelLocked(channelKey);

      if (credentialIdentity) {
        this.claimCredential(channelType, credentialIdentity, accountId);
      }
      const cleanupRejectedChannel = async (): Promise<boolean> => {
        try {
          await channel.disconnect();
          return true;
        } catch (cleanupError) {
          // A failed cleanup may leave provider timers/listeners alive. Keep
          // both the connector and credential claim tracked so shutdown or
          // a later disconnect retry can finish cleanup without allowing a
          // duplicate connector to claim the same Bot identity.
          this.channels.set(channelKey, channel);
          logger.error(
            { cleanupError, channelType, accountId },
            'Failed IM connector cleanup remains tracked for retry',
          );
          return false;
        }
      };
      let connected: boolean;
      try {
        connected = await channel.connect(
          this.scopeConnectOpts(opts, accountId, scopeIncomingJids),
        );
      } catch (error) {
        if (await cleanupRejectedChannel()) {
          this.releaseCredentialClaim(channelKey);
        }
        throw error;
      }
      if (connected) {
        this.channels.set(channelKey, channel);
        for (const listener of this.channelReadyListeners) {
          try {
            listener({ channelType, accountId: accountId ?? null });
          } catch (error) {
            logger.warn(
              { error, channelType, accountId },
              'IM channel-ready listener failed',
            );
          }
        }
        logger.info({ channelType, accountId }, 'IM channel connected');
      } else {
        if (await cleanupRejectedChannel()) {
          this.releaseCredentialClaim(channelKey);
        }
      }
      return connected;
    });
  }

  /**
   * Disconnect the legacy unscoped connector of a channel type.
   */
  async disconnectChannel(channelType: string): Promise<void> {
    return this.withChannelLock(channelType, async () => {
      await this.disconnectChannelLocked(channelType);
    });
  }

  async disconnectChannelAccount(
    channelType: string,
    accountId: string,
  ): Promise<void> {
    const key = this.channelKey(channelType, accountId);
    return this.withChannelLock(key, async () => {
      await this.disconnectChannelLocked(key);
    });
  }

  /** Caller must already hold the per-channel-account lock. */
  private async disconnectChannelLocked(channelKey: string): Promise<void> {
    const channel = this.channels.get(channelKey);
    if (channel) {
      await channel.disconnect();
      this.channels.delete(channelKey);
      logger.info({ channelKey }, 'IM channel disconnected');
    }
    this.releaseCredentialClaim(channelKey);
  }

  /**
   * Send a message to an IM chat, auto-routing via JID prefix.
   * The registered group fixes the channel account; routing is fail-closed
   * against the persisted account state.
   */
  async sendMessage(
    jid: string,
    text: string,
    localImagePaths?: string[],
    options?: ChannelMessageDeliveryOptions,
  ): Promise<void> {
    const channelType = getChannelType(jid);
    if (!channelType) {
      logger.debug({ jid }, 'Unknown channel type for JID, skip sending');
      throw new Error(`Unknown channel type for JID: ${jid}`);
    }

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (!channel) {
      throw new Error(`No IM channel available for ${jid} (${channelType})`);
    }
    if (options) {
      await channel.sendMessage(chatId, text, localImagePaths, options);
    } else {
      // Preserve the historical three-argument connector call shape.
      await channel.sendMessage(chatId, text, localImagePaths);
    }
  }

  /**
   * Send an image to an IM chat, auto-routing via JID prefix.
   */
  async sendImage(
    jid: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
  ): Promise<void> {
    const channelType = getChannelType(jid);
    if (!channelType) {
      logger.debug({ jid }, 'Unknown channel type for JID, skip sending image');
      throw new Error(`Unknown channel type for image JID: ${jid}`);
    }

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel?.sendImage) {
      await channel.sendImage(chatId, imageBuffer, mimeType, caption, fileName);
      return;
    }

    // Fallback: if channel doesn't support sendImage, send caption as text
    if (caption && channel) {
      await channel.sendMessage(chatId, `📷 ${caption}`);
      return;
    }

    logger.warn({ jid, channelType }, 'No IM channel available to send image');
    throw new Error(`No IM channel available for ${jid} (${channelType})`);
  }

  /**
   * Send a file to an IM chat, auto-routing via JID prefix.
   * @throws Error if the channel doesn't support file sending
   */
  async sendFile(
    jid: string,
    filePath: string,
    fileName: string,
  ): Promise<void> {
    const channelType = getChannelType(jid);
    if (!channelType) {
      throw new Error(`无法识别 JID 的通道类型: ${jid}`);
    }

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel?.sendFile) {
      await channel.sendFile(chatId, filePath, fileName);
    } else {
      throw new Error(`通道 ${channelType} 不支持发送文件`);
    }
  }

  /**
   * Execute a Feishu operation through the exact account-scoped connection
   * selected by the trusted current-turn JID. This deliberately reuses the
   * same persisted owner/account/enabled gates as ordinary outbound sends.
   */
  async executeFeishuCapability(
    jid: string,
    context: ChannelTurnContext,
    request: FeishuCapabilityRequest,
  ): Promise<FeishuCapabilityResult> {
    if (getChannelType(jid) !== 'feishu') {
      throw new Error('Feishu capability requires a Feishu JID');
    }
    const channel = this.findChannelForJid(jid, 'feishu');
    if (!channel?.executeFeishuCapability) {
      // No Feishu call has been made yet: a pre-send rejection lets the
      // mutation outbox fail the row instead of fencing it as uncertain.
      throw new ChannelPreSendRejection(
        `No connected Feishu Bot is available for ${jid}`,
      );
    }
    return channel.executeFeishuCapability(context, request);
  }

  /**
   * Set typing indicator on an IM chat, auto-routing via JID prefix.
   */
  async setTyping(
    jid: string,
    isTyping: boolean,
    leaseId?: string,
  ): Promise<void> {
    const channelType = getChannelType(jid);
    if (!channelType) return;

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel) {
      await channel.setTyping(chatId, isTyping, leaseId);
    }
    // No fallback for typing — silently ignore if owner's connection is unavailable
  }

  /**
   * Clear the ack reaction for a chat (e.g. when streaming card handled the reply).
   */
  async clearAckReaction(jid: string, inputMessageId: string): Promise<void> {
    const channelType = getChannelType(jid);
    if (!channelType) return;

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel?.clearAckReaction) {
      await channel.clearAckReaction(chatId, inputMessageId);
    }
  }

  /**
   * Create a streaming card session for an IM chat (Feishu or QQ).
   * Returns undefined for unsupported channels.
   */
  async createStreamingSession(
    jid: string,
    onCardCreated?: (messageId: string) => void,
    lifecycle?: StreamingCardLifecycle,
  ): Promise<StreamingSession | undefined> {
    const channelType = getChannelType(jid);
    if (channelType !== 'feishu' && channelType !== 'qq') return undefined;

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel?.createStreamingSession) {
      return channel.createStreamingSession(chatId, onCardCreated, lifecycle);
    }
    return undefined;
  }

  /**
   * Reconcile a persisted Feishu card only through its recorded Bot account.
   * A different connected Bot must never update a card it did not create.
   */
  async reconcileStreamingCard(record: StreamingCardRecord): Promise<{
    version: number;
    method: 'cardkit' | 'message_patch';
  }> {
    if (record.provider !== 'feishu') {
      throw new Error(
        `Unsupported streaming card provider: ${record.provider}`,
      );
    }
    const scopedAccountId = parseChannelAddress(
      record.sourceJid,
    )?.channelAccountId;
    if (scopedAccountId && scopedAccountId !== record.accountId) {
      throw new ChannelRouteRejectedError(
        `Streaming card account mismatch: ${scopedAccountId} != ${record.accountId}`,
      );
    }
    if (!this.isOutboundConnectionAllowed('feishu', record.accountId)) {
      throw new ChannelRouteRejectedError(
        `Recorded Feishu Bot is not authorized: account=${record.accountId}`,
      );
    }
    const channel = this.channels.get(
      this.channelKey('feishu', record.accountId),
    );
    if (!channel?.isConnected() || !channel.reconcileStreamingCard) {
      throw new Error(
        `Recorded Feishu Bot is not ready: account=${record.accountId}`,
      );
    }
    return channel.reconcileStreamingCard({
      messageId: record.messageId,
      cardId: record.cardId,
      version: record.version,
      snapshot: record.snapshot,
      reason: '上次服务中断，本次任务未完成',
    });
  }

  /**
   * Find the appropriate IMChannel for a given JID. The registered group fixes
   * the channel account; another Bot in the same workspace must never be used
   * as an outbound fallback.
   */
  private findChannelForJid(
    jid: string,
    channelType: string,
  ): IMChannel | undefined {
    const baseJid = channelConversationJid(jid);
    const scopedAccountId = parseChannelAddress(jid)?.channelAccountId;
    const group = getRegisteredGroup(baseJid);
    if (!group) return undefined;
    const accountId =
      scopedAccountId ??
      group.channel_account_id ??
      getLegacyChannelAccount(
        channelType as Parameters<typeof getLegacyChannelAccount>[0],
      )?.id;
    if (!this.isOutboundConnectionAllowed(channelType, accountId)) {
      return undefined;
    }
    const ch = this.channels.get(this.channelKey(channelType, accountId));
    if (ch?.isConnected()) return ch;
    return undefined;
  }

  /**
   * A tracked socket is not sufficient authority to send. Disconnect can fail,
   * leaving a live connector behind after an account is disabled. Persisted
   * enabled state therefore gates every outbound lookup as well.
   */
  private isOutboundConnectionAllowed(
    channelType: string,
    accountId?: string | null,
  ): boolean {
    if (!isDatabaseInitialized()) return true;
    try {
      if (!accountId) return true;
      const account = getChannelAccount(accountId);
      return Boolean(
        account && account.enabled && account.provider === channelType,
      );
    } catch (error) {
      logger.error(
        { error, channelType, accountId },
        'Failed to verify outbound IM route; rejecting send',
      );
      return false;
    }
  }

  /**
   * Get all connected channel types.
   * Used by scheduled task IM broadcast to discover available channels.
   */
  getConnectedChannelTypes(): string[] {
    const types: string[] = [];
    for (const [key, ch] of this.channels.entries()) {
      const [type, accountId] = key.split('\u0000');
      if (
        ch.isConnected() &&
        this.isOutboundConnectionAllowed(type, accountId) &&
        !types.includes(type)
      ) {
        types.push(type);
      }
    }
    return types;
  }

  getConnectedChannelAccountIds(channelType?: string): string[] {
    const ids: string[] = [];
    for (const [key, ch] of this.channels.entries()) {
      const [type, accountId] = key.split('\u0000');
      if (
        accountId &&
        ch.isConnected() &&
        this.isOutboundConnectionAllowed(type, accountId) &&
        (!channelType || type === channelType)
      ) {
        ids.push(accountId);
      }
    }
    return ids;
  }

  isChannelAccountConnected(channelType: string, accountId: string): boolean {
    if (!this.isOutboundConnectionAllowed(channelType, accountId)) {
      return false;
    }
    return (
      this.channels
        .get(this.channelKey(channelType, accountId))
        ?.isConnected() ?? false
    );
  }

  /**
   * Check if a specific JID has a connected channel available.
   * Uses the same persisted account routing as sendMessage.
   */
  isChannelAvailableForJid(jid: string): boolean {
    const channelType = getChannelType(jid);
    if (!channelType) return false;
    return !!this.findChannelForJid(jid, channelType);
  }

  // ─── Convenience Methods (API-compatible wrappers) ──────────

  /**
   * Connect a Feishu account.
   */
  async connectFeishu(
    config: FeishuConnectConfig,
    onNewChat: (chatJid: string, chatName: string) => void,
    options?: ConnectFeishuOptions,
  ): Promise<boolean> {
    if (!config.appId || !config.appSecret) {
      logger.info(
        { accountId: options?.accountId },
        'Feishu config empty, skipping connection',
      );
      return false;
    }

    const channel = createFeishuChannel({
      appId: config.appId,
      appSecret: config.appSecret,
      channelAccountId: options?.accountId,
    });

    return this.connectChannel(
      'feishu',
      channel,
      {
        onReady: () => {
          logger.info(
            { accountId: options?.accountId },
            'Feishu WebSocket connected',
          );
        },
        onNewChat,
        onCommand: options?.onCommand,
        resolveGroupFolder: options?.resolveGroupFolder,
        resolveEffectiveChatJid: options?.resolveEffectiveChatJid,
        onAgentMessage: options?.onAgentMessage,
        onFollowUpMessage: options?.onFollowUpMessage,
        onFollowUpCardAction: options?.onFollowUpCardAction,
        onBotAddedToGroup: options?.onBotAddedToGroup,
        onBotRemovedFromGroup: options?.onBotRemovedFromGroup,
        shouldProcessGroupMessage: options?.shouldProcessGroupMessage,
        resolveFeishuConversationPlan: options?.resolveFeishuConversationPlan,
        isGroupOwnerMessage: options?.isGroupOwnerMessage,
        isSenderAllowedInGroup: options?.isSenderAllowedInGroup,
        onCardInterrupt: options?.onCardInterrupt,
        onP2pSender: options?.onP2pSender,
      },
      options?.accountId,
      options?.scopeIncomingJids,
      config.appId,
    );
  }

  /**
   * Connect a QQ account.
   */
  async connectQQ(
    config: QQConnectConfig,
    onNewChat: (chatJid: string, chatName: string) => void,
    isChatAuthorized?: (jid: string) => boolean,
    onPairAttempt?: (
      jid: string,
      chatName: string,
      code: string,
    ) => Promise<boolean>,
    options?: {
      accountId?: string;
      scopeIncomingJids?: boolean;
      onCommand?: (chatJid: string, command: string) => Promise<string | null>;
      resolveGroupFolder?: (jid: string) => string | undefined;
      resolveEffectiveChatJid?: (chatJid: string) => {
        effectiveJid: string;
        agentId: string | null;
        sourceJid?: string;
      } | null;
      onAgentMessage?: (baseChatJid: string, agentId: string) => void;
    },
  ): Promise<boolean> {
    if (!config.appId || !config.appSecret) {
      logger.info(
        { accountId: options?.accountId },
        'QQ config empty, skipping connection',
      );
      return false;
    }

    const channel = createQQChannel({
      appId: config.appId,
      appSecret: config.appSecret,
    });

    return this.connectChannel(
      'qq',
      channel,
      {
        onReady: () => {
          logger.info({ accountId: options?.accountId }, 'QQ bot connected');
        },
        onNewChat,
        isChatAuthorized,
        onPairAttempt,
        onCommand: options?.onCommand,
        resolveGroupFolder: options?.resolveGroupFolder,
        resolveEffectiveChatJid: options?.resolveEffectiveChatJid,
        onAgentMessage: options?.onAgentMessage,
      },
      options?.accountId,
      options?.scopeIncomingJids,
      config.appId,
    );
  }

  /**
   * Connect a WeChat iLink account.
   */
  async connectWeChat(
    config: WeChatConnectConfig,
    onNewChat: (chatJid: string, chatName: string) => void,
    options?: {
      accountId?: string;
      scopeIncomingJids?: boolean;
      ignoreMessagesBefore?: number;
      onCommand?: (chatJid: string, command: string) => Promise<string | null>;
      resolveGroupFolder?: (jid: string) => string | undefined;
      resolveEffectiveChatJid?: (chatJid: string) => {
        effectiveJid: string;
        agentId: string | null;
        sourceJid?: string;
      } | null;
      onAgentMessage?: (baseChatJid: string, agentId: string) => void;
      isChatAuthorized?: (jid: string) => boolean;
      onPairAttempt?: (
        jid: string,
        chatName: string,
        code: string,
      ) => Promise<boolean>;
      onConnectionStateChange?: (state: WeChatConnectionState) => void;
      onUpdatesBuf?: (cursor: string) => void | Promise<void>;
      onContextToken?: (contextUserId: string, token: string) => void;
    },
  ): Promise<boolean> {
    if (!config.botToken || !config.ilinkBotId) {
      logger.info(
        { accountId: options?.accountId },
        'WeChat config empty, skipping connection',
      );
      return false;
    }

    const channel = createWeChatChannel(
      {
        botToken: config.botToken,
        ilinkBotId: config.ilinkBotId,
        baseUrl: config.baseUrl,
        cdnBaseUrl: config.cdnBaseUrl,
        getUpdatesBuf: config.getUpdatesBuf,
        contextTokens: config.contextTokens,
        bypassProxy: config.bypassProxy,
        logContext: {
          accountId: options?.accountId,
        },
      },
      options?.onUpdatesBuf,
      options?.onContextToken,
    );

    return this.connectChannel(
      'wechat',
      channel,
      {
        onReady: () => {
          logger.info(
            { accountId: options?.accountId },
            'WeChat poller started',
          );
        },
        onNewChat,
        ignoreMessagesBefore: options?.ignoreMessagesBefore,
        onCommand: options?.onCommand,
        resolveGroupFolder: options?.resolveGroupFolder,
        resolveEffectiveChatJid: options?.resolveEffectiveChatJid,
        onAgentMessage: options?.onAgentMessage,
        isChatAuthorized: options?.isChatAuthorized,
        onPairAttempt: options?.onPairAttempt,
        onWeChatConnectionStateChange: options?.onConnectionStateChange,
      },
      options?.accountId,
      options?.scopeIncomingJids,
      config.ilinkBotId,
    );
  }

  /**
   * Sync every connected Feishu bot.
   *
   * The binding UI uses this instead of guessing a default account: every bot
   * has a different chat membership inventory, and legacy/default connectors
   * may not have an account id encoded in their connection key.
   */
  async syncAllFeishuGroups(): Promise<number> {
    if (this.feishuGroupSync) return this.feishuGroupSync;

    const task = (async () => {
      const targets: Array<{
        accountId: string | null;
        sync: () => Promise<void>;
      }> = [];
      for (const [key, channel] of this.channels.entries()) {
        const [type, accountId] = key.split('\u0000');
        if (
          type !== 'feishu' ||
          !channel.isConnected() ||
          !channel.syncGroups ||
          !this.isOutboundConnectionAllowed(type, accountId)
        ) {
          continue;
        }
        targets.push({
          accountId: accountId || null,
          sync: () => channel.syncGroups!(),
        });
      }

      const results = await Promise.allSettled(
        targets.map((target) => target.sync()),
      );
      const failures: unknown[] = [];
      let synced = 0;
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          synced += 1;
        } else {
          failures.push(result.reason);
          logger.warn(
            {
              error: result.reason,
              accountId: targets[index]?.accountId ?? null,
            },
            'Feishu account group sync failed',
          );
        }
      });

      if (failures.length > 0 && synced === 0) {
        throw failures[0];
      }
      return synced;
    })();
    this.feishuGroupSync = task;
    try {
      return await task;
    } finally {
      if (this.feishuGroupSync === task) {
        this.feishuGroupSync = null;
      }
    }
  }

  isAnyFeishuConnected(): boolean {
    for (const [key, channel] of this.channels) {
      if (key.split('\u0000')[0] === 'feishu' && channel.isConnected()) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get chat info for an IM group by JID, auto-routing to the correct connection.
   * Used for health checks to detect disbanded groups.
   *
   * Returns:
   * - object: chat info (reachable)
   * - null: channel supports getChatInfo but chat is not reachable
   * - undefined: channel does not support getChatInfo (e.g. QQ)
   */
  async getChatInfo(jid: string): Promise<
    | {
        avatar?: string;
        name?: string;
        user_count?: string;
        chat_type?: string;
        chat_mode?: string;
      }
    | null
    | undefined
  > {
    const channelType = getChannelType(jid);
    if (!channelType) return null;

    const chatId = extractProviderTarget(jid);
    const channel = this.findChannelForJid(jid, channelType);
    if (channel?.getChatInfo) {
      return channel.getChatInfo(chatId);
    }
    // Channel doesn't implement getChatInfo — not a reachability failure
    return undefined;
  }

  /**
   * Disconnect all IM connections.
   * Called during graceful shutdown.
   */
  async disconnectAll(): Promise<void> {
    const promises: Promise<void>[] = [];

    for (const [channelKey, channel] of this.channels.entries()) {
      promises.push(
        channel
          .disconnect()
          .then(() => {
            this.releaseCredentialClaim(channelKey);
            this.channels.delete(channelKey);
          })
          .catch((err) => {
            logger.warn({ channelKey, err }, 'Error stopping IM channel');
          }),
      );
    }

    await Promise.allSettled(promises);
    const failedChannels = this.channels.size;
    if (failedChannels > 0) {
      logger.warn(
        { failedChannels },
        'Some IM channels failed to disconnect and remain tracked for retry',
      );
    } else {
      logger.info('All IM connections disconnected');
    }
  }
}

export const imManager = new IMConnectionManager();
