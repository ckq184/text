/**
 * Pure decision for re-routing an existing IM chat when a connector reports it
 * again from a (possibly different) channel account.
 *
 * Kept separate from src/index.ts so the matrix below is unit-testable without
 * booting the main service.
 */
export type ImChatTransferDecision = 'keep' | 'skip-connected' | 'transfer';

export interface ImChatTransferInput {
  isHome: boolean;
  hasExplicitBinding: boolean;
  previousAccountId?: string | null;
  currentAccountId?: string | null;
  previousAccountStillConnected: boolean;
}

export function decideImChatTransfer(
  input: ImChatTransferInput,
): ImChatTransferDecision {
  // Home workspaces and explicit bindings are never moved automatically.
  if (input.isHome || input.hasExplicitBinding) return 'keep';
  // Multi-bot: the account that first bound the chat still owns it.
  if (input.previousAccountStillConnected) return 'skip-connected';
  // Reconnects of the same account (including legacy rows without an id) keep
  // their existing folder; only a different, now-disconnected account moves.
  if ((input.previousAccountId ?? null) === (input.currentAccountId ?? null)) {
    return 'keep';
  }
  return 'transfer';
}
