import crypto from 'crypto';

import { executeSessionReset } from '../commands.js';
import {
  buildSessionMountUpdate,
  buildWorkspaceMountUpdate,
} from '../channel-mount-service.js';
import { isDockerAvailable } from '../config.js';
import {
  ensureChatExists,
  getActiveAccount,
  getAgent,
  getRegisteredGroup,
  setRegisteredGroup,
  updateChatName,
} from '../db.js';
import { getRegisteredGroups, getSessions } from '../host-state.js';
import { getChannelType } from '../im-channel.js';
import { isThreadMapCapableChat } from '../im-channel-capabilities.js';
import { resolveBoundChatTarget } from '../im-command-utils.js';
import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';
import { broadcastNewMessage } from '../web.js';
import { findGroupNameByFolder, resolveBindingTarget } from './shared.js';
import type { ImCommandRuntime } from './types.js';

export async function handleClearCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
): Promise<string> {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前工作区';

  const target = resolveBoundChatTarget(
    chatJid,
    group,
    (jid) => getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
    getAgent,
    findGroupNameByFolder,
    runtime.resolveRegisteredWorkspaceJid,
  );
  if (!target) return '当前绑定目标不存在，请先重新绑定工作区或会话。';

  try {
    await executeSessionReset(
      target.baseChatJid,
      target.folder,
      {
        queue: runtime.queue,
        sessions: getSessions(),
        broadcast: broadcastNewMessage,
        setLastAgentTimestamp: runtime.setCursors,
      },
      target.agentId ?? undefined,
    );
    return '已清除对话上下文 ✓';
  } catch (err) {
    logger.error(
      {
        chatJid,
        targetChatJid: target.targetChatJid,
        targetFolder: target.folder,
        agentId: target.agentId,
        err,
      },
      'handleCommand /clear failed',
    );
    return '清除上下文失败，请稍后重试';
  }
}

export function handleUnbindCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  if (!runtime.unbindImGroup(chatJid, 'IM slash command restore default')) {
    return '无法恢复 Bot 默认工作区，已保留当前绑定。请检查渠道账号的默认工作区设置。';
  }
  return '已恢复 Bot 默认工作区。';
}

export function handleBindCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
  rawSpec: string,
): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  if (!rawSpec)
    return '用法: /bind <workspace> 或 /bind <workspace>/<会话短ID>';

  const resolved = resolveBindingTarget(rawSpec);
  if (!resolved) {
    return '未找到目标。先用 /list 查看工作区和会话短 ID，再执行 /bind <workspace>/<会话短ID>';
  }

  const channelType = getChannelType(chatJid);
  const threadMapCapable =
    group.binding_mode === 'thread_map' ||
    isThreadMapCapableChat({
      channel_type: channelType,
      chat_mode: group.feishu_chat_mode,
      group_message_type: group.feishu_group_message_type,
    });
  if (threadMapCapable && resolved.target_agent_id) {
    return '飞书话题群只能绑定工作区，不能绑定单个会话。请使用 /bind <workspace>。';
  }
  if (!threadMapCapable && resolved.target_main_jid) {
    return '普通群和私聊只能绑定具体会话。请使用 /bind <workspace>/<会话短ID>。';
  }

  const updated: RegisteredGroup = resolved.target_agent_id
    ? buildSessionMountUpdate(group, resolved.target_agent_id, {
        replyPolicy: 'source_only',
      })
    : buildWorkspaceMountUpdate(
        group,
        resolved.target_main_jid!,
        'thread_map',
        { replyPolicy: 'source_only' },
      );
  setRegisteredGroup(chatJid, updated);
  getRegisteredGroups()[chatJid] = updated;
  if (updated.binding_mode === 'thread_map') {
    runtime.markThreadMapWorkspace(updated.target_main_jid);
  }
  runtime.resetImFailureCounters(chatJid);
  return `已切换到 ${resolved.display}\n🔁 回复策略: source_only`;
}

export async function handleNewCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
  rawName: string,
): Promise<string> {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';
  const userId = group.created_by;
  if (!userId) return '无法确定当前聊天所属用户';

  const name = rawName.trim();
  if (!name) return '用法: /new <工作区名称>';
  if (name.length > 50) return '名称过长（最多 50 字符）';

  // Create a new workspace (same pattern as routes/groups.ts POST)
  const newJid = `web:${crypto.randomUUID()}`;
  const folder = `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();

  const newGroup: RegisteredGroup = {
    name,
    folder,
    added_at: now,
    executionMode:
      runtime.isAdminHostOnlyPolicyActive() ||
      (getActiveAccount() && !(await isDockerAvailable()))
        ? 'host'
        : 'container',
    created_by: userId,
  };

  // Register the workspace
  runtime.registerGroup(newJid, newGroup);
  ensureChatExists(newJid);
  updateChatName(newJid, name);
  const threadMapCapable = isThreadMapCapableChat({
    channel_type: getChannelType(chatJid),
    chat_mode: group.feishu_chat_mode,
    group_message_type: group.feishu_group_message_type,
  });
  let updated: RegisteredGroup;
  let targetLabel: string;
  if (threadMapCapable) {
    updated = buildWorkspaceMountUpdate(group, newJid, 'thread_map', {
      replyPolicy: 'source_only',
    });
    runtime.markThreadMapWorkspace(newJid);
    targetLabel = '工作区';
  } else {
    const created = runtime.createAutoImConversationAgent({
      userId,
      sourceJid: chatJid,
      groupFolder: folder,
      name: group.name || '默认会话',
    });
    if (!created) return `工作区「${name}」已创建，但自动创建绑定会话失败。`;
    updated = buildSessionMountUpdate(group, created.agentId, {
      replyPolicy: 'source_only',
    });
    targetLabel = `会话「${group.name || '默认会话'}」`;
  }
  setRegisteredGroup(chatJid, updated);
  getRegisteredGroups()[chatJid] = updated;
  runtime.resetImFailureCounters(chatJid);

  return `工作区「${name}」已创建，并绑定到${targetLabel}\n📁 ${folder}\n🔁 回复策略: source_only\n\n发送 /unbind 可解除绑定`;
}
