/**
 * NEW-02: keep the Feishu "消息已排队" card in step with the queued message no
 * matter where it is acted on (Feishu button, Web UI, or normal dispatch).
 *
 * The card id is remembered when the queue card is sent and every follow-up
 * transition broadcast settles the cards whose message left the queue. Kept
 * in memory on purpose (user decision 2026-12-01): after a restart, cards sent
 * before it are not updated any more.
 */
import { buildFollowUpActionResultCard } from './feishu-cards/builder.js';
import { logger } from './logger.js';
import type { FollowUpStatus } from './types.js';

export interface QueuedFollowUpCard {
  cardMessageId: string;
  /** Replace the card content (JSON card); bound to the bot that sent it. */
  patch: (content: string) => Promise<void>;
}

const MAX_TRACKED_CARDS = 500;
const cardsByChat = new Map<string, Map<string, QueuedFollowUpCard>>();
let trackedCount = 0;

export function rememberQueuedFollowUpCard(
  chatJid: string,
  messageId: string,
  card: QueuedFollowUpCard,
): void {
  let cards = cardsByChat.get(chatJid);
  if (!cards) {
    cards = new Map();
    cardsByChat.set(chatJid, cards);
  }
  if (!cards.has(messageId)) trackedCount += 1;
  cards.set(messageId, card);
  if (trackedCount > MAX_TRACKED_CARDS) dropOldest();
}

function dropOldest(): void {
  for (const [chatJid, cards] of cardsByChat) {
    const oldest = cards.keys().next().value;
    if (oldest !== undefined) {
      cards.delete(oldest);
      trackedCount -= 1;
    }
    if (cards.size === 0) cardsByChat.delete(chatJid);
    return;
  }
}

function resultText(status: FollowUpStatus | null | undefined): string {
  return status === 'cancelled'
    ? '这条排队消息已删除。'
    : '这条排队消息已发送，正在处理。';
}

/** Settle cards of `chatJid` whose message is no longer queued/promoting. */
export function settleQueuedFollowUpCards(
  chatJid: string,
  deps: {
    queuedIds: ReadonlySet<string>;
    statusOf: (messageId: string) => FollowUpStatus | null | undefined;
  },
): void {
  const cards = cardsByChat.get(chatJid);
  if (!cards) return;
  for (const [messageId, card] of cards) {
    if (deps.queuedIds.has(messageId)) continue;
    cards.delete(messageId);
    trackedCount -= 1;
    const content = JSON.stringify(
      buildFollowUpActionResultCard(resultText(deps.statusOf(messageId)), true),
    );
    void card.patch(content).catch((err: unknown) => {
      logger.warn(
        { err, chatJid, messageId, cardMessageId: card.cardMessageId },
        'Failed to update Feishu queued follow-up card',
      );
    });
  }
  if (cards.size === 0) cardsByChat.delete(chatJid);
}
