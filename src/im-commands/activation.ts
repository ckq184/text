import { getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import type { RegisteredGroup } from '../types.js';
import type { ImCommandRuntime } from './types.js';

export function handleRequireMentionCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
  rawArgs: string,
  senderImId?: string,
): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  // owner_im_id 已存在时，无论 activation_mode 是什么，非 owner 都不能改 activation_mode：
  // 否则任意成员可以 /require_mention false 把群从 auto/when_mentioned/owner_mentioned 翻成
  // always，相当于聊天提权。owner_im_id 未设置时仍放行（bootstrap path）。
  if (group.owner_im_id) {
    if (!senderImId || senderImId !== group.owner_im_id) {
      return '⚠️ 只有工作区 owner 才能修改此设置';
    }
  }

  const action = rawArgs.trim().toLowerCase();
  if (group.feishu_chat_mode === 'p2p') {
    return '飞书私聊始终直接响应，不支持 @ 激活模式。';
  }
  if (action === 'true') {
    // 如果当前是 owner_mentioned 模式，切换为 when_mentioned 但保留 owner
    // 注意：不清空 owner_im_id —— owner 是工作区认领标识，非 owner 通过
    // 切换 activation_mode 不应该获得清掉 owner、再 /owner_mention 自我夺权的能力。
    if (group.activation_mode === 'owner_mentioned') {
      const updated: RegisteredGroup = {
        ...group,
        require_mention: true,
        activation_mode: 'when_mentioned',
      };
      if (!runtime.persistActivationAwareGroupUpdate(chatJid, group, updated)) {
        return '需要 @ 模式会为每个话题创建独立会话，请先把当前聊天绑定到工作区。';
      }
      return '已从「仅 owner 响应」切换为「需要 @机器人」模式，所有人 @机器人 均可触发';
    }
    const updated: RegisteredGroup = { ...group, require_mention: true };
    if (!runtime.persistActivationAwareGroupUpdate(chatJid, group, updated)) {
      return '需要 @ 模式会为每个话题创建独立会话，请先把当前聊天绑定到工作区。';
    }
    return '已开启：群聊中需要 @机器人 才会响应';
  } else if (action === 'false') {
    // 关闭 require_mention 时退出 owner_mentioned 模式，但保留 owner_im_id：
    // owner 身份是工作区的安全锚点（owner-required 命令依据它鉴权），不能因为
    // 切换激活策略就被任意人通过 /require_mention false 重置。
    const updated: RegisteredGroup = {
      ...group,
      require_mention: false,
      activation_mode: 'always',
    };
    runtime.persistActivationAwareGroupUpdate(chatJid, group, updated);
    return '已关闭：群聊中所有消息都会响应，无需 @机器人';
  } else if (!action) {
    const current = group.require_mention === true;
    return `当前 require_mention: ${current}\n\n用法:\n/require_mention true — 需要 @机器人\n/require_mention false — 全量响应`;
  }
  return '用法: /require_mention true|false';
}
