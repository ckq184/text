import { loadChannelAccountSecret } from '../channel-account-secrets.js';
import { parseChannelAddress } from '../channel-address.js';
import {
  addToAllowlist,
  claimOwner,
  claimOwnerFromMention,
  persistGroupUpdate,
  releaseOwner,
  removeFromAllowlist,
} from '../group-owner.js';
import {
  getChannelAccount,
  getLegacyChannelAccount,
  getRegisteredGroup,
} from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';

/**
 * Read the owner open_id from a Feishu channel account secret. A damaged
 * secret must not break /allow or inbound admission; the old per-user config
 * reader swallowed read/decrypt errors the same way.
 */
export function readChannelAccountOwnerOpenId(
  accountId: string | null | undefined,
): string | undefined {
  if (!accountId) return undefined;
  const account = getChannelAccount(accountId);
  if (!account || account.provider !== 'feishu') return undefined;
  try {
    return loadChannelAccountSecret(account.secret_ref)?.ownerOpenId;
  } catch (err) {
    logger.warn(
      { err, accountId },
      'Failed to read channel account owner open_id',
    );
    return undefined;
  }
}

/**
 * Resolve the Feishu owner open_id recorded on the channel account that owns
 * this chat. Historical unscoped groups fall back to the legacy default
 * Feishu account.
 */
function resolveFeishuOwnerOpenIdForGroup(
  chatJid: string,
  group: RegisteredGroup,
): string | undefined {
  const accountId =
    group.channel_account_id ??
    parseChannelAddress(chatJid)?.channelAccountId ??
    getLegacyChannelAccount('feishu')?.id;
  return readChannelAccountOwnerOpenId(accountId);
}

/**
 * /owner_mention 命令：将当前发送者认领为群组 owner（owner-only 命令的鉴权锚点）。
 * 仅写入 owner_im_id，不修改 activation_mode —— 群组的激活策略（auto / always /
 * when_mentioned / owner_mentioned）保持不变。
 * 已有 owner 时（任意 activation_mode），只有当前 owner 本人可幂等地重发，
 * 其他人会被拒绝以防夺权。
 */
export function handleOwnerMentionCommand(
  chatJid: string,
  senderImId?: string,
): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  if (!senderImId) {
    return '无法识别发送者身份，请在飞书群聊中使用此命令';
  }

  if (group.owner_claim_source === 'transfer_reset') {
    return '⚠️ 此会话刚完成凭据转移，请重新配对或在 Web 中配置 owner';
  }

  // 已有 owner 时，任意 activation_mode 下都拒绝非 owner 的认领，避免任意人通过
  // /owner_mention 覆盖已存在的 owner_im_id（哪怕群组当前是 'auto' / 'always' /
  // 'when_mentioned' 模式，owner_im_id 也可能由 /allow 回填或别处设置过）。
  // 当前 sender 就是 owner 本人时允许，保持幂等。
  if (group.owner_im_id && group.owner_im_id !== senderImId) {
    return '⚠️ 该群组已有 owner，无法重新认领';
  }

  // 仅认领 owner，不强制切换 activation_mode：用户当前的群组激活策略（auto /
  // always / when_mentioned）保持不变，避免 bootstrap 时被意外改成「仅 owner 响应」。
  const updated = claimOwnerFromMention(group, senderImId);
  persistGroupUpdate(chatJid, updated, getRegisteredGroups());

  logger.info(
    { chatJid, senderImId, activationMode: updated.activation_mode },
    'Owner claimed via /owner_mention command',
  );

  return `已认领工作区 owner\n\n你的 IM 标识: ${senderImId}\n后续 /clear、/bind、/spawn 等 owner-only 命令将以你为准。\n群组激活策略保持不变（当前: ${updated.activation_mode ?? 'auto'}）。`;
}

/**
 * /release_owner 命令：当前 owner 主动释放 owner 身份（reclaim path）。
 * `checkImOwnerCommand` 已在 handleCommand 顶部确保 sender === owner_im_id。
 * 同时清空 sender_allowlist（避免新 owner 被旧 owner 的白名单锁死、/allow 也
 * 无法自救），并把 owner_mentioned 模式降级为 when_mentioned（否则清掉 owner
 * 后 isGroupOwnerMessage 永远返回 false，bot 会在群里全员沉默）。
 */
export function handleReleaseOwnerCommand(chatJid: string): string {
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前工作区';
  const updated = releaseOwner(group);
  persistGroupUpdate(chatJid, updated, getRegisteredGroups());
  logger.info({ chatJid }, 'Owner released via /release_owner');
  return '✅ 已释放 owner 身份。白名单已清空，激活策略已调整为 when_mentioned（如原本是 owner-only）。下一位用户可发送 /owner_mention 重新认领。';
}

/**
 * /allow @成员 命令：将 @提及的成员加入发言者白名单（仅 owner 可操作）。
 */
export function handleAllowCommand(
  chatJid: string,
  senderImId?: string,
  mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>,
): string {
  if (!senderImId) return '无法识别发送者身份';
  let group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  // Backfill owner_im_id if the group was registered before its channel
  // account learned the ownerOpenId (e.g., bot added to group first, owner
  // DM'd later). Only backfill when the sender matches that account's owner.
  if (!group.owner_im_id && group.owner_claim_source !== 'transfer_reset') {
    const accountOwnerOpenId = resolveFeishuOwnerOpenIdForGroup(chatJid, group);
    if (accountOwnerOpenId && accountOwnerOpenId === senderImId) {
      const updated = claimOwner(group, senderImId);
      persistGroupUpdate(chatJid, updated, getRegisteredGroups());
      group = updated;
      logger.info(
        { chatJid, senderImId },
        'Backfilled owner_im_id via /allow (matched channel account ownerOpenId)',
      );
    }
  }

  if (!group.owner_im_id) {
    return '尚未识别到 owner，请先向机器人发一条私信以完成身份识别';
  }
  if (group.owner_im_id !== senderImId) {
    return '只有 bot owner 才能修改白名单';
  }

  const toAdd = (mentions ?? [])
    .map((m) => m.id?.open_id)
    .filter((id): id is string => !!id && id !== senderImId);

  if (toAdd.length === 0) {
    return '请 @提及 要加入白名单的群成员：/allow @成员';
  }

  const { group: updated, added } = addToAllowlist(group, senderImId, toAdd);
  if (added.length === 0) {
    return '这些成员已在白名单中';
  }
  persistGroupUpdate(chatJid, updated, getRegisteredGroups());
  logger.info(
    { chatJid, senderImId, added },
    'Members added to sender allowlist',
  );

  return `已将 ${added.length} 名成员加入白名单（当前共 ${updated.sender_allowlist!.length} 人）`;
}

/**
 * /disallow @成员 命令：将 @提及的成员从发言者白名单移除（仅 owner 可操作）。
 * owner 本人不能被移除。
 */
export function handleDisallowCommand(
  chatJid: string,
  senderImId?: string,
  mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>,
): string {
  if (!senderImId) return '无法识别发送者身份';
  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) return '未找到当前会话';

  if (!group.owner_im_id || group.owner_im_id !== senderImId) {
    return '只有 bot owner 才能修改白名单';
  }
  if (!group.sender_allowlist || group.sender_allowlist.length === 0) {
    return '白名单为空';
  }

  const toRemove = (mentions ?? [])
    .map((m) => m.id?.open_id)
    .filter((id): id is string => !!id);

  if (toRemove.length === 0) {
    return '请 @提及 要从白名单移除的群成员：/disallow @成员';
  }
  if (toRemove.includes(senderImId)) {
    return 'Owner 不能将自己移出白名单';
  }

  const { group: updated, removed } = removeFromAllowlist(group, toRemove);
  if (removed === 0) {
    // Nothing matched — skip the no-op persist (mirrors handleAllowCommand's
    // early return when added.length === 0; avoids a redundant full-row write).
    return `这些成员不在白名单中（当前共 ${group.sender_allowlist!.length} 人）`;
  }
  persistGroupUpdate(chatJid, updated, getRegisteredGroups());
  logger.info(
    { chatJid, senderImId, removed: toRemove },
    'Members removed from sender allowlist',
  );

  return `已将 ${removed} 名成员从白名单移除（当前共 ${updated.sender_allowlist!.length} 人）`;
}
