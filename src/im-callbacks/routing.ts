import { agentBuilderTurnScope } from '../agent-builder-turn-auth.js';
import { resolveNativeThreadContext } from '../channel-native-context.js';
import { resolveChannelMountTarget } from '../channel-mount-service.js';
import {
  getAgent,
  getChannelMount,
  getMessagesSince,
  getRegisteredGroup,
} from '../db.js';
import {
  activeAgentBuilderTurns,
  getLastAgentTimestamp,
  getRegisteredGroups,
} from '../host-state.js';
import { getChannelType } from '../im-channel.js';
import { logger } from '../logger.js';
import { formatMessages } from '../message-prompt.js';
import type { ChannelMessageMeta } from '../types.js';
import { grantWorkspaceMemoryTurnToCurrentRunner } from '../workspace-memory-capability.js';
import { resolveRegisteredWorkspaceJid } from './authorization.js';
import { getImCallbacksHost } from './host.js';
import {
  ensureNativeContextChannelMount,
  resolveOrCreateNativeThreadAgent,
} from './native-context.js';

/**
 * Build callback that resolves an IM chatJid to a bound target JID.
 * Supports both conversation agent binding (target_agent_id) and
 * workspace main conversation binding (target_main_jid).
 * Returns null if the chatJid has no binding configured.
 */
export function buildResolveEffectiveChatJid(): (
  chatJid: string,
  messageMeta?: ChannelMessageMeta,
) => {
  effectiveJid: string;
  agentId: string | null;
  sourceJid?: string;
} | null {
  return (chatJid: string, messageMeta) => {
    let group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
    if (!group) {
      logger.debug({ chatJid }, 'resolveEffectiveChatJid: group not found');
      return null;
    }

    const channelType = getChannelType(chatJid);
    const nativeThread =
      channelType === 'feishu' && messageMeta?.nativeContextType !== 'thread'
        ? null
        : resolveNativeThreadContext(messageMeta);
    const nativeThreadDetected =
      !!nativeThread && messageMeta?.nativeContextType === 'thread';
    if (nativeThreadDetected) {
      const upgraded = ensureNativeContextChannelMount(chatJid, group);
      if (!upgraded) return null;
      group = upgraded;
    }

    const mount = getChannelMount(chatJid);
    if (mount) {
      const mountedTarget = resolveChannelMountTarget(mount, {
        getAgent,
        getRegisteredGroup: (jid) =>
          getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
      });
      if (mountedTarget.status === 'stale') {
        logger.warn(
          {
            chatJid,
            reason: mountedTarget.reason,
            sessionId: mountedTarget.sessionId,
            workspaceJid: mountedTarget.workspaceJid,
          },
          'resolveEffectiveChatJid: stale channel_mounts row, message will not route',
        );
        return null;
      }
      if (mountedTarget.workspaceMismatch) {
        logger.warn(
          { chatJid, ...mountedTarget.workspaceMismatch },
          'resolveEffectiveChatJid: channel_mounts workspace differs from session owner, using session owner workspace',
        );
      }
      if (mountedTarget.agentId) {
        return {
          effectiveJid: mountedTarget.effectiveJid,
          agentId: mountedTarget.agentId,
        };
      }

      if (mount.routing_mode === 'thread_map' && nativeThread) {
        return resolveOrCreateNativeThreadAgent(
          chatJid,
          mountedTarget.workspaceJid,
          mountedTarget.workspace,
          group,
          nativeThread,
        );
      }

      return { effectiveJid: mountedTarget.effectiveJid, agentId: null };
    }

    // Agent binding takes priority
    if (group.target_agent_id) {
      const agent = getAgent(group.target_agent_id);
      if (!agent) {
        logger.warn(
          { chatJid, targetAgentId: group.target_agent_id },
          'resolveEffectiveChatJid: agent not found for target_agent_id',
        );
        return null;
      }
      // Use the agent's actual chat_jid (the workspace's registered JID) as the
      // base for the virtual JID.  Previously we constructed web:${folder} which
      // doesn't match any registered group for non-main workspaces (folder ≠ JID).
      const effectiveJid = `${agent.chat_jid}#agent:${group.target_agent_id}`;
      return { effectiveJid, agentId: group.target_agent_id };
    }

    if (
      group.binding_mode === 'thread_map' &&
      group.target_main_jid &&
      nativeThread
    ) {
      const workspaceJid = resolveRegisteredWorkspaceJid(group.target_main_jid);
      if (!workspaceJid) {
        logger.warn(
          { chatJid, targetMainJid: group.target_main_jid },
          'thread_map resolveWorkspaceJid returned null — stale target_main_jid',
        );
        return null;
      }
      const workspace =
        getRegisteredGroups()[workspaceJid] ?? getRegisteredGroup(workspaceJid);
      if (!workspace) return null;

      return resolveOrCreateNativeThreadAgent(
        chatJid,
        workspaceJid,
        workspace,
        group,
        nativeThread,
      );
    }

    // Main conversation binding
    if (group.target_main_jid) {
      const effectiveJid = resolveRegisteredWorkspaceJid(group.target_main_jid);
      if (!effectiveJid) {
        logger.warn(
          { chatJid, targetMainJid: group.target_main_jid },
          'resolveWorkspaceJid returned null — target_main_jid is stale or missing, message will not route to workspace',
        );
        return null;
      }
      return { effectiveJid, agentId: null };
    }

    logger.debug(
      {
        chatJid,
        targetAgentId: group.target_agent_id,
        targetMainJid: group.target_main_jid,
      },
      'resolveEffectiveChatJid: no binding found',
    );
    return null;
  };
}

/**
 * Build callback that triggers processAgentConversation when an IM message is routed to an agent.
 */
export function buildOnAgentMessage(): (
  baseChatJid: string,
  agentId: string,
) => void {
  return (baseChatJid: string, agentId: string) => {
    const {
      shuttingDown,
      queue,
      processAgentConversation,
      invokeActiveRouteAdmission,
      advanceNextPullCursorOnly,
      createIpcDeliveryTarget,
      collectPersistedReferencedMessageIds,
      collectMessageImages,
      activeAgentAdmissionHooks,
      emptyCursor: EMPTY_CURSOR,
    } = getImCallbacksHost();
    // The IM sockets deliberately remain connected while graceful shutdown
    // drains/stops Agent loops and finalizes their cards. Reject new intake at
    // this boundary so the live connection cannot enqueue a fresh run during
    // that drain window.
    if (shuttingDown()) return;
    const group =
      getRegisteredGroups()[baseChatJid] ?? getRegisteredGroup(baseChatJid);
    if (!group) {
      logger.warn({ baseChatJid, agentId });
      return;
    }

    // Use the agent's actual chat_jid (the workspace's registered JID) as the
    // base.  Previously we used web:${folder} which doesn't match any registered
    // group for non-main workspaces (their JID is web:{uuid}, not web:{folder}).
    const agent = getAgent(agentId);
    const homeChatJid = agent?.chat_jid || `web:${group.folder}`;
    const virtualChatJid = `${homeChatJid}#agent:${agentId}`;

    // Fetch pending messages
    const sinceCursor = getLastAgentTimestamp()[virtualChatJid] || EMPTY_CURSOR;
    const missedMessages = getMessagesSince(virtualChatJid, sinceCursor);

    // IM messages must force-restart the agent process so reply routing
    // (replySourceImJid) is recalculated from the latest batch.  This mirrors
    // the home-folder force-restart for the main conversation.
    const lastSourceJid = missedMessages[missedMessages.length - 1]?.source_jid;
    const isImSource =
      !!lastSourceJid && getChannelType(lastSourceJid) !== null;

    if (isImSource) {
      // Force close running process then enqueue fresh start.
      // Use a stable taskId so rapid-fire IM messages deduplicate into a
      // single queued restart instead of N separate restarts.
      logger.info({ virtualChatJid, taskId: `agent-im-restart:${agentId}` });
      queue.closeStdin(virtualChatJid);
      const taskId = `agent-im-restart:${agentId}`;
      logger.debug(
        { virtualChatJid, taskId },
        'Agent IM restart: closing stdin and enqueuing task',
      );
      queue.enqueueTask(virtualChatJid, taskId, async () => {
        logger.debug(
          { homeChatJid, agentId },
          'Agent IM restart: starting processAgentConversation',
        );
        logger.info(
          { homeChatJid, agentId, taskId },
          'sub-agent task IPC received',
        );
        try {
          return await processAgentConversation(homeChatJid, agentId);
        } catch (err) {
          logger.error(
            { err, homeChatJid, agentId },
            'Agent IM restart: processAgentConversation failed',
          );
        }
      });
    } else {
      // Web-origin: try to pipe into running agent process
      logger.debug(
        {
          virtualChatJid,
          missedMessages: missedMessages.length,
          isImSource,
        },
        'Web-origin missed messages: attempting to pipe into running agent',
      );
      const knownReferencedMessageIds = collectPersistedReferencedMessageIds(
        virtualChatJid,
        missedMessages,
      );
      const formatted =
        missedMessages.length > 0
          ? formatMessages(missedMessages, {
              knownMessageIds: knownReferencedMessageIds,
            })
          : '';
      const images = collectMessageImages(virtualChatJid, missedMessages, {
        knownMessageIds: knownReferencedMessageIds,
      });
      const imagesForAgent = images.length > 0 ? images : undefined;

      const lastAgentSourceJid =
        missedMessages[missedMessages.length - 1]?.source_jid || virtualChatJid;
      const deliveryTarget = createIpcDeliveryTarget(
        virtualChatJid,
        missedMessages,
      );
      const sendResult = formatted
        ? queue.sendMessage(
            virtualChatJid,
            formatted,
            imagesForAgent,
            (receipt) => {
              // 用户消息注入成功 → 挂起中的 agent 卡先定稿轮换
              activeAgentAdmissionHooks.get(virtualChatJid)?.(
                lastAgentSourceJid,
                receipt?.deliveryId,
              );
              if (receipt) {
                activeAgentBuilderTurns.enqueueBatch(
                  agentBuilderTurnScope(
                    agent?.group_folder ?? group.folder,
                    agentId,
                  ),
                  (receipt.coveredCursors ?? [receipt.cursor]).map(
                    (cursor) => ({
                      chatJid: receipt.chatJid,
                      messageId: cursor.id,
                      runtimeTurnId: receipt.deliveryId,
                      scheduledTaskId: null,
                    }),
                  ),
                );
                grantWorkspaceMemoryTurnToCurrentRunner(
                  {
                    groupFolder: agent?.group_folder ?? group.folder,
                    agentId,
                    taskRunId: null,
                  },
                  receipt.deliveryId,
                );
              }
            },
            lastAgentSourceJid,
            undefined,
            deliveryTarget,
            undefined,
            (receipt) =>
              invokeActiveRouteAdmission(
                agent?.group_folder ?? group.folder,
                lastAgentSourceJid,
                receipt,
                agentId,
              ),
          )
        : 'no_active';
      if (sendResult === 'sent' && deliveryTarget) {
        advanceNextPullCursorOnly(virtualChatJid, deliveryTarget.cursor);
      }
      if (sendResult === 'no_active') {
        const taskId = `agent-conv:${agentId}:${Date.now()}`;
        queue.enqueueTask(virtualChatJid, taskId, async () => {
          return processAgentConversation(homeChatJid, agentId);
        });
      }
    }
    logger.info(
      {
        baseChatJid,
        homeChatJid,
        agentId,
        messageCount: missedMessages.length,
      },
      'IM message triggered agent conversation processing',
    );
  };
}
