import crypto from 'crypto';

import {
  createAgent,
  ensureChatExists,
  getAgent,
  getHomeGroup,
  getJidsByFolder,
  getRegisteredGroup,
  getUserById,
  storeMessageDirect,
  updateChatName,
} from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { resolveBoundChatTarget } from '../im-command-utils.js';
import { logger } from '../logger.js';
import type { RegisteredGroup, SubAgent } from '../types.js';
import { ensureAgentDirectories, stripVirtualJidSuffix } from '../utils.js';
import { broadcastAgentStatus, broadcastNewMessage } from '../web.js';
import { findGroupNameByFolder } from './shared.js';
import type { ImCommandRuntime } from './types.js';

// ─── /sw & /spawn: parallel task spawning ────────────────────────

interface SpawnWorkspace {
  homeChatJid: string;
  homeGroup: RegisteredGroup;
  effectiveGroup: RegisteredGroup;
}

/**
 * Resolve the workspace for a /spawn command.
 * Returns a SpawnWorkspace on success, or an error message string on failure.
 */
function resolveSpawnWorkspace(
  runtime: ImCommandRuntime,
  baseJid: string,
  group: RegisteredGroup,
): SpawnWorkspace | string {
  let homeChatJid: string;
  let homeGroup: RegisteredGroup;

  if (group.target_main_jid || group.target_agent_id) {
    const target = resolveBoundChatTarget(
      baseJid,
      group,
      (jid) => getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
      getAgent,
      findGroupNameByFolder,
      runtime.resolveRegisteredWorkspaceJid,
    );
    if (!target) {
      return group.target_agent_id
        ? '绑定会话所属的工作区不存在'
        : '绑定的工作区不存在';
    }
    const targetGroup =
      getRegisteredGroups()[target.baseChatJid] ??
      getRegisteredGroup(target.baseChatJid);
    if (!targetGroup) {
      return group.target_agent_id
        ? '绑定会话所属的工作区不存在'
        : '绑定的工作区不存在';
    }
    homeChatJid = target.baseChatJid;
    homeGroup = targetGroup;
  } else if (baseJid.startsWith('web:')) {
    homeChatJid = baseJid;
    homeGroup = group;
  } else {
    // IM group not bound — use the user's home workspace
    const userHome = getHomeGroup();
    if (!userHome) return '未找到用户主工作区';
    homeChatJid = `web:${userHome.folder}`;
    // Lookup the RegisteredGroup object — prefer the web: JID, fall back to any JID for this folder
    const homeJids = getJidsByFolder(userHome.folder);
    const webJid = homeJids.find((j) => j.startsWith('web:')) ?? homeJids[0];
    const resolvedHome = webJid
      ? (getRegisteredGroups()[webJid] ?? getRegisteredGroup(webJid))
      : undefined;
    if (!resolvedHome) return '未找到用户主工作区';
    homeGroup = resolvedHome;
  }

  const { effectiveGroup } = runtime.resolveEffectiveGroup(homeGroup);
  return { homeChatJid, homeGroup, effectiveGroup };
}

export async function handleSpawnCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
  rawMessage: string,
  sourceImJid?: string,
): Promise<string> {
  const message = rawMessage.trim();
  if (!message) return '用法: /sw <任务描述>\n在当前工作区创建并行任务';

  const baseJid = stripVirtualJidSuffix(chatJid);
  const group = getRegisteredGroups()[baseJid] ?? getRegisteredGroup(baseJid);
  if (!group) return '未找到当前工作区';
  const userId = group.created_by;
  if (!userId) return '无法确定当前聊天所属用户';

  const resolved = resolveSpawnWorkspace(runtime, baseJid, group);
  if (typeof resolved === 'string') return resolved;
  const { homeChatJid, effectiveGroup } = resolved;

  // 3. Determine the spawned_from_jid (where to inject results back)
  //    For IM: resolve to the effective web JID so results enter the web message stream
  //    For Web: use the chatJid directly (may include #agent: for agent-scoped spawn)
  const spawnedFromJid = sourceImJid ? homeChatJid : chatJid;

  const now = new Date().toISOString();
  const agentId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const user = getUserById(userId);
  const senderName = user?.display_name || user?.username || userId;
  const truncatedName =
    message.length > 30 ? message.slice(0, 30) + '…' : message;
  const agentName = `⚡ ${truncatedName}`;

  // Create agent record
  const newAgent: SubAgent = {
    id: agentId,
    group_folder: effectiveGroup.folder,
    chat_jid: homeChatJid,
    name: agentName,
    prompt: '',
    status: 'idle',
    kind: 'spawn',
    created_by: userId,
    created_at: now,
    completed_at: null,
    result_summary: null,
    last_im_jid: sourceImJid ?? null,
    spawned_from_jid: spawnedFromJid,
  };
  createAgent(newAgent);

  // Create IPC + session directories
  ensureAgentDirectories(effectiveGroup.folder, agentId);

  // Create virtual chat + store user's message in it
  const virtualChatJid = `${homeChatJid}#agent:${agentId}`;
  ensureChatExists(virtualChatJid);
  updateChatName(virtualChatJid, agentName);
  storeMessageDirect(
    messageId,
    virtualChatJid,
    userId,
    senderName,
    message,
    now,
    false,
    sourceImJid ? { sourceJid: sourceImJid } : undefined,
  );
  broadcastNewMessage(virtualChatJid, {
    id: messageId,
    chat_jid: virtualChatJid,
    sender: userId,
    sender_name: senderName,
    content: message,
    timestamp: now,
    is_from_me: false,
  });

  broadcastAgentStatus(
    homeChatJid,
    agentId,
    'idle',
    agentName,
    '',
    undefined,
    'spawn',
  );

  // For IM-originated /sw, mirror the command into homeChatJid so Web chat
  // shows what was requested. Web path handles this in web.ts instead.
  if (sourceImJid) {
    ensureChatExists(homeChatJid);
    // source_kind='user_command' prevents the polling loop from picking it up.
    const cmdId = crypto.randomUUID();
    storeMessageDirect(
      cmdId,
      homeChatJid,
      userId,
      senderName,
      `/sw ${message}`,
      now,
      false,
      {
        meta: { sourceKind: 'user_command' },
      },
    );
    broadcastNewMessage(homeChatJid, {
      id: cmdId,
      chat_jid: homeChatJid,
      sender: userId,
      sender_name: senderName,
      content: `/sw ${message}`,
      timestamp: now,
      is_from_me: false,
    });
  }

  // Enqueue task to start the agent
  const taskId = `spawn:${agentId}:${Date.now()}`;
  runtime.queue.enqueueTask(virtualChatJid, taskId, async () => {
    return runtime.processAgentConversation(homeChatJid, agentId);
  });

  logger.info(
    {
      chatJid,
      homeChatJid,
      agentId,
      userId,
      sourceImJid,
      folder: effectiveGroup.folder,
    },
    '/spawn command: agent created and enqueued',
  );

  const shortId = agentId.slice(0, 4);
  return `⚡ 并行任务已启动 [${shortId}]: ${truncatedName}`;
}
