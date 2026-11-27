/**
 * Provider-neutral inbound admission contract.
 *
 * Pairing establishes ownership of an external chat and its default workspace.
 * Workspace/session routing happens later through resolveEffectiveChatJid; it
 * must never be consulted for an unpaired chat.
 */

interface ChannelRouteTarget {
  effectiveJid: string;
  agentId: string | null;
  sourceJid?: string;
}

/**
 * Check that an inbound route belongs to the channel account it claims.
 * Single-account installs no longer compare workspace owners or account
 * owners here; the remaining authority is the channel-account binding itself.
 */
export function matchesChannelAccountAuthorization(input: {
  scopedAccountId?: string | null;
  groupAccountId?: string | null;
  expectedAccountId?: string;
  expectedAccountIsLegacyDefault?: boolean;
  allowLegacyUnscoped?: boolean;
}): boolean {
  if (input.expectedAccountId) {
    if (input.groupAccountId !== input.expectedAccountId) return false;
    return input.scopedAccountId
      ? input.scopedAccountId === input.expectedAccountId
      : input.allowLegacyUnscoped === true;
  }
  if (input.scopedAccountId) return false;
  if (!input.groupAccountId) return true;
  return input.expectedAccountIsLegacyDefault === true;
}

export function matchesChannelPairTarget(input: {
  scopedAccountId?: string | null;
  existingGroupAccountId?: string | null;
  expectedAccountId?: string;
  allowLegacyUnscoped?: boolean;
}): boolean {
  if (input.expectedAccountId) {
    if (input.scopedAccountId) {
      if (input.scopedAccountId !== input.expectedAccountId) return false;
    } else if (!input.allowLegacyUnscoped) {
      return false;
    }
  } else if (input.scopedAccountId) {
    return false;
  }
  return (
    !input.existingGroupAccountId ||
    input.existingGroupAccountId === input.expectedAccountId
  );
}

/**
 * A pairing code is bound to the channel account that generated it. Legacy
 * unscoped codes (no account id) are only accepted when the connector is the
 * projected legacy default and explicitly allows them.
 */
export function matchesPairingAccount(input: {
  codeAccountId?: string | null;
  currentAccountId?: string | null;
  allowLegacyUnscoped?: boolean;
}): boolean {
  if ((input.codeAccountId ?? null) !== (input.currentAccountId ?? null)) {
    return false;
  }
  if (!input.currentAccountId && input.allowLegacyUnscoped !== true) {
    return false;
  }
  return true;
}

/**
 * Why an inbound route was rejected. The distinction decides retry policy:
 * - `binding_unresolved`: the resolver judged there is no legitimate route
 *   (stale/missing binding). A configuration verdict; waiting never heals it,
 *   so the message is terminated, not retried.
 * - `connection_inactive`: the connection is paused/disabled/sealed. A
 *   lifecycle state that can recover, so the message must stay retryable.
 * An unmarked rejection carries no routing verdict and is never swallowed.
 */
type ChannelRouteRejectionReason = 'binding_unresolved' | 'connection_inactive';

export class ChannelRouteRejectedError extends Error {
  readonly sourceJid: string;
  readonly reason?: ChannelRouteRejectionReason;

  constructor(sourceJid: string, reason?: ChannelRouteRejectionReason) {
    super(`Channel binding resolver rejected route for ${sourceJid}`);
    this.name = 'ChannelRouteRejectedError';
    this.sourceJid = sourceJid;
    this.reason = reason;
  }
}

/** Parse the cross-channel `/pair <code>` command. */
export function parseChannelPairingCode(text: string): string | null {
  const match = text.trim().match(/^\/pair\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}

/**
 * A configured resolver owns routing authority. Its null means stale/invalid
 * binding and therefore fail-closed; only standalone connectors without a
 * resolver may persist directly under the source JID.
 *
 * The resolver IMConnectionManager hands to account-backed connectors reports
 * "no route" by throwing `binding_unresolved` instead of returning null. That
 * is the same verdict, so it is normalised back to null here and each caller's
 * dropped branch handles it. Every other failure — including
 * `connection_inactive` — propagates untouched so the caller can retry.
 */
export function resolveAdmittedChannelRoute<TContext = undefined>(
  sourceJid: string,
  resolver?: (jid: string, context?: TContext) => ChannelRouteTarget | null,
  context?: TContext,
): { targetJid: string; routing: ChannelRouteTarget | null } | null {
  if (!resolver) return { targetJid: sourceJid, routing: null };
  let routing: ChannelRouteTarget | null;
  try {
    routing = resolver(sourceJid, context);
  } catch (err) {
    if (
      err instanceof ChannelRouteRejectedError &&
      err.reason === 'binding_unresolved'
    ) {
      return null;
    }
    throw err;
  }
  return routing ? { targetJid: routing.effectiveJid, routing } : null;
}
