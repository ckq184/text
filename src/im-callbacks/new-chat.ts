import crypto from 'crypto';

import {
  createAgent,
  ensureChatExists,
  getActiveAccount,
  getAgent,
  getJidsByFolder,
  getRegisteredGroup,
  setRegisteredGroup,
  updateAgentContextInfo,
  updateAgentLastImJid,
  updateChatName,
} from '../db.js';
import { getChannelType } from '../im-channel.js';
import { imManager } from '../im-manager.js';
import { decideImChatTransfer } from '../im-chat-transfer.js';
import { resolveImGroupDefaults } from '../im-group-defaults.js';
import { releaseOwner } from '../group-owner.js';
import { getRegisteredGroups } from '../host-state.js';
import { logger } from '../logger.js';
import { ensureAgentDirectories } from '../utils.js';
import { broadcastAgentStatus } from '../web.js';
import { getImCallbacksHost } from './host.js';

/**
 * Build the onNewChat callback for IM connections.
 * Feishu chats auto-register to the channel account's default workspace folder.
 *
 * When the same IM app is transferred between channel accounts (the previous
 * account disables its channel and another enables the same credentials),
 * existing chats are re-routed to the new account's workspace on first message
 * receipt. In multi-bot setups the chat stays with the account that first
 * bound it as long as that account still has a live connection.
 */
export function buildOnNewChat(
  homeFolder: string,
  accountId?: string,
  getOwnerOpenId?: () => string | undefined,
): (chatJid: string, chatName: string) => void {
  return (chatJid, chatName) => {
    const { isAdminHostOnlyPolicyActive, registerGroup } = getImCallbacksHost();
    const existing = getRegisteredGroups()[chatJid];
    if (existing) {
      // IM channel may now have the real group name.
      const trimmed = chatName.trim();
      if (trimmed && existing.name !== trimmed) {
        existing.name = trimmed;
        setRegisteredGroup(chatJid, existing);
        getRegisteredGroups()[chatJid] = existing;
        logger.debug(
          { chatJid, chatName: trimmed },
          'Updated IM group name (buildOnNewChat)',
        );
        if (existing.target_agent_id) {
          const agent = getAgent(existing.target_agent_id);
          if (agent?.source_kind === 'auto_im') {
            updateAgentContextInfo(existing.target_agent_id, {
              name: trimmed,
            });
            updateChatName(
              `${agent.chat_jid}#agent:${existing.target_agent_id}`,
              trimmed,
            );
          }
        }
      }

      // Don't override groups with explicit IM routing configured.
      if (existing.target_agent_id || existing.target_main_jid) return;

      // Backfill missing created_by without changing folder binding.
      // Legacy IM groups may have NULL created_by after migration.
      if (!existing.created_by) {
        const activeAccount = getActiveAccount();
        if (activeAccount) {
          existing.created_by = activeAccount.id;
          if (isAdminHostOnlyPolicyActive()) {
            existing.executionMode = 'host';
          }
          setRegisteredGroup(chatJid, existing);
          getRegisteredGroups()[chatJid] = existing;
          logger.info(
            { chatJid, chatName, folder: existing.folder },
            'Backfilled created_by for IM chat (preserved existing folder)',
          );
          return;
        }
      }

      const channelType = getChannelType(chatJid);
      const previousAccountId = existing.channel_account_id;
      // A row without an account id predates account scoping; keep its folder
      // while any connector of the same type is live (the legacy single
      // connector owns those chats).
      const previousAccountStillConnected = previousAccountId
        ? channelType
          ? imManager.isChannelAccountConnected(channelType, previousAccountId)
          : false
        : channelType
          ? imManager.getConnectedChannelTypes().includes(channelType)
          : false;
      const decision = decideImChatTransfer({
        isHome: existing.is_home === true,
        hasExplicitBinding: !!(
          existing.target_agent_id || existing.target_main_jid
        ),
        previousAccountId,
        currentAccountId: accountId,
        previousAccountStillConnected,
      });

      if (decision === 'skip-connected') {
        logger.debug(
          {
            chatJid,
            chatName,
            channelType,
            previousAccountId,
            existingFolder: existing.folder,
          },
          'Skipped IM chat re-route (previous channel account still connected)',
        );
      } else if (decision === 'transfer') {
        const activeAccount = getActiveAccount();
        if (activeAccount) {
          const previousFolder = existing.folder;
          Object.assign(existing, releaseOwner(existing), {
            folder: homeFolder,
            created_by: activeAccount.id,
            executionMode: isAdminHostOnlyPolicyActive() ? 'host' : 'container',
            // Trust belongs to the previous channel account's binding, not
            // merely to the provider chat id. Never carry that trust into the
            // new account's Agent Builder authorization boundary.
            owner_claim_source: 'transfer_reset' as const,
            sender_allowlist: getOwnerOpenId ? [] : undefined,
            audience_mode: getOwnerOpenId ? 'owner_only' : 'everyone',
          });
          setRegisteredGroup(chatJid, existing);
          getRegisteredGroups()[chatJid] = existing;
          logger.info(
            {
              chatJid,
              chatName,
              homeFolder,
              previousFolder,
              previousAccountId,
              channelType,
            },
            'Re-routed IM chat to the new channel account (credentials transferred)',
          );
        }
      }
      return;
    }
    const ownerOpenId = getOwnerOpenId?.();
    const activeAccount = getActiveAccount();
    const groupDefaults = resolveImGroupDefaults({
      ownerDefaultRequireMention: activeAccount?.default_require_mention,
    });
    registerGroup(chatJid, {
      name: chatName,
      folder: homeFolder,
      added_at: new Date().toISOString(),
      created_by: activeAccount?.id,
      owner_im_id: ownerOpenId,
      owner_claim_source: ownerOpenId ? 'auto_feishu' : undefined,
      // Only Feishu path (getOwnerOpenId provided) opts into the default
      // allowlist lock. Other channels leave allowlist unrestricted.
      sender_allowlist: getOwnerOpenId
        ? ownerOpenId
          ? [ownerOpenId]
          : []
        : undefined,
      audience_mode: getOwnerOpenId ? 'owner_only' : 'everyone',
      require_mention: groupDefaults.requireMention,
    });
    logger.info(
      {
        chatJid,
        chatName,
        homeFolder,
        requireMention: groupDefaults.requireMention,
      },
      'Auto-registered IM chat',
    );
  };
}

function resolveAutoImWorkspace(
  folder: string,
): { jid: string; folder: string } | null {
  const jids = getJidsByFolder(folder);
  for (const jid of jids) {
    if (!jid.startsWith('web:')) continue;
    const group = getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
    if (group) return { jid, folder: group.folder };
  }
  return null;
}

export function createAutoImConversationAgent(input: {
  userId: string;
  sourceJid: string;
  groupFolder: string;
  name: string;
}): { agentId: string; workspaceJid: string; workspaceFolder: string } | null {
  const workspace = resolveAutoImWorkspace(input.groupFolder);
  if (!workspace) {
    logger.warn(
      {
        userId: input.userId,
        sourceJid: input.sourceJid,
        groupFolder: input.groupFolder,
      },
      'Cannot create auto IM conversation agent: workspace not found',
    );
    return null;
  }

  const agentId = crypto.randomUUID();
  const now = new Date().toISOString();
  const agentName = input.name || input.sourceJid;
  createAgent({
    id: agentId,
    group_folder: workspace.folder,
    chat_jid: workspace.jid,
    name: agentName,
    prompt: '',
    status: 'idle',
    kind: 'conversation',
    created_by: input.userId,
    created_at: now,
    completed_at: null,
    result_summary: null,
    last_im_jid: input.sourceJid,
    spawned_from_jid: null,
    source_kind: 'auto_im',
    last_active_at: now,
  });
  ensureAgentDirectories(workspace.folder, agentId);
  const virtualChatJid = `${workspace.jid}#agent:${agentId}`;
  ensureChatExists(virtualChatJid);
  updateChatName(virtualChatJid, agentName);
  updateAgentLastImJid(agentId, input.sourceJid);
  broadcastAgentStatus(
    workspace.jid,
    agentId,
    'idle',
    agentName,
    '',
    undefined,
    'conversation',
  );

  logger.info(
    {
      sourceJid: input.sourceJid,
      channel: getChannelType(input.sourceJid),
      agentId,
      userId: input.userId,
    },
    'Auto-created isolated conversation agent for IM chat',
  );
  return {
    agentId,
    workspaceJid: workspace.jid,
    workspaceFolder: workspace.folder,
  };
}

/**
 * Build the onBotRemovedFromGroup callback.
 * When bot is removed from a Feishu group or the group is disbanded,
 * clear any IM binding (agent or main conversation).
 */
export function buildOnBotRemovedFromGroup(): (chatJid: string) => void {
  return (chatJid: string) => {
    const { removeImGroupRecord } = getImCallbacksHost();
    removeImGroupRecord(
      chatJid,
      'Auto-removed IM group: bot removed or group disbanded',
    );
  };
}
