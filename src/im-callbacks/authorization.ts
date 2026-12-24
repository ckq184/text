import { ownerImIdFromDirectConversationJid } from '../agent-builder-turn-auth.js';
import {
  matchesChannelAccountAuthorization,
  matchesChannelPairTarget,
  matchesPairingAccount,
} from '../channel-admission.js';
import { parseChannelAddress } from '../channel-address.js';
import { applyChannelAccountRegistrationFallback } from '../channel-account-routing.js';
import { resolveWorkspaceJid } from '../channel-mount-service.js';
import { verifyPairingCode } from '../channel-pairing.js';
import {
  getChannelAccount,
  getHomeGroup,
  getJidsByFolder,
  getRegisteredGroup,
  setRegisteredGroup,
} from '../db.js';
import { claimOwner } from '../group-owner.js';
import { getRegisteredGroups } from '../host-state.js';
import { buildOnNewChat } from './new-chat.js';

export function buildIsChatAuthorized(
  expectedAccountId?: string,
  allowLegacyUnscoped = false,
): (jid: string) => boolean {
  return (jid) => {
    const parsed = parseChannelAddress(jid);
    const scopedAccountId = parsed?.channelAccountId;
    const group = getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
    if (!group) return false;

    if (expectedAccountId) {
      const account = getChannelAccount(expectedAccountId);
      return matchesChannelAccountAuthorization({
        scopedAccountId,
        groupAccountId: group.channel_account_id,
        expectedAccountId,
        expectedAccountIsLegacyDefault: account?.is_legacy_default,
        allowLegacyUnscoped,
      });
    }

    // Compatibility-only direct connectors never accept an account-scoped JID.
    // If a historical row already names an account, it must be the projected
    // legacy default rather than an arbitrary first-class bot.
    const account = group.channel_account_id
      ? getChannelAccount(group.channel_account_id)
      : undefined;
    return matchesChannelAccountAuthorization({
      scopedAccountId,
      groupAccountId: group.channel_account_id,
      expectedAccountIsLegacyDefault: account?.is_legacy_default,
    });
  };
}

/**
 * Route the shared legacy-fold resolver (channel-mount-service) through this
 * module's read-through router cache. Convergence note (ISSUE-11 B2): the
 * former private copy stopped at the first `web:{folder}` candidate and
 * returned null when that candidate was unregistered; the shared resolver
 * skips unregistered candidates and keeps searching, so a stale duplicate no
 * longer masks the registered workspace.
 */
export function resolveRegisteredWorkspaceJid(
  targetMainJid: string,
): string | null {
  return resolveWorkspaceJid(targetMainJid, {
    getRegisteredGroup: (jid) =>
      getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
    getJidsByFolder,
  });
}

export function buildOnPairAttempt(
  accountId?: string,
  defaultWorkspaceJid?: string,
  allowLegacyUnscopedCode = false,
): (
  jid: string,
  chatName: string,
  code: string,
  senderImId?: string,
) => Promise<boolean> {
  return async (jid, chatName, code, senderImId) => {
    const result = verifyPairingCode(code);
    if (!result) return false;
    if (
      !matchesPairingAccount({
        codeAccountId: result.accountId,
        currentAccountId: accountId,
        allowLegacyUnscoped: allowLegacyUnscopedCode,
      })
    ) {
      return false;
    }
    const parsed = parseChannelAddress(jid);
    const existingGroup = getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
    if (
      !matchesChannelPairTarget({
        scopedAccountId: parsed?.channelAccountId,
        existingGroupAccountId: existingGroup?.channel_account_id,
        expectedAccountId: accountId,
        allowLegacyUnscoped: allowLegacyUnscopedCode,
      })
    ) {
      return false;
    }
    const pairingUserHome = getHomeGroup();
    if (!pairingUserHome) return false;
    buildOnNewChat(pairingUserHome.folder, accountId)(jid, chatName);
    const group = getRegisteredGroups()[jid] ?? getRegisteredGroup(jid);
    if (group) {
      const fallbackWorkspaceJid = defaultWorkspaceJid ?? pairingUserHome.jid;
      const updated = accountId
        ? applyChannelAccountRegistrationFallback(
            group,
            accountId,
            fallbackWorkspaceJid,
          )
        : {
            ...group,
            ...(group.target_main_jid || group.target_agent_id
              ? {}
              : { target_main_jid: fallbackWorkspaceJid }),
          };
      const directOwnerImId = ownerImIdFromDirectConversationJid(jid);
      // 群里输入一次性配对码的人就是主人；记 explicit，不扩大 Agent Builder 信任。
      const pairedOwnerImId = directOwnerImId ?? senderImId;
      const paired = pairedOwnerImId
        ? claimOwner(
            updated,
            pairedOwnerImId,
            updated.owner_claim_source === 'configured' &&
              (directOwnerImId || updated.owner_im_id === pairedOwnerImId)
              ? 'configured'
              : directOwnerImId
                ? 'trusted_direct'
                : 'explicit',
          )
        : updated;
      setRegisteredGroup(jid, paired);
      getRegisteredGroups()[jid] = paired;
    }
    return true;
  };
}
