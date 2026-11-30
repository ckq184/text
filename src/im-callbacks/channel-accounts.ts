import {
  applyChannelAccountRegistrationFallback,
  resolveChannelAccountFallbackWorkspace,
} from '../channel-account-routing.js';
import {
  loadChannelAccountSecret,
  saveChannelAccountSecret,
} from '../channel-account-secrets.js';
import {
  backfillEmptyAllowlistsForChannelAccount,
  getChannelAccount,
  getHomeGroup,
  getRegisteredGroup,
  setRegisteredGroup,
  updateChannelAccountAuthStatus,
  updateChannelAccountStatus,
} from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import type { ImMention } from '../im-commands/types.js';
import { imManager } from '../im-manager.js';
import { logger } from '../logger.js';
import type { ChannelAccount } from '../types.js';
import { broadcastChannelAccountStatus } from '../web.js';
import {
  parseWeChatContextTokens,
  serializeWeChatContextTokens,
} from '../wechat-context-tokens.js';
import { buildIsChatAuthorized, buildOnPairAttempt } from './authorization.js';
import {
  handleCardInterrupt,
  handleFollowUpCardAction,
  handleIncomingFollowUp,
  isGroupOwnerMessage,
  isSenderAllowedInGroup,
  shouldProcessGroupMessage,
} from './gates.js';
import { getImCallbacksHost } from './host.js';
import {
  buildOnNativeContextDetected,
  resolveFeishuConversationPlanForMessage,
} from './native-context.js';
import { buildOnBotRemovedFromGroup, buildOnNewChat } from './new-chat.js';
import {
  buildOnAgentMessage,
  buildResolveEffectiveChatJid,
} from './routing.js';

function resolveChannelAccountWorkspace(account: ChannelAccount): {
  jid: string;
  folder: string;
} | null {
  return resolveChannelAccountFallbackWorkspace(account, {
    getGroup: getRegisteredGroup,
    getHome: getHomeGroup,
  });
}

export async function reloadChannelAccountById(
  accountId: string,
): Promise<boolean> {
  const {
    dispatchImCommand,
    ensureFeishuSyncScheduler,
    resolveEffectiveFolder,
  } = getImCallbacksHost();
  const account = getChannelAccount(accountId);
  if (!account) return false;
  await imManager.disconnectChannelAccount(account.provider, account.id);
  if (!account.enabled) {
    updateChannelAccountStatus(account.id, 'disconnected');
    return false;
  }
  const secret = loadChannelAccountSecret(account.secret_ref);
  const workspace = resolveChannelAccountWorkspace(account);
  if (!secret || !workspace) {
    updateChannelAccountStatus(
      account.id,
      'error',
      !secret ? 'Credentials are missing' : 'Default workspace is missing',
    );
    return false;
  }

  updateChannelAccountStatus(account.id, 'connecting');
  const baseOnNewChat = buildOnNewChat(
    workspace.folder,
    account.id,
    account.provider === 'feishu'
      ? () => secret.ownerOpenId || undefined
      : undefined,
  );
  const onNewChat = (jid: string, name: string) => {
    baseOnNewChat(jid, name);
    const group = getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
    if (!group) return;
    const updated = applyChannelAccountRegistrationFallback(
      group,
      account.id,
      workspace.jid,
    );
    // Steady-state inbound messages resolve to an already-attached group;
    // rewriting an identical row on every message was pure write amplification.
    if (updated === group) return;
    setRegisteredGroup(jid, updated);
    getRegisteredGroups()[jid] = updated;
  };
  const common = {
    accountId: account.id,
    scopeIncomingJids: !account.is_legacy_default,
    onCommand: (
      chatJid: string,
      command: string,
      senderImId?: string,
      mentions?: ImMention[],
    ) => dispatchImCommand(chatJid, command, senderImId, mentions),
    resolveGroupFolder: (jid: string) => resolveEffectiveFolder(jid),
    resolveEffectiveChatJid: buildResolveEffectiveChatJid(),
    onAgentMessage: buildOnAgentMessage(),
    onNativeContextDetected: buildOnNativeContextDetected(),
    onBotRemovedFromGroup: buildOnBotRemovedFromGroup(),
  };

  try {
    let connected = false;
    if (account.provider === 'feishu') {
      connected = await imManager.connectFeishu(
        {
          appId: secret.appId || '',
          appSecret: secret.appSecret || '',
          enabled: true,
        },
        onNewChat,
        {
          ...common,
          onBotAddedToGroup: onNewChat,
          shouldProcessGroupMessage,
          resolveFeishuConversationPlan:
            resolveFeishuConversationPlanForMessage,
          isGroupOwnerMessage,
          isSenderAllowedInGroup,
          onFollowUpMessage: handleIncomingFollowUp,
          onFollowUpCardAction: handleFollowUpCardAction,
          onCardInterrupt: handleCardInterrupt,
          onP2pSender: (senderOpenId: string) => {
            // First valid DM claims this bot. Never let a later arbitrary DM
            // replace the account owner.
            if (!senderOpenId) return;
            const ownerOpenId = secret.ownerOpenId ?? senderOpenId;
            if (!secret.ownerOpenId) {
              secret.ownerOpenId = senderOpenId;
              saveChannelAccountSecret(account.secret_ref, secret);
            }
            for (const jid of backfillEmptyAllowlistsForChannelAccount(
              account.id,
              ownerOpenId,
            )) {
              const fresh = getRegisteredGroup(jid);
              if (fresh) getRegisteredGroups()[jid] = fresh;
            }
          },
        },
      );
    } else if (account.provider === 'qq') {
      connected = await imManager.connectQQ(
        { appId: secret.appId || '', appSecret: secret.appSecret || '' },
        onNewChat,
        buildIsChatAuthorized(account.id, account.is_legacy_default),
        buildOnPairAttempt(
          account.id,
          workspace.jid,
          account.is_legacy_default,
        ),
        common,
      );
    } else if (account.provider === 'wechat') {
      const bypassProxy = secret.bypassProxy !== 'false';
      connected = await imManager.connectWeChat(
        {
          botToken: secret.botToken || '',
          ilinkBotId: secret.ilinkBotId || '',
          baseUrl: secret.baseUrl,
          cdnBaseUrl: secret.cdnBaseUrl,
          getUpdatesBuf: secret.getUpdatesBuf,
          contextTokens: parseWeChatContextTokens(
            secret.contextTokens,
            secret.ilinkBotId,
          ),
          bypassProxy,
        },
        onNewChat,
        {
          ...common,
          // A durable cursor is a replay boundary. Do not discard replayed
          // messages after a crash merely because they predate this process.
          ignoreMessagesBefore: secret.getUpdatesBuf ? undefined : Date.now(),
          isChatAuthorized: buildIsChatAuthorized(
            account.id,
            account.is_legacy_default,
          ),
          onPairAttempt: buildOnPairAttempt(
            account.id,
            workspace.jid,
            account.is_legacy_default,
          ),
          onConnectionStateChange: (state) => {
            if (state.status === 'connected') {
              updateChannelAccountAuthStatus(account.id, 'authorized');
              updateChannelAccountStatus(account.id, 'connected');
            } else if (state.status === 'connecting') {
              updateChannelAccountStatus(account.id, 'connecting');
            } else if (state.status === 'reconnecting') {
              updateChannelAccountStatus(
                account.id,
                'reconnecting',
                state.error,
              );
            } else if (state.status === 'expired') {
              updateChannelAccountAuthStatus(
                account.id,
                'revoked',
                state.error,
              );
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            } else {
              // A normal transport stop preserves reusable authorization.
              updateChannelAccountStatus(
                account.id,
                'disconnected',
                state.error,
              );
            }
            const latest = getChannelAccount(account.id);
            if (latest) {
              broadcastChannelAccountStatus(account.id, {
                transportStatus: latest.transport_status,
                lastError: latest.last_error,
                connectedAt: latest.connected_at,
                errorCode: state.errorCode,
                consecutiveFailures: state.consecutiveFailures,
                nextRetryMs: state.nextRetryMs,
              });
            }
          },
          // ISSUE-19: keep the latest reply token per user in the encrypted
          // account secret so proactive sends survive a restart. Read the
          // latest secret first, the same way onUpdatesBuf does, so neither
          // writer clobbers the other. Token values are never logged.
          onContextToken: (userId, token) => {
            const latestSecret =
              loadChannelAccountSecret(account.secret_ref) ?? secret;
            const botId = latestSecret.ilinkBotId || secret.ilinkBotId || '';
            if (!botId) return;
            const next = serializeWeChatContextTokens(
              botId,
              latestSecret.contextTokens,
              { userId, token },
            );
            secret.contextTokens = next;
            if (next === latestSecret.contextTokens) return;
            saveChannelAccountSecret(account.secret_ref, {
              ...latestSecret,
              contextTokens: next,
            });
          },
          onUpdatesBuf: (cursor: string) => {
            if (!cursor || secret.getUpdatesBuf === cursor) return;
            const latestSecret =
              loadChannelAccountSecret(account.secret_ref) ?? secret;
            if (latestSecret.getUpdatesBuf === cursor) {
              secret.getUpdatesBuf = cursor;
              return;
            }
            secret.getUpdatesBuf = cursor;
            saveChannelAccountSecret(account.secret_ref, {
              ...latestSecret,
              getUpdatesBuf: cursor,
            });
          },
        },
      );
    }
    if (account.provider === 'wechat') {
      // connectWeChat returns once the local poller is retained. Its
      // connection-state callback is the sole authority for connecting,
      // connected and reconnecting transport states.
      if (!connected) {
        updateChannelAccountStatus(account.id, 'error', '微信轮询启动失败');
      }
    } else {
      updateChannelAccountStatus(
        account.id,
        connected ? 'connected' : 'error',
        connected ? null : 'Connection failed',
      );
      if (connected && account.provider === 'feishu') {
        ensureFeishuSyncScheduler();
      }
    }
    return connected;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    updateChannelAccountStatus(account.id, 'error', message.slice(0, 1000));
    logger.warn(
      { error, accountId: account.id, provider: account.provider },
      'Channel account connection failed',
    );
    return false;
  }
}
