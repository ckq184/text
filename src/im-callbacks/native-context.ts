import crypto from 'crypto';

import {
  buildNativeThreadRouteJid,
  type NativeThreadContext,
} from '../channel-native-context.js';
import {
  buildWorkspaceMountUpdate,
  upgradeNativeContextChannelMount,
} from '../channel-mount-service.js';
import {
  createAgent,
  ensureChatExists,
  getAgent,
  getImContextBinding,
  getImContextBindingByRootMessageId,
  getRegisteredGroup,
  setRegisteredGroup,
  touchImContextBindingActivity,
  updateAgentContextInfo,
  updateAgentLastImJid,
  updateChatName,
  upsertImContextBinding,
} from '../db.js';
import {
  requiresMention as feishuRequiresMention,
  resolveFeishuConversationPlan,
  type ActiveFeishuContext,
  type FeishuConversationPlan,
} from '../feishu-conversation-policy.js';
import { getRegisteredGroups } from '../host-state.js';
import { getChannelType } from '../im-channel.js';
import { logger } from '../logger.js';
import type {
  ChannelMessageMeta,
  RegisteredGroup,
  SubAgent,
} from '../types.js';
import { ensureAgentDirectories } from '../utils.js';
import { broadcastAgentStatus } from '../web.js';
import { resolveRegisteredWorkspaceJid } from './authorization.js';
import { getImCallbacksHost } from './host.js';

/**
 * Resolve or create a conversation session for a provider-native thread.
 * Creates the agent + binding on first message; updates activity on subsequent messages.
 * Side effects: DB writes, WS broadcasts, directory creation.
 */
export function resolveOrCreateNativeThreadAgent(
  chatJid: string,
  workspaceJid: string,
  workspace: RegisteredGroup,
  group: RegisteredGroup,
  nativeContext: NativeThreadContext,
): { effectiveJid: string; agentId: string; sourceJid: string } {
  const now = new Date().toISOString();
  const threadId = nativeContext.contextId;
  const rootMessageId = nativeContext.rootMessageId;
  const routeJid = buildNativeThreadRouteJid(chatJid, threadId, rootMessageId);
  const nextTitle = nativeContext.title;
  let binding = getImContextBinding(chatJid, 'thread', threadId);
  let agent =
    binding?.agent_id != null ? getAgent(binding.agent_id) : undefined;

  if (!binding || !agent || agent.chat_jid !== workspaceJid) {
    const agentId = crypto.randomUUID();
    const agentName = binding?.title || nextTitle;
    const newAgent: SubAgent = {
      id: agentId,
      group_folder: workspace.folder,
      chat_jid: workspaceJid,
      name: agentName,
      prompt: '',
      status: 'idle',
      kind: 'conversation',
      created_by: workspace.created_by || group.created_by || null,
      created_at: now,
      completed_at: null,
      result_summary: null,
      last_im_jid: routeJid,
      spawned_from_jid: null,
      source_kind: 'native_thread',
      thread_id: threadId,
      root_message_id: rootMessageId,
      title_source: 'native_root',
      last_active_at: now,
    };
    createAgent(newAgent);
    ensureAgentDirectories(workspace.folder, agentId);
    const virtualChatJid = `${workspaceJid}#agent:${agentId}`;
    ensureChatExists(virtualChatJid);
    updateChatName(virtualChatJid, agentName);
    updateAgentLastImJid(agentId, routeJid);
    broadcastAgentStatus(
      workspaceJid,
      agentId,
      'idle',
      agentName,
      '',
      undefined,
      'conversation',
    );
    binding = {
      source_jid: chatJid,
      context_type: 'thread',
      context_id: threadId,
      workspace_jid: workspaceJid,
      agent_id: agentId,
      root_message_id: rootMessageId,
      title: agentName,
      last_active_at: now,
      created_at: now,
      updated_at: now,
    };
    upsertImContextBinding(binding);
    agent = newAgent;
  }

  const resolvedTitle = binding.title || nextTitle;
  // Skip redundant writes for steady-state messages (only update timestamps)
  const titleChanged = resolvedTitle !== binding.title;
  const rootChanged = rootMessageId !== binding.root_message_id;
  if (titleChanged || rootChanged) {
    upsertImContextBinding({
      ...binding,
      root_message_id: rootMessageId,
      title: resolvedTitle,
      last_active_at: now,
      updated_at: now,
    });
    updateAgentContextInfo(binding.agent_id, {
      name: resolvedTitle,
      last_active_at: now,
      ...(rootChanged ? { root_message_id: rootMessageId } : {}),
    });
    updateChatName(`${workspaceJid}#agent:${binding.agent_id}`, resolvedTitle);
  } else {
    // Lightweight: only touch activity timestamps
    touchImContextBindingActivity(chatJid, 'thread', threadId, now);
    updateAgentContextInfo(binding.agent_id, { last_active_at: now });
  }
  updateAgentLastImJid(binding.agent_id, routeJid);
  return {
    effectiveJid: `${workspaceJid}#agent:${binding.agent_id}`,
    agentId: binding.agent_id,
    sourceJid: routeJid,
  };
}

function isUsableFeishuContextBinding(
  binding: ReturnType<typeof getImContextBinding>,
  expectedWorkspaceJid: string | null,
): binding is NonNullable<typeof binding> {
  if (!binding || !expectedWorkspaceJid) return false;
  const agent = getAgent(binding.agent_id);
  return (
    binding.workspace_jid === expectedWorkspaceJid &&
    agent?.chat_jid === expectedWorkspaceJid
  );
}

function findActiveFeishuContext(
  chatJid: string,
  group: RegisteredGroup,
  messageMeta: ChannelMessageMeta,
): ActiveFeishuContext | undefined {
  const expectedWorkspaceJid = group.target_main_jid
    ? resolveRegisteredWorkspaceJid(group.target_main_jid)
    : null;
  if (!expectedWorkspaceJid) return undefined;

  const candidateIds = Array.from(
    new Set(
      [messageMeta.contextId, messageMeta.threadId, messageMeta.rootId].filter(
        (value): value is string => !!value,
      ),
    ),
  );
  for (const contextId of candidateIds) {
    const binding = getImContextBinding(chatJid, 'thread', contextId);
    if (isUsableFeishuContextBinding(binding, expectedWorkspaceJid)) {
      return {
        contextId: binding.context_id,
        rootMessageId:
          binding.root_message_id || messageMeta.rootId || contextId,
      };
    }
  }

  if (messageMeta.rootId) {
    const binding = getImContextBindingByRootMessageId(
      chatJid,
      'thread',
      messageMeta.rootId,
    );
    if (isUsableFeishuContextBinding(binding, expectedWorkspaceJid)) {
      return {
        contextId: binding.context_id,
        rootMessageId: binding.root_message_id || messageMeta.rootId,
      };
    }
  }
  return undefined;
}

/**
 * Context-aware Feishu activation plan used before mention gating. Reading an
 * existing binding is side-effect free; a new conversation agent is only
 * created later, after the gate has accepted the message.
 */
export function resolveFeishuConversationPlanForMessage(
  chatJid: string,
  messageMeta: ChannelMessageMeta,
): FeishuConversationPlan {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  const chatMode =
    group?.feishu_chat_mode === 'topic' ||
    group?.feishu_group_message_type === 'thread'
      ? 'topic'
      : (group?.feishu_chat_mode ??
        (messageMeta.chatType === 'p2p' ? 'p2p' : 'group'));
  const activationMode = group?.activation_mode ?? 'auto';
  const mentionRequired = feishuRequiresMention(
    activationMode,
    group?.require_mention,
  );
  const activeContext =
    group && (chatMode === 'topic' || mentionRequired)
      ? findActiveFeishuContext(chatJid, group, messageMeta)
      : undefined;

  return resolveFeishuConversationPlan({
    chatType: messageMeta.chatType,
    chatMode,
    activationMode,
    requireMention: group?.require_mention,
    mentionedBot: messageMeta.mentionedBot === true,
    messageId: messageMeta.messageId || '',
    threadId: messageMeta.threadId,
    rootId: messageMeta.rootId,
    activeContext,
  });
}

export function ensureNativeContextChannelMount(
  chatJid: string,
  group: RegisteredGroup,
): RegisteredGroup | null {
  const { markThreadMapWorkspace } = getImCallbacksHost();
  // A Feishu ordinary group in mention mode uses thread_map for isolated
  // sessions, but it is not itself a native topic container. Do not persist a
  // false capability marker merely because one message opened a topic.
  const persistNativeCapability =
    getChannelType(chatJid) !== 'feishu' ||
    group.feishu_chat_mode === 'topic' ||
    group.feishu_group_message_type === 'thread';
  let routableGroup = group;
  if (
    !persistNativeCapability &&
    group.target_agent_id &&
    getChannelType(chatJid) === 'feishu'
  ) {
    // Compatibility migration for configurations created before mention mode
    // meant "one session per activated topic". A fixed session cannot hold
    // multiple topic sessions, so promote it to that session's workspace on
    // the first accepted mention instead of silently dropping the message.
    const previousSession = getAgent(group.target_agent_id);
    const workspaceJid = previousSession?.chat_jid;
    if (workspaceJid && getRegisteredGroup(workspaceJid)) {
      routableGroup = buildWorkspaceMountUpdate(
        group,
        workspaceJid,
        'thread_map',
        {
          activationMode: group.activation_mode,
          ownerImId: group.owner_im_id ?? null,
        },
      );
      setRegisteredGroup(chatJid, routableGroup);
      getRegisteredGroups()[chatJid] = routableGroup;
      logger.info(
        { chatJid, previousSessionId: group.target_agent_id, workspaceJid },
        'Promoted legacy fixed-session Feishu mention binding to workspace thread map',
      );
    }
  }
  const detectedGroup: RegisteredGroup = persistNativeCapability
    ? { ...routableGroup, native_context_type: 'thread' }
    : routableGroup;
  const upgrade = upgradeNativeContextChannelMount(chatJid, detectedGroup);
  if (upgrade.status === 'conflict') {
    // Persist capability detection for diagnostics/UI while retaining the
    // prior binding. Returning null is the fail-closed routing signal.
    setRegisteredGroup(chatJid, detectedGroup);
    getRegisteredGroups()[chatJid] = detectedGroup;
    logger.error(
      {
        chatJid,
        reason: upgrade.reason,
        conflictingJid:
          'conflictingJid' in upgrade ? upgrade.conflictingJid : undefined,
      },
      'Native-context channel mount upgrade rejected; dropping message',
    );
    return null;
  }

  let updated = upgrade.updated;
  if (
    persistNativeCapability &&
    ((upgrade.status === 'unchanged' &&
      group.native_context_type !== 'thread') ||
      updated.native_context_type !== 'thread')
  ) {
    updated = { ...updated, native_context_type: 'thread' };
    setRegisteredGroup(chatJid, updated);
  }
  getRegisteredGroups()[chatJid] = updated;
  markThreadMapWorkspace(updated.target_main_jid);
  return updated;
}

export function buildOnNativeContextDetected(): (
  chatJid: string,
  contextType: 'thread',
) => boolean {
  return (chatJid, contextType) => {
    if (contextType !== 'thread') return false;
    const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
    if (!group) return false;
    return ensureNativeContextChannelMount(chatJid, group) !== null;
  };
}
