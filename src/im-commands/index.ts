import { claimOwner, persistGroupUpdate } from '../group-owner.js';
import { getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import {
  OWNER_REQUIRED_IM_COMMANDS,
  checkImOwnerCommand,
  isDirectMessageJid,
} from '../im-command-utils.js';
import { logger } from '../logger.js';
import {
  handleBindCommand,
  handleClearCommand,
  handleNewCommand,
  handleUnbindCommand,
} from './change.js';
import {
  handleAllowCommand,
  handleDisallowCommand,
  handleOwnerMentionCommand,
  handleReleaseOwnerCommand,
} from './owner.js';
import {
  handleAllowlistCommand,
  handleListCommand,
  handleStatusCommand,
  handleWhereCommand,
} from './read.js';
import { handleRecallCommand } from './recall.js';
import { handleRequireMentionCommand } from './activation.js';
import { handleSpawnCommand } from './spawn.js';
import type { ImCommandRuntime } from './types.js';

/**
 * Slash command handler for IM channels (Feishu).
 * Returns a reply string on success, or null if command not recognized.
 * @param senderImId 发送者的 IM 标识符（如飞书 open_id），由支持的 IM 通道传入
 */
export async function handleCommand(
  runtime: ImCommandRuntime,
  chatJid: string,
  command: string,
  senderImId?: string,
  mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>,
): Promise<string | null> {
  const parts = command.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const rawArgs = command.slice(parts[0].length).trim();

  // Owner gate for destructive IM commands. See OWNER_REQUIRED_IM_COMMANDS
  // doc in im-command-utils.ts for the exclusion rationale (notably
  // /owner_mention stays open as the bootstrap path for unowned groups).
  let group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);

  // DM auto-claim: in a 1:1 IM chat the sender is unambiguously the owner, so
  // claim them on the first owner-required command instead of forcing a
  // separate /owner_mention (pure friction for a single-person DM). Group
  // chats never auto-claim — isDirectMessageJid returns false for them, so the
  // first commander can't silently grab ownership. Feishu already auto-sets
  // owner_im_id via its DM owner-learn path, so this only kicks in for the
  // non-Feishu channels that buildOnNewChat leaves unowned.
  if (
    OWNER_REQUIRED_IM_COMMANDS.has(cmd) &&
    group &&
    !group.owner_im_id &&
    group.owner_claim_source !== 'transfer_reset' &&
    senderImId &&
    isDirectMessageJid(chatJid)
  ) {
    const claimed = claimOwner(group, senderImId);
    persistGroupUpdate(chatJid, claimed, getRegisteredGroups());
    group = claimed;
    logger.info(
      { chatJid, senderImId },
      'Auto-claimed DM owner on first owner-required command',
    );
  }

  const ownerCheck = checkImOwnerCommand(cmd, group, senderImId);
  if (!ownerCheck.ok) {
    return `⚠️ ${ownerCheck.reason}`;
  }

  switch (cmd) {
    case 'clear':
      return handleClearCommand(runtime, chatJid);
    case 'list':
    case 'ls':
      return handleListCommand(chatJid);
    case 'status':
      return handleStatusCommand(runtime, chatJid);
    case 'recall':
    case 'rc':
      return handleRecallCommand(chatJid);
    case 'where':
      return handleWhereCommand(chatJid);
    case 'unbind':
      return handleUnbindCommand(runtime, chatJid);
    case 'bind':
      return handleBindCommand(runtime, chatJid, rawArgs);
    case 'new':
      return handleNewCommand(runtime, chatJid, rawArgs);
    case 'require_mention':
      return handleRequireMentionCommand(runtime, chatJid, rawArgs, senderImId);
    case 'owner_mention':
      return handleOwnerMentionCommand(chatJid, senderImId);
    case 'release_owner':
      return handleReleaseOwnerCommand(chatJid);
    case 'sw':
    case 'spawn':
      return handleSpawnCommand(runtime, chatJid, rawArgs, chatJid);
    case 'allow':
      return handleAllowCommand(chatJid, senderImId, mentions);
    case 'disallow':
      return handleDisallowCommand(chatJid, senderImId, mentions);
    case 'allowlist':
      return handleAllowlistCommand(chatJid);
    default:
      return null;
  }
}

export type { ImCommandRuntime } from './types.js';
