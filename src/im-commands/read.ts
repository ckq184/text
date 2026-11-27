import { getAgent, getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { getChannelType } from '../im-channel.js';
import { isThreadMapCapableChat } from '../im-channel-capabilities.js';
import {
  buildBindHint,
  formatSystemStatus,
  formatWorkspaceList,
  resolveLocationInfo,
} from '../im-command-utils.js';
import { getSystemSettings } from '../runtime-config.js';
import { collectWorkspaces, findGroupNameByFolder } from './shared.js';
import type { ImCommandRuntime } from './types.js';

export function handleListCommand(chatJid: string): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const workspaces = collectWorkspaces();
  if (workspaces.length === 0) return '没有可用的工作区';

  const lookupGroup = (jid: string) =>
    getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
  const location = resolveLocationInfo(
    group,
    lookupGroup,
    getAgent,
    findGroupNameByFolder,
  );

  const currentAgentId = group.target_agent_id ?? null;
  const currentOnMain = !currentAgentId;

  // 与 handleBindCommand 同源的判定：话题群可直接绑工作区，其余聊天只能
  // 绑具体会话——提示语不得教会被策略拒绝的用法。
  const threadMapCapable =
    group.binding_mode === 'thread_map' ||
    isThreadMapCapableChat({
      channel_type: getChannelType(chatJid),
      chat_mode: group.feishu_chat_mode,
      group_message_type: group.feishu_group_message_type,
    });

  return (
    formatWorkspaceList(
      workspaces,
      location.folder,
      currentAgentId,
      currentOnMain,
    ) +
    '\n' +
    buildBindHint(threadMapCapable)
  );
}

export function handleStatusCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const lookupGroup = (jid: string) =>
    getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
  const location = resolveLocationInfo(
    group,
    lookupGroup,
    getAgent,
    findGroupNameByFolder,
  );

  const queueStatus = runtime.queue.getStatus();
  const settings = getSystemSettings();

  // Check if the current group's folder is active or queued
  const groupState = queueStatus.groups.find((g) => {
    const rg = lookupGroup(g.jid);
    return rg?.folder === location.folder;
  });
  const isActive = !!groupState?.active;
  const queuePosition =
    !isActive && queueStatus.waitingGroupJids.includes(chatJid)
      ? queueStatus.waitingGroupJids.indexOf(chatJid) + 1
      : null;

  return formatSystemStatus(
    location,
    {
      activeContainerCount: queueStatus.activeContainerCount,
      activeHostProcessCount: queueStatus.activeHostProcessCount,
      maxContainers: settings.maxConcurrentContainers,
      waitingCount: queueStatus.waitingCount,
      waitingGroupJids: queueStatus.waitingGroupJids,
    },
    isActive,
    queuePosition,
  );
}

export function handleWhereCommand(chatJid: string): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '当前 IM 未绑定工作区';

  const lookupGroup = (jid: string) =>
    getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
  const location = resolveLocationInfo(
    group,
    lookupGroup,
    getAgent,
    findGroupNameByFolder,
  );

  const lines = [`📍 当前绑定: ${location.locationLine}`];
  if (location.replyPolicy) {
    lines.push(`🔁 回复策略: ${location.replyPolicy}`);
  }
  return lines.join('\n');
}

/**
 * /allowlist 命令：查看当前群组的发言者白名单。
 */
export function handleAllowlistCommand(chatJid: string): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  const allowlist = group.sender_allowlist;
  if (allowlist === undefined || allowlist === null) {
    return '当前群组未启用白名单模式（所有人均可触发）';
  }
  if (allowlist.length === 0) {
    return `白名单模式已启用，当前无人可触发。\nOwner: ${group.owner_im_id ?? '未识别（请先向机器人发一条私信）'}`;
  }

  const ownerMark = (id: string) =>
    id === group.owner_im_id ? ' (owner)' : '';
  const lines = allowlist.map((id, i) => `${i + 1}. ${id}${ownerMark(id)}`);
  return `白名单（${allowlist.length} 人）：\n${lines.join('\n')}`;
}
