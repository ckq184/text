/**
 * Feishu Card Backends
 *
 * CardKit v1 / streaming-mode backends and the multi-card manager, moved
 * verbatim from src/feishu-streaming-card.ts (SLIM-11b).
 *
 * Dependency direction: this module → ./feishu-card-shared.js. It must never
 * import ./feishu-streaming-card.js.
 */
import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from './logger.js';
import { CARD_ELEMENT_IDS } from './feishu-cards/sections.js';
import {
  assertCardKitAcknowledged,
  buildAuxiliaryElements,
  buildCardContent,
  buildSchema2Card,
  byteLen,
  CardKitRejectedError,
  cardMutationUuid,
  CARD_MD_LIMIT,
  CARD_SIZE_LIMIT,
  collectElementContentHashes,
  extractTitleAndBody,
  findCodeBlockRanges,
  FREEZE_SLICE_BYTES,
  limitStreamingContent,
  quickHash,
  replyInteractiveCard,
  splitCodeBlockSafe,
  STREAMING_CONFIG,
} from './feishu-card-shared.js';
import type { AuxiliaryState } from './feishu-card-shared.js';

// ─── CardKit Backend ──────────────────────────────────────────

export class CardKitBackend {
  private cardId: string | null = null;
  private _messageId: string | null = null;
  private sequence = 0;
  private acknowledgedSequence = 0;
  private lastContentHash = '';
  private readonly client: lark.Client;
  /**
   * Serializes update requests for this card. Flush controllers can overlap
   * (a slow request still in flight when the next flush fires); without
   * serialization the later sequence can land first and Feishu rejects the
   * stale one, inflating patch failure counts with phantom errors.
   */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(client: lark.Client) {
    this.client = client;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  get messageId(): string | null {
    return this._messageId;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getSequence(): number {
    return this.acknowledgedSequence;
  }

  /**
   * Create a CardKit card instance.
   * Returns the card_id for subsequent updates.
   */
  async createCard(cardJson: object): Promise<string> {
    const resp = await this.client.cardkit.v1.card.create({
      data: {
        type: 'card_json',
        data: JSON.stringify(cardJson),
      },
    });

    const cardId = resp?.data?.card_id;
    if (!cardId) {
      const code = (resp as any)?.code;
      const msg = (resp as any)?.msg;
      throw new Error(
        `CardKit card.create returned no card_id (code=${code}, msg=${msg})`,
      );
    }

    this.cardId = cardId;
    this.sequence = 1;
    this.acknowledgedSequence = 1;
    this.lastContentHash = quickHash(JSON.stringify(cardJson));
    logger.debug({ cardId }, 'CardKit card created');
    return cardId;
  }

  /**
   * Send the card as a message (referencing card_id).
   * Returns the message_id.
   */
  async sendCard(
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
  ): Promise<string> {
    if (!this.cardId) {
      throw new Error('Cannot sendCard before createCard');
    }

    const content = JSON.stringify({
      type: 'card',
      data: { card_id: this.cardId },
    });

    let resp: any;
    if (replyToMsgId) {
      resp = await replyInteractiveCard(
        this.client,
        replyToMsgId,
        content,
        replyInThread,
      );
    } else {
      resp = await this.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'interactive',
          content,
        },
      });
    }

    const messageId = resp?.data?.message_id;
    if (!messageId) {
      throw new Error('No message_id in sendCard response');
    }

    this._messageId = messageId;
    return messageId;
  }

  /**
   * Update the card via CardKit card.update with sequence-based optimistic locking.
   * Skips if content hash is unchanged.
   */
  async updateCard(cardJson: object): Promise<void> {
    if (!this.cardId) return;

    const dataStr = JSON.stringify(cardJson);
    return this.enqueue(async () => {
      const hash = quickHash(dataStr);
      if (hash === this.lastContentHash) return; // no change

      const sequence = ++this.sequence;
      const response = await this.client.cardkit.v1.card.update({
        path: { card_id: this.cardId! },
        data: {
          card: { type: 'card_json', data: dataStr },
          sequence,
          uuid: cardMutationUuid(this.cardId!, sequence, 'card.update', hash),
        },
      });
      assertCardKitAcknowledged(response, 'card.update');
      this.acknowledgedSequence = sequence;

      this.lastContentHash = hash;
    });
  }

  /**
   * Adopt an existing card_id + messageId (for degradation from streaming mode).
   */
  adoptCard(cardId: string, messageId: string, sequence: number): void {
    this.cardId = cardId;
    this._messageId = messageId;
    this.sequence = sequence;
    this.acknowledgedSequence = sequence;
  }
}

// ─── Streaming Mode Backend ───────────────────────────────────

export class StreamingModeBackend {
  private cardId: string | null = null;
  private _messageId: string | null = null;
  private sequence = 0;
  /** Highest provider-acknowledged sequence exposed to durable lifecycle. */
  private acknowledgedSequence = 0;
  private lastMainHash = '';
  private readonly richSlotHashes = new Map<string, string>();
  private readonly client: lark.Client;
  /**
   * Serializes all CardKit calls for this card. The text flush (300-600ms) and
   * aux flush (800-1500ms) controllers fire independently; without a single
   * in-flight chain their requests can reach Feishu out of sequence order and
   * the stale sequence gets rejected — phantom failures that push
   * patchFailCount toward degradation even though nothing is wrong.
   */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(client: lark.Client) {
    this.client = client;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  get messageId(): string | null {
    return this._messageId;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getSequence(): number {
    return this.acknowledgedSequence;
  }

  private nextSequence(): number {
    return ++this.sequence;
  }

  private mutationIdentity(
    operation: string,
    payloadHash: string,
  ): { sequence: number; uuid: string } {
    const sequence = this.nextSequence();
    return {
      sequence,
      uuid: cardMutationUuid(this.cardId!, sequence, operation, payloadHash),
    };
  }

  /**
   * Create a CardKit card instance with streaming_mode enabled.
   */
  async createCard(cardJson: object): Promise<string> {
    const resp = await this.client.cardkit.v1.card.create({
      data: {
        type: 'card_json',
        data: JSON.stringify(cardJson),
      },
    });

    const cardId = resp?.data?.card_id;
    if (!cardId) {
      const code = (resp as any)?.code;
      const msg = (resp as any)?.msg;
      throw new Error(
        `Streaming card.create returned no card_id (code=${code}, msg=${msg})`,
      );
    }

    this.cardId = cardId;
    this.sequence = 1;
    this.acknowledgedSequence = 1;
    collectElementContentHashes(cardJson, this.richSlotHashes);
    this.lastMainHash =
      this.richSlotHashes.get(CARD_ELEMENT_IDS.MAIN_CONTENT) ?? '';
    logger.debug({ cardId }, 'Streaming mode card created');
    return cardId;
  }

  /**
   * Send the card as a message. Returns message_id.
   */
  async sendCard(
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
  ): Promise<string> {
    if (!this.cardId) throw new Error('Cannot sendCard before createCard');

    const content = JSON.stringify({
      type: 'card',
      data: { card_id: this.cardId },
    });

    let resp: any;
    if (replyToMsgId) {
      resp = await replyInteractiveCard(
        this.client,
        replyToMsgId,
        content,
        replyInThread,
      );
    } else {
      resp = await this.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: chatId, msg_type: 'interactive', content },
      });
    }

    const messageId = resp?.data?.message_id;
    if (!messageId)
      throw new Error('No message_id in streaming sendCard response');

    this._messageId = messageId;
    return messageId;
  }

  /**
   * Stream text content via cardElement.content() — platform renders typewriter effect.
   * MD5 dedup to avoid redundant pushes.
   * Auto-retries once on streaming timeout/closed errors.
   */
  async streamContent(text: string): Promise<void> {
    if (!this.cardId) return;

    // Bound the live element conservatively. Finalization uses accumulatedText
    // and therefore still publishes the complete answer across cards.
    const content = limitStreamingContent(text);

    return this.enqueue(async () => {
      const hash = quickHash(content);
      if (hash === this.lastMainHash) return;
      const mutation = this.mutationIdentity(
        `cardElement.content:${CARD_ELEMENT_IDS.MAIN_CONTENT}`,
        hash,
      );

      try {
        const response = await this.client.cardkit.v1.cardElement.content({
          path: {
            card_id: this.cardId!,
            element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
          },
          data: { content, ...mutation },
        });
        assertCardKitAcknowledged(response, 'cardElement.content');
        this.acknowledgedSequence = mutation.sequence;
        this.lastMainHash = hash;
      } catch (err: any) {
        const code = err?.code ?? err?.response?.data?.code;
        // 200850 = streaming timeout, 300309 = streaming closed
        if (code === 200850 || code === 300309) {
          logger.info(
            { code, cardId: this.cardId },
            'Streaming mode expired, re-enabling',
          );
          // Raw call (not the public wrapper) — we're already inside the chain;
          // enqueueing here would deadlock on ourselves.
          await this.enableStreamingModeRaw();
          // Re-enabling consumed a newer sequence, so the replacement content
          // must use a sequence after that settings mutation. Error 200850 /
          // 300309 is an explicit "streaming closed" rejection, not an
          // ambiguous transport timeout; the first content mutation was not
          // accepted.
          const retryMutation = this.mutationIdentity(
            `cardElement.content:${CARD_ELEMENT_IDS.MAIN_CONTENT}:reenabled`,
            hash,
          );
          const response = await this.client.cardkit.v1.cardElement.content({
            path: {
              card_id: this.cardId!,
              element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
            },
            data: { content, ...retryMutation },
          });
          assertCardKitAcknowledged(response, 'cardElement.content retry');
          this.acknowledgedSequence = retryMutation.sequence;
          this.lastMainHash = hash;
        } else {
          throw err;
        }
      }
    });
  }

  /**
   * Update a set of rich markdown slots on the shared per-card queue. Each
   * slot is acknowledged independently so one malformed optional panel cannot
   * suppress later critical status/footer updates.
   */
  async updateMarkdownContents(
    patches: ReadonlyArray<{ elementId: string; content: string }>,
  ): Promise<{ updated: string[]; failed: string[] }> {
    if (!this.cardId) return { updated: [], failed: [] };
    return this.enqueue(async () => {
      const changed = patches
        .map((patch) => ({ ...patch, hash: quickHash(patch.content) }))
        .filter(
          (patch) => this.richSlotHashes.get(patch.elementId) !== patch.hash,
        );
      if (changed.length === 0) return { updated: [], failed: [] };

      // Normal path: one CardKit mutation for every auxiliary slot. This
      // prevents a single semantic event from becoming an 8-request QPS burst.
      const actions = JSON.stringify(
        changed.map((patch) => ({
          action: 'partial_update_element',
          params: {
            element_id: patch.elementId,
            partial_element: JSON.stringify({ content: patch.content }),
          },
        })),
      );
      const mutation = this.mutationIdentity(
        'card.batchUpdate:rich-slots',
        quickHash(actions),
      );
      const runBatch = async (): Promise<void> => {
        const response = await this.client.cardkit.v1.card.batchUpdate({
          path: { card_id: this.cardId! },
          data: { actions, ...mutation },
        });
        assertCardKitAcknowledged(response, 'card.batchUpdate');
      };

      let batchFailure: unknown;
      try {
        await runBatch();
      } catch (firstError) {
        if (firstError instanceof CardKitRejectedError) {
          // A non-zero response code is a deterministic provider rejection.
          // Sending the identical batch again only burns QPS.
          batchFailure = firstError;
        } else {
          try {
            // Same logical request, same sequence and UUID: safe when the first
            // call reached CardKit but its acknowledgement was lost.
            await runBatch();
          } catch (retryError) {
            batchFailure = retryError;
          }
        }
      }

      if (batchFailure !== undefined) {
        logger.debug(
          {
            err: batchFailure,
            cardId: this.cardId,
            slots: changed.map((patch) => patch.elementId),
          },
          'CardKit rich-slot batch failed; isolating slots',
        );
        // Diagnostic fallback: update slots independently. One invalid
        // optional panel then cannot block status/footer visibility.
        const updated: string[] = [];
        const failed: string[] = [];
        for (const patch of changed) {
          const slotMutation = this.mutationIdentity(
            `cardElement.content:${patch.elementId}:batch-fallback`,
            patch.hash,
          );
          try {
            const response = await this.client.cardkit.v1.cardElement.content({
              path: {
                card_id: this.cardId!,
                element_id: patch.elementId,
              },
              data: { content: patch.content, ...slotMutation },
            });
            assertCardKitAcknowledged(response, 'cardElement.content');
            this.acknowledgedSequence = slotMutation.sequence;
            this.richSlotHashes.set(patch.elementId, patch.hash);
            updated.push(patch.elementId);
          } catch (error) {
            failed.push(patch.elementId);
            logger.debug(
              {
                err: error,
                cardId: this.cardId,
                elementId: patch.elementId,
              },
              'CardKit rich slot update failed; continuing remaining slots',
            );
          }
        }
        return { updated, failed };
      }

      this.acknowledgedSequence = mutation.sequence;
      for (const patch of changed) {
        this.richSlotHashes.set(patch.elementId, patch.hash);
      }
      return {
        updated: changed.map((patch) => patch.elementId),
        failed: [],
      };
    });
  }

  /** Enable streaming mode via card.settings() — chain-internal raw call. */
  private async enableStreamingModeRaw(): Promise<void> {
    if (!this.cardId) return;
    const settings = JSON.stringify({
      config: {
        streaming_mode: true,
        streaming_config: STREAMING_CONFIG,
      },
    });
    const mutation = this.mutationIdentity(
      'card.settings:enable',
      quickHash(settings),
    );
    const response = await this.client.cardkit.v1.card.settings({
      path: { card_id: this.cardId },
      data: {
        settings,
        ...mutation,
      },
    });
    assertCardKitAcknowledged(response, 'card.settings enable');
    this.acknowledgedSequence = mutation.sequence;
  }

  /**
   * Disable streaming mode via card.settings().
   */
  async disableStreamingMode(): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const settings = JSON.stringify({
        config: { streaming_mode: false },
      });
      const mutation = this.mutationIdentity(
        'card.settings:disable',
        quickHash(settings),
      );
      const response = await this.client.cardkit.v1.card.settings({
        path: { card_id: this.cardId! },
        data: {
          settings,
          ...mutation,
        },
      });
      assertCardKitAcknowledged(response, 'card.settings disable');
      this.acknowledgedSequence = mutation.sequence;
    });
  }

  /**
   * Full card update (used for final state after disabling streaming).
   */
  async updateCardFull(cardJson: object): Promise<void> {
    if (!this.cardId) return;
    return this.enqueue(async () => {
      const data = JSON.stringify(cardJson);
      const mutation = this.mutationIdentity('card.update', quickHash(data));
      const response = await this.client.cardkit.v1.card.update({
        path: { card_id: this.cardId! },
        data: {
          card: { type: 'card_json', data },
          ...mutation,
        },
      });
      assertCardKitAcknowledged(response, 'card.update');
      this.acknowledgedSequence = mutation.sequence;
    });
  }

  async drain(): Promise<void> {
    await this.chain;
  }
}

// ─── Multi-Card Manager ───────────────────────────────────────

export class MultiCardManager {
  private cards: CardKitBackend[] = [];
  private readonly client: lark.Client;
  private readonly chatId: string;
  private readonly replyToMsgId?: string;
  private readonly replyInThread: boolean;
  private readonly onCardCreated?: (messageId: string) => void;
  private cardIndex = 0;
  private readonly MAX_ELEMENTS = 45; // safety margin (Feishu limit ~50)
  /**
   * Chars of the full accumulated text already frozen into previous cards.
   * commitContent() always receives the FULL text (the controller re-renders
   * the whole state on every flush); after a split, only the unfrozen tail
   * belongs to the current card. Without this offset every post-split flush
   * would re-exceed the size limit and split again — one duplicate card per
   * flush, i.e. a message flood.
   */
  private frozenPrefixChars = 0;
  /** Fence reopener when a freeze boundary fell inside a ``` code block. */
  private continuationPrefix = '';
  /**
   * Serializes commitContent calls. rollover() is a multi-await
   * read-modify-write of frozenPrefixChars; two overlapping flushes (a slow
   * one still in flight when the next fires) would double-freeze the same
   * slice — losing ~16KB of text, duplicating (续) cards, and stranding a
   * zombie「生成中」card. One in-flight chain makes the whole commit atomic.
   */
  private commitChain: Promise<unknown> = Promise.resolve();

  constructor(
    client: lark.Client,
    chatId: string,
    replyToMsgId?: string,
    replyInThread = false,
    onCardCreated?: (messageId: string) => void,
  ) {
    this.client = client;
    this.chatId = chatId;
    this.replyToMsgId = replyToMsgId;
    this.replyInThread = replyInThread;
    this.onCardCreated = onCardCreated;
  }

  getCardCount(): number {
    return this.cards.length;
  }

  /** The slice of the full text still owned by the current (last) card. */
  private activeView(fullText: string): string {
    return this.frozenPrefixChars > 0
      ? this.continuationPrefix + fullText.slice(this.frozenPrefixChars)
      : fullText;
  }

  /**
   * Create the first card and send it as a message.
   * Returns the initial messageId.
   */
  async initialize(initialText: string): Promise<string> {
    const card = new CardKitBackend(this.client);
    const cardJson = buildSchema2Card(initialText, 'streaming');
    await card.createCard(cardJson);
    const messageId = await card.sendCard(
      this.chatId,
      this.replyToMsgId,
      this.replyInThread,
    );
    this.cards.push(card);
    this.cardIndex = 0;
    return messageId;
  }

  /**
   * Adopt an existing card (for degradation from streaming mode, avoids creating a new message).
   */
  adoptExistingCard(card: CardKitBackend): void {
    this.cards.push(card);
    this.cardIndex = 0;
  }

  /**
   * Commit content: update the current card, auto-splitting if needed.
   */
  async commitContent(
    text: string,
    state: 'streaming' | 'completed' | 'aborted',
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
  ): Promise<void> {
    // Serialize: rollover's frozenPrefixChars RMW must not interleave with
    // another flush or a terminal patchCard.
    const run = this.commitChain.then(() =>
      this.commitContentInner(text, state, auxiliaryState, footerNote),
    );
    this.commitChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async commitContentInner(
    text: string,
    state: 'streaming' | 'completed' | 'aborted',
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
  ): Promise<void> {
    // Roll over whenever the current card would exceed limits — for streaming
    // AND terminal states. A long reply's final append can push past the byte
    // budget and then immediately complete()/abort(); without terminal-state
    // rollover that produces one oversized card the Feishu API rejects (the
    // CJK >30KB zombie-card case). rollover() freezes prior cards and leaves
    // the unfrozen tail for the current card; the terminal render below then
    // applies `state` only to that bounded tail.
    if (this.needsRollover(text, auxiliaryState, footerNote)) {
      await this.rollover(text);
    }

    const currentCard = this.cards[this.cards.length - 1];
    if (!currentCard) return;

    const titlePrefix = this.cardIndex > 0 ? '(续) ' : '';
    // Continuation cards keep the title extracted from the FULL text so all
    // cards of one reply share a consistent header.
    const overrideTitle =
      this.cardIndex > 0 ? extractTitleAndBody(text).title : undefined;

    // After rollover the tail may STILL exceed one card (rollover caps at 8
    // freezes, and the final unfrozen slice can be a full budget). For terminal
    // states render the tail across as many cards as needed so nothing is
    // dropped and no single card overflows.
    const activeText = this.activeView(text);
    if (state !== 'streaming' && byteLen(activeText) > FREEZE_SLICE_BYTES) {
      await this.renderTerminalTail(
        activeText,
        state,
        titlePrefix,
        overrideTitle,
        footerNote,
      );
      return;
    }

    const cardJson = buildSchema2Card(
      activeText,
      state,
      titlePrefix,
      overrideTitle,
      auxiliaryState,
      footerNote,
    );
    await currentCard.updateCard(cardJson);
  }

  /**
   * Render an over-budget terminal tail across multiple cards: the current card
   * + fresh continuation cards, each within FREEZE_SLICE_BYTES, only the last
   * carrying the real terminal `state`.
   */
  private async renderTerminalTail(
    tail: string,
    state: 'completed' | 'aborted',
    firstTitlePrefix: string,
    overrideTitle: string | undefined,
    footerNote?: string,
  ): Promise<void> {
    const chunks = splitCodeBlockSafe(tail, CARD_MD_LIMIT);
    const groups: string[][] = [];
    let cur: string[] = [];
    let curBytes = 0;
    for (const chunk of chunks) {
      const cb = byteLen(chunk);
      if (cur.length > 0 && curBytes + cb > FREEZE_SLICE_BYTES) {
        groups.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(chunk);
      curBytes += cb;
    }
    if (cur.length > 0) groups.push(cur);

    for (let i = 0; i < groups.length; i++) {
      const isLast = i === groups.length - 1;
      const groupText = groups[i].join('\n\n');
      const groupState = isLast ? state : ('frozen' as const);
      const prefix = i === 0 ? firstTitlePrefix : '(续) ';
      const titleOverride =
        i === 0 ? overrideTitle : extractTitleAndBody(tail).title;
      if (i === 0) {
        const currentCard = this.cards[this.cards.length - 1];
        if (!currentCard) return;
        await currentCard.updateCard(
          buildSchema2Card(
            groupText,
            groupState,
            prefix,
            titleOverride,
            undefined,
            isLast ? footerNote : undefined,
          ),
        );
      } else {
        const contCard = new CardKitBackend(this.client);
        await contCard.createCard(
          buildSchema2Card(
            groupText,
            groupState,
            prefix,
            titleOverride,
            undefined,
            isLast ? footerNote : undefined,
          ),
        );
        const newMsgId = await contCard.sendCard(
          this.chatId,
          this.replyToMsgId,
          this.replyInThread,
        );
        this.cards.push(contCard);
        this.onCardCreated?.(newMsgId);
      }
    }
  }

  /** Whether the current card would exceed element-count or byte limits. */
  private needsRollover(
    fullText: string,
    auxiliaryState?: AuxiliaryState,
    footerNote?: string,
  ): boolean {
    const activeText = this.activeView(fullText);
    const { contentElements } = buildCardContent(
      activeText,
      splitCodeBlockSafe,
    );
    const auxCount = auxiliaryState
      ? (() => {
          const { before, after } = buildAuxiliaryElements(auxiliaryState);
          return before.length + after.length;
        })()
      : 0;
    // button + note + optional footer
    const fixedCount = 2 + (footerNote ? 1 : 0);
    if (contentElements.length + auxCount + fixedCount > this.MAX_ELEMENTS) {
      return true;
    }
    const cardJson = buildSchema2Card(
      activeText,
      'streaming',
      this.cardIndex > 0 ? '(续) ' : '',
      undefined,
      auxiliaryState,
      footerNote,
    );
    return (
      Buffer.byteLength(JSON.stringify(cardJson), 'utf-8') > CARD_SIZE_LIMIT
    );
  }

  /**
   * Pick a freeze boundary near FREEZE_SLICE_BYTES (UTF-8) on a paragraph/line
   * break. Byte-based so CJK content (3 bytes/char) doesn't overshoot the card
   * size limit — a char-based budget would freeze ~3x too much per card.
   */
  private pickSliceEnd(active: string): number {
    if (byteLen(active) <= FREEZE_SLICE_BYTES) return active.length;
    // Binary-search the char index whose UTF-8 prefix fits the byte budget.
    let lo = 0;
    let hi = active.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (byteLen(active.slice(0, mid)) <= FREEZE_SLICE_BYTES) lo = mid;
      else hi = mid - 1;
    }
    const budgetEnd = lo; // largest char count fitting the byte budget
    // Prefer a paragraph/line break at or before budgetEnd for clean splits.
    let idx = active.lastIndexOf('\n\n', budgetEnd);
    if (idx < budgetEnd * 0.3) idx = active.lastIndexOf('\n', budgetEnd);
    if (idx < budgetEnd * 0.3) idx = budgetEnd;
    return idx;
  }

  /** Whether the active (unfrozen) view still exceeds one card's byte budget. */
  private activeExceedsBudget(fullText: string): boolean {
    return byteLen(this.activeView(fullText)) > FREEZE_SLICE_BYTES;
  }

  /**
   * Freeze the current card's pending text and open a fresh card for the
   * remainder. Advances frozenPrefixChars so subsequent commits only render
   * the unfrozen tail — each split happens exactly once per ~18K chars of NEW
   * text, never repeatedly for the same content.
   */
  private async rollover(fullText: string): Promise<void> {
    const { title } = extractTitleAndBody(fullText);
    // A degradation handover can dump a large backlog in one commit; freeze it
    // across multiple cards. Guard caps pathological loops.
    let guard = 0;
    do {
      const active = this.activeView(fullText);
      const sliceEnd = this.pickSliceEnd(active);
      let frozenText = active.slice(0, sliceEnd);

      // Freeze boundary inside a fenced code block → close the fence here and
      // reopen it on the next card.
      let reopener = '';
      const ranges = findCodeBlockRanges(frozenText);
      const last = ranges[ranges.length - 1];
      if (
        last &&
        last.close === frozenText.length &&
        !/```\s*$/.test(frozenText)
      ) {
        frozenText += '\n```';
        reopener = '```' + last.lang + '\n';
      }

      // Open the fresh card FIRST. If createCard/sendCard throws, nothing has
      // been mutated yet — the next flush simply retries the rollover. The old
      // order (advance offsets → create card) lost the frozen slice when card
      // creation failed: the offset had moved, so subsequent flushes rendered
      // only the tail into the OLD card, overwriting the frozen content.
      const newCard = new CardKitBackend(this.client);
      const newCardJson = buildSchema2Card('...', 'streaming', '(续) ', title);
      await newCard.createCard(newCardJson);
      const newMessageId = await newCard.sendCard(
        this.chatId,
        this.replyToMsgId,
        this.replyInThread,
      );

      // Freeze the old card (best-effort — on failure it keeps its last
      // streamed view; the content is still readable).
      // Card 0 keeps the strip-first-line-as-title behavior (#488); continuation
      // cards get the override title so their first line stays in the body.
      const frozenCard = buildSchema2Card(
        frozenText,
        'frozen',
        this.cardIndex > 0 ? '(续) ' : '',
        this.cardIndex > 0 ? title : undefined,
      );
      const currentCard = this.cards[this.cards.length - 1];
      if (currentCard) {
        try {
          await currentCard.updateCard(frozenCard);
        } catch (err) {
          logger.debug(
            { err, chatId: this.chatId },
            'MultiCard freeze update failed (non-fatal, continuing rollover)',
          );
        }
      }

      // Commit: advance the frozen offset by the chars consumed from the full
      // text (sliceEnd is measured on `active`, which starts with the reopener
      // prefix from the previous split), then adopt the new card.
      this.frozenPrefixChars += Math.max(
        0,
        sliceEnd - this.continuationPrefix.length,
      );
      this.continuationPrefix = reopener;
      this.cardIndex++;
      this.cards.push(newCard);
      // Register the new card's messageId for interrupt button routing
      this.onCardCreated?.(newMessageId);
    } while (this.activeExceedsBudget(fullText) && ++guard < 8);
  }

  getAllMessageIds(): string[] {
    return this.cards
      .map((c) => c.messageId)
      .filter((id): id is string => id !== null);
  }

  getLatestMessageId(): string | null {
    for (let i = this.cards.length - 1; i >= 0; i--) {
      if (this.cards[i].messageId) return this.cards[i].messageId;
    }
    return null;
  }

  getLatestCardId(): string | null {
    return this.cards[this.cards.length - 1]?.getCardId() ?? null;
  }

  getLatestVersion(): number {
    return this.cards[this.cards.length - 1]?.getSequence() ?? 0;
  }
}
