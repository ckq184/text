import { logger } from '../logger.js';
import { deliverChannelOutboxItem } from '../channel-outbox-delivery.js';
import {
  semanticChannelOutboxIdentity,
  stableChannelOutboxOrdinal,
  syntheticChannelProviderAck,
  type ActiveChannelOutboxScope,
} from '../channel-outbox-runtime-scope.js';
import {
  CHANNEL_RELIABILITY_TERMINAL_STATUSES,
  getChannelTurnRun,
  getUncertainChannelOutboxForTurn,
} from '../channel-reliability-store.js';
import { activeChannelOutboxScopes } from '../host-state.js';
import type { ChannelTurnRuntime } from '../channel-turn-runtime.js';

export interface ChannelOutboxDeliveryRef {
  scopeKey: string;
  operationKey: string;
  scopeToken: string;
  ordinalSlot?: string;
}

/**
 * `inputTurnId` is the correlation key runner-side MCP output resolves against,
 * so it must be the id the runner actually reports — its IPC deliveryId for a
 * warm turn, or ContainerInput.turnId for the cold startup turn.
 *
 * The runtime's own `inputTurnId` only matches on the cold path, where the
 * durable message id and the runner turn id are the same value. Warm admission
 * starts the runtime from the native message id (durable turn idempotency) but
 * hands the runner a random deliveryId, so those callers must pass the
 * deliveryId explicitly or every MCP-sent output would fail closed.
 */
export function bindChannelOutboxScope(
  key: string,
  runtime: ChannelTurnRuntime,
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
    logicalBaseChatJid?: string;
  },
  inputTurnId: string | undefined = runtime.inputTurnId,
): ActiveChannelOutboxScope {
  return activeChannelOutboxScopes.bind(key, {
    ...route,
    rootId: route.rootId ?? null,
    threadId: route.threadId ?? null,
    turnRunId: runtime.runId,
    inputTurnId,
    owner: `ckqclaw-outbox:${process.pid}:${runtime.runId}`,
  });
}

export function channelOutboxRefForInput(
  scopeKey: string,
  targetJid: string,
  inputTurnId: unknown,
  operationKey: string,
): ChannelOutboxDeliveryRef | undefined {
  if (typeof inputTurnId !== 'string' || !inputTurnId) return undefined;
  const scope = activeChannelOutboxScopes.resolveInput(
    scopeKey,
    inputTurnId,
    targetJid,
  );
  return {
    scopeKey,
    // A missing exact scope must fail closed in deliverScopedChannelOutput;
    // never let an old MCP output borrow the newest warm turn's scope.
    scopeToken: scope?.token ?? `missing:${inputTurnId}`,
    operationKey,
  };
}

export async function deliverScopedChannelOutput(
  targetJid: string,
  ref: ChannelOutboxDeliveryRef | undefined,
  input: {
    kind: 'text' | 'card' | 'image' | 'file';
    payload: unknown;
    send: () => Promise<void>;
  },
): Promise<boolean | null> {
  if (!ref) return null;
  const scope = activeChannelOutboxScopes.resolveToken(
    ref.scopeKey,
    ref.scopeToken,
    targetJid,
  );
  if (!scope) {
    logger.error(
      {
        targetJid,
        scopeKey: ref.scopeKey,
        operationKey: ref.operationKey,
        // Carries the unresolved correlation id as `missing:<inputTurnId>` when
        // the lookup failed, which is what distinguishes a genuinely expired
        // scope from a correlation-key mismatch.
        scopeToken: ref.scopeToken,
      },
      'Suppressed channel side effect because its exact outbox scope is unavailable',
    );
    return false;
  }
  // The scope projection deliberately outlives a single input turn so a late
  // duplicate callback resolves the same delivered Outbox row. That must not
  // become an open window: once the turn itself reached a terminal state, its
  // output window is closed and anything still arriving is out of bounds.
  // Proactive mode makes this reachable in normal operation, because the
  // contract explicitly lets a model keep working after a send.
  const scopeTurnRun = getChannelTurnRun(scope.turnRunId);
  if (
    !scopeTurnRun ||
    (CHANNEL_RELIABILITY_TERMINAL_STATUSES.turns as readonly string[]).includes(
      scopeTurnRun.status,
    )
  ) {
    logger.error(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        turnStatus: scopeTurnRun?.status ?? 'missing',
        operationKey: ref.operationKey,
      },
      'Suppressed channel side effect because its turn already closed its output window',
    );
    return false;
  }
  const uncertainSibling = getUncertainChannelOutboxForTurn(scope.turnRunId);
  if (uncertainSibling) {
    logger.warn(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        uncertainOutboxItemId: uncertainSibling.id,
        operationKey: ref.operationKey,
      },
      'Blocked channel side effect until uncertain turn is manually reconciled',
    );
    return false;
  }
  const semanticIdentity = semanticChannelOutboxIdentity({
    route: scope,
    kind: input.kind,
    payload: input.payload,
    ordinalSlot: ref.ordinalSlot,
  });
  const ordinal = stableChannelOutboxOrdinal(semanticIdentity);
  const result = await deliverChannelOutboxItem({
    provider: scope.provider,
    accountId: scope.accountId,
    sourceJid: scope.sourceJid,
    chatId: scope.chatId,
    rootId: scope.rootId,
    threadId: scope.threadId,
    turnRunId: scope.turnRunId,
    ordinal,
    kind: input.kind,
    payload: input.payload,
    idempotencyKey: `${scope.turnRunId}:${semanticIdentity}`,
    owner: scope.owner,
    delivery: {
      mode: 'single',
      send: async ({ item }) => {
        // deliverChannelOutboxItem persists `sending` before entering here.
        await input.send();
        return {
          providerMessageId: syntheticChannelProviderAck({
            turnRunId: scope.turnRunId,
            ordinal,
            payloadHash: item.payloadHash,
          }),
        };
      },
    },
  });
  if (result.status !== 'delivered') {
    logger.warn(
      {
        targetJid,
        turnRunId: scope.turnRunId,
        outboxItemId: result.itemId,
        outboxStatus: result.status,
        operationKey: ref.operationKey,
        error: result.error,
      },
      result.status === 'uncertain'
        ? 'Channel delivery outcome is uncertain; automatic replay blocked'
        : 'Durable channel delivery did not complete',
    );
  }
  return result.status === 'delivered';
}
