/**
 * Feishu Streaming Card Controller
 *
 * Three-level degradation chain:
 *   Level 0: Streaming mode — cardElement.content() with native typewriter effect (70ms/char)
 *   Level 1: CardKit v1 — card.update() full JSON replacement (≥1000ms interval)
 *   Level 2: Legacy — im.message.create + im.message.patch
 *
 * Features:
 * - Native typewriter effect via Feishu streaming_mode (Level 0)
 * - Dual-track flushing: text (300ms) / auxiliary (800ms) in streaming mode
 * - Auto-degradation on API failures (streaming → v1 → legacy)
 * - Code-block-safe text splitting (no truncation inside fenced code blocks)
 * - Schema 2.0 card format with body.elements
 * - Multi-card support for extremely long outputs (auto-split at ~45 elements)
 * - Conservative 30K character live-element budget with full-content finalization
 */
import * as lark from '@larksuiteoapi/node-sdk';
import { logger } from './logger.js';
import {
  buildAgentReplyCard,
  buildStreamingAgentCard,
} from './feishu-cards/builder.js';
import type { CardStatus, ToolCallStat } from './feishu-cards/types.js';
import { formatFeishuUsageNote } from './feishu-usage-display.js';
import {
  CARD_ELEMENT_IDS,
  buildStatusBannerText,
  buildToolsTimelineText,
  buildThinkingBlockquote,
  buildAskQuestionText,
  collectAskQuestions,
  buildTimelineText,
  type StreamingPhase,
  type ToolCallView,
} from './feishu-cards/sections.js';
import {
  assertCardKitAcknowledged,
  buildSchema2Card,
  buildStreamingCard,
  byteLen,
  cardMutationUuid,
  CARD_MD_LIMIT,
  CARD_SIZE_LIMIT,
  extractTitleAndBody,
  FREEZE_SLICE_BYTES,
  limitStreamingContent,
  MAX_THINKING_CHARS,
  quickHash,
  replyInteractiveCard,
  splitCodeBlockSafe,
  STREAMING_PLACEHOLDER,
} from './feishu-card-shared.js';
import {
  CardKitBackend,
  MultiCardManager,
  StreamingModeBackend,
} from './feishu-card-backends.js';
import type {
  AuxiliaryState,
  TaskRunState,
  ToolCallMeta,
  ToolCallState,
} from './feishu-card-shared.js';

// ─── Types ────────────────────────────────────────────────────

type StreamingState =
  | 'idle'
  | 'creating'
  | 'streaming'
  | 'completed'
  | 'aborted'
  | 'error';

export interface StreamingCardOptions {
  /** Lark SDK client instance */
  client: lark.Client;
  /** Chat ID to send the card to */
  chatId: string;
  /** Reply to this message ID (optional) */
  replyToMsgId?: string;
  /** When replying to a Feishu topic/thread, keep the card inside that thread. */
  replyInThread?: boolean;
  /** Called when the card is created or streaming fails */
  onFallback?: () => void;
  /** Called when the initial card is created and messageId is available */
  onCardCreated?: (messageId: string) => void;
  /** Durable lifecycle observer. Failures are isolated from provider delivery. */
  lifecycle?: StreamingCardLifecycle;
  /**
   * THESIS-39: `group-slim` (Feishu group chats) renders only body, thinking,
   * sub-agent tasks, model and duration — no tool status line, tools timeline,
   * call trace, turn count or tool stats. Default `full` (unchanged).
   */
  presentation?: StreamingCardPresentation;
}

export type StreamingCardPresentation = 'full' | 'group-slim';

interface StreamingCardLifecycleSnapshot {
  text: string;
  thinking: string;
  state: StreamingState;
  backendMode: 'streaming' | 'v1' | 'legacy';
}

export interface StreamingCardLifecycleEvent {
  status:
    | 'creating'
    | 'streaming'
    | 'waiting_user'
    | 'running'
    | 'finalizing'
    | 'completed'
    | 'aborted'
    | 'failed';
  messageId: string | null;
  cardId: string | null;
  version: number;
  snapshot: StreamingCardLifecycleSnapshot;
  error?: string;
}

export interface StreamingCardLifecycle {
  onEvent(event: StreamingCardLifecycleEvent): void;
}

export interface InterruptedStreamingCardInput {
  messageId: string | null;
  cardId: string | null;
  version: number;
  snapshot?: unknown;
  reason?: string;
}

// ─── Controller State Limits ────────────────────────────────

/**
 * Raw-char threshold above which the finalize path must split into multiple
 * cards. buildAgentReplyCard truncates the body to ~16K chars (4 sections ×
 * 4000); judging "fits in one card" by the byte size of the ALREADY-truncated
 * JSON can never trigger the split for ASCII/code replies — the tail would
 * silently vanish at completion.
 */
const MAX_FINAL_SINGLE_CARD_CHARS = 15000;

const MAX_RECENT_EVENTS = 20;
const MAX_COMPLETED_TOOL_AGE = 30000; // 30s — purge completed tools after this

/**
 * Pick the primary model name from a per-model usage breakdown — the model that
 * produced the most output tokens (the one that actually generated the reply,
 * not a cheap summarizer/router model). Falls back to the first key.
 */
function pickPrimaryModel(
  modelUsage: Record<string, { outputTokens?: number }> | undefined,
): string | undefined {
  if (!modelUsage) return undefined;
  const entries = Object.entries(modelUsage);
  if (entries.length === 0) return undefined;
  let best = entries[0][0];
  let bestOut = entries[0][1]?.outputTokens ?? 0;
  for (const [name, mu] of entries) {
    const out = mu?.outputTokens ?? 0;
    if (out > bestOut) {
      best = name;
      bestOut = out;
    }
  }
  return best;
}

// ─── Flush Controller ─────────────────────────────────────────

class FlushController {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushTime = 0;
  private lastFlushedLength = 0;
  private pendingFlush: (() => Promise<void>) | null = null;

  /** Minimum interval between flushes (ms) */
  private readonly minInterval: number;
  /** Minimum text change to trigger a flush (chars) */
  private readonly minDelta: number;

  constructor(minInterval = 1200, minDelta = 50) {
    this.minInterval = minInterval;
    this.minDelta = minDelta;
  }

  /**
   * Schedule a flush. If a flush is already pending, replace it.
   * The flush function will be called after the minimum interval.
   */
  schedule(currentLength: number, flushFn: () => Promise<void>): void {
    // Check text change threshold
    if (currentLength - this.lastFlushedLength < this.minDelta) {
      // Still schedule in case no more text comes (ensure eventual flush)
      if (!this.timer) {
        this.pendingFlush = flushFn;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.executeFlush();
        }, this.minInterval);
      } else {
        this.pendingFlush = flushFn;
      }
      return;
    }

    // Enough text change — schedule or execute
    this.pendingFlush = flushFn;
    const elapsed = Date.now() - this.lastFlushTime;
    if (elapsed >= this.minInterval) {
      // Can flush immediately
      this.clearTimer();
      this.executeFlush();
    } else if (!this.timer) {
      // Schedule for remaining interval
      this.timer = setTimeout(() => {
        this.timer = null;
        this.executeFlush();
      }, this.minInterval - elapsed);
    }
    // else: timer already running, will pick up pendingFlush
  }

  private async executeFlush(): Promise<void> {
    const fn = this.pendingFlush;
    this.pendingFlush = null;
    if (!fn) return;
    this.lastFlushTime = Date.now();
    try {
      await fn();
    } catch (err) {
      logger.debug({ err }, 'FlushController: flush failed');
    }
  }

  markFlushed(length: number): void {
    this.lastFlushedLength = length;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    this.clearTimer();
    this.pendingFlush = null;
  }
}

// ─── Streaming Card Controller ────────────────────────────────

export class StreamingCardController {
  private state: StreamingState = 'idle';
  private messageId: string | null = null;
  private accumulatedText = '';
  private flushCtrl: FlushController;
  private patchFailCount = 0;
  private maxPatchFailures = 2;
  private readonly client: lark.Client;
  private readonly chatId: string;
  private readonly replyToMsgId?: string;
  private readonly replyInThread: boolean;
  private readonly onFallback?: () => void;
  private readonly onCardCreated?: (messageId: string) => void;
  private readonly lifecycle?: StreamingCardLifecycle;
  private readonly presentation: StreamingCardPresentation;

  // CardKit mode
  private useCardKit = false;
  private multiCard: MultiCardManager | null = null;

  // Streaming mode (Level 0)
  private streamingBackend: StreamingModeBackend | null = null;
  private textFlushCtrl: FlushController | null = null;
  private auxFlushCtrl: FlushController | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** True when finalize split content across multiple cards — patchUsageNote
   * must not rebuild a single card or it would overwrite the first card. */
  private finalizedAsSplit = false;
  /** Serializes legacy im.v1.message.patch calls — that API has no sequence
   * number, so an in-flight「生成中」patch landing AFTER the terminal patch
   * would permanently revert the card to streaming state. */
  private legacyPatchChain: Promise<unknown> = Promise.resolve();
  /** In-flight createInitialCard() — complete() awaits it so a creation that
   * fails AFTER complete() returned doesn't end as "no card AND no static
   * fallback" (silent reply loss). */
  private creationPromise: Promise<void> | null = null;

  // Streaming state
  private thinking = false;
  private thinkingText = '';
  private toolCalls = new Map<string, ToolCallState>();
  private tasks = new Map<string, TaskRunState>();
  private startTime = 0;
  private backendMode: 'streaming' | 'v1' | 'legacy' = 'v1';

  // Auxiliary display state
  private systemStatus: string | null = null;
  private recentEvents: Array<{ text: string }> = [];
  private stateVersion = 0;

  constructor(opts: StreamingCardOptions) {
    this.client = opts.client;
    this.chatId = opts.chatId;
    this.replyToMsgId = opts.replyToMsgId;
    this.replyInThread = opts.replyInThread === true;
    this.onFallback = opts.onFallback;
    this.onCardCreated = opts.onCardCreated;
    this.lifecycle = opts.lifecycle;
    this.presentation = opts.presentation ?? 'full';
    this.flushCtrl = new FlushController();
  }

  private get isGroupSlim(): boolean {
    return this.presentation === 'group-slim';
  }

  private lifecycleIdentity(): {
    messageId: string | null;
    cardId: string | null;
    version: number;
  } {
    if (this.streamingBackend) {
      return {
        messageId: this.streamingBackend.messageId,
        cardId: this.streamingBackend.getCardId(),
        version: this.streamingBackend.getSequence(),
      };
    }
    if (this.multiCard) {
      return {
        messageId: this.multiCard.getLatestMessageId(),
        cardId: this.multiCard.getLatestCardId(),
        version: this.multiCard.getLatestVersion(),
      };
    }
    return { messageId: this.messageId, cardId: null, version: 0 };
  }

  private emitLifecycle(
    status: StreamingCardLifecycleEvent['status'],
    error?: unknown,
  ): void {
    if (!this.lifecycle) return;
    const identity = this.lifecycleIdentity();
    try {
      this.lifecycle.onEvent({
        status,
        ...identity,
        snapshot: {
          text: this.accumulatedText,
          thinking: this.thinkingText,
          state: this.state,
          backendMode: this.backendMode,
        },
        ...(error !== undefined
          ? { error: error instanceof Error ? error.message : String(error) }
          : {}),
      });
    } catch (lifecycleError) {
      logger.error(
        { err: lifecycleError, chatId: this.chatId, status },
        'Streaming card lifecycle hook failed; stopping provider mutation',
      );
      throw lifecycleError;
    }
  }

  private beginCreation(): void {
    this.state = 'creating';
    this.emitLifecycle('creating');
    this.creationPromise = this.createInitialCard();
    this.creationPromise.catch((err) => {
      logger.warn(
        { err, chatId: this.chatId },
        'Streaming card: initial create failed, will use fallback',
      );
      this.state = 'error';
      this.emitLifecycle('failed', err);
      this.onFallback?.();
    });
  }

  get currentState(): StreamingState {
    return this.state;
  }

  isActive(): boolean {
    return this.state === 'streaming' || this.state === 'creating';
  }

  /**
   * Get all messageIds across all cards (for multi-card cleanup).
   */
  getAllMessageIds(): string[] {
    if (this.streamingBackend?.messageId)
      return [this.streamingBackend.messageId];
    if (this.multiCard) return this.multiCard.getAllMessageIds();
    return this.messageId ? [this.messageId] : [];
  }

  /**
   * Signal that the agent is in thinking state (before text arrives).
   */
  setThinking(): void {
    this.thinking = true;
    if (this.state === 'idle') {
      // Create card immediately with thinking placeholder.
      this.beginCreation();
    }
  }

  /**
   * Signal that a tool has started executing.
   */
  startTool(toolId: string, toolName: string): void {
    if (toolName === 'AskUserQuestion') {
      // The model has yielded control to the user. Preserve thinkingText for
      // the terminal audit panel, but do not leave the live state marked as
      // thinking while the card is explicitly waiting for input.
      this.thinking = false;
      this.emitLifecycle('waiting_user');
    }
    this.toolCalls.set(toolId, {
      name: toolName,
      status: 'running',
      startTime: Date.now(),
    });
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Attach extra metadata to an already-started tool call. Called separately
   * from startTool() so the cross-IM StreamingSession union doesn't need to
   * widen its common signature. A no-op if the toolId is unknown.
   */
  setToolMeta(toolId: string, meta: ToolCallMeta): void {
    const tc = this.toolCalls.get(toolId);
    if (!tc) return;
    if (meta.skillName !== undefined) tc.skillName = meta.skillName;
    if (meta.toolInput !== undefined) tc.toolInput = meta.toolInput;
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Signal that a tool has finished executing.
   */
  endTool(toolId: string, isError: boolean): void {
    const tc = this.toolCalls.get(toolId);
    if (tc) {
      const wasWaiting =
        tc.name === 'AskUserQuestion' && tc.status === 'running';
      tc.status = isError ? 'error' : 'complete';
      if (wasWaiting) this.emitLifecycle('running');
      this.stateVersion++;
      this.purgeOldTools();
      if (this.state === 'streaming') {
        this.backendMode === 'streaming'
          ? this.scheduleAuxFlush()
          : this.schedulePatch();
      }
    }
  }

  /**
   * Purge completed/error tools older than MAX_COMPLETED_TOOL_AGE to prevent unbounded growth.
   */
  private purgeOldTools(): void {
    const cutoff = Date.now() - MAX_COMPLETED_TOOL_AGE;
    for (const [id, tc] of this.toolCalls) {
      if (tc.status !== 'running' && tc.startTime < cutoff) {
        this.toolCalls.delete(id);
      }
    }
  }

  /**
   * Append thinking text (accumulated, tail-truncated at MAX_THINKING_CHARS).
   */
  appendThinking(text: string): void {
    this.thinkingText += text;
    if (this.thinkingText.length > MAX_THINKING_CHARS) {
      this.thinkingText =
        '...' + this.thinkingText.slice(-(MAX_THINKING_CHARS - 3));
    }
    this.thinking = true;
    this.stateVersion++;
    if (this.state === 'idle') {
      this.beginCreation();
    } else if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Set or clear system status text (e.g. "上下文压缩中").
   */
  setSystemStatus(status: string | null): void {
    // THESIS-39: group chats hide the tool status line (「正在使用 xxx…」);
    // non-tool statuses such as「正在处理…」still show.
    if (this.isGroupSlim && status?.startsWith('正在使用 ')) return;
    this.systemStatus = status;
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  updateTask(
    taskId: string,
    patch: Partial<Omit<TaskRunState, 'id' | 'updatedAt'>>,
  ): void {
    const existing = this.tasks.get(taskId);
    const next: TaskRunState = {
      id: taskId,
      title: patch.title || existing?.title || 'Task',
      status: patch.status || existing?.status || 'running',
      subagentType: patch.subagentType ?? existing?.subagentType,
      summary: patch.summary ?? existing?.summary,
      updatedAt: Date.now(),
    };
    this.tasks.set(taskId, next);
    this.stateVersion++;
    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleAuxFlush()
        : this.schedulePatch();
    }
  }

  /**
   * Push a recent event to the call trace log (FIFO, max MAX_RECENT_EVENTS).
   * Does NOT trigger schedulePatch — piggybacks on other events.
   */
  pushRecentEvent(text: string): void {
    // THESIS-39: the call-trace panel does not exist on group-chat cards.
    if (this.isGroupSlim) return;
    this.recentEvents.push({ text });
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents = this.recentEvents.slice(-MAX_RECENT_EVENTS);
    }
  }

  /**
   * Update a tool's input summary (displayed as parameter hint).
   */
  updateToolSummary(toolId: string, summary: string): void {
    const tc = this.toolCalls.get(toolId);
    if (tc) {
      tc.toolInputSummary = summary;
      this.stateVersion++;
      if (this.state === 'streaming') {
        this.backendMode === 'streaming'
          ? this.scheduleAuxFlush()
          : this.schedulePatch();
      }
    }
  }

  /**
   * Get tool info by ID (for building call trace text).
   */
  getToolInfo(toolId: string): { name: string } | undefined {
    const tc = this.toolCalls.get(toolId);
    return tc ? { name: tc.name } : undefined;
  }

  /**
   * Append text to the streaming card.
   * Creates the card on first call, then patches on subsequent calls.
   */
  append(text: string): void {
    this.accumulatedText = text;
    this.thinking = false; // Text arrived, no longer just thinking

    if (this.state === 'idle') {
      this.beginCreation();
      return;
    }

    if (this.state === 'streaming') {
      this.backendMode === 'streaming'
        ? this.scheduleTextFlush()
        : this.schedulePatch();
    }
    // If 'creating', the text will be picked up after creation completes
  }

  /**
   * Complete the streaming card with final text.
   */
  async complete(finalText: string): Promise<void> {
    if (this.state !== 'streaming' && this.state !== 'creating') return;

    // Card creation still in flight — wait for it to settle first. Returning
    // "success" while the creation later fails would leave NO card and NO
    // static fallback (the caller marks the IM delivery as handled), silently
    // losing the reply.
    if (this.state === 'creating' && this.creationPromise) {
      await this.creationPromise.catch(() => {});
      if ((this.state as StreamingState) === 'error') {
        throw new Error('streaming card creation failed during complete()');
      }
    }
    if (this.state !== 'streaming' && this.state !== 'creating') return;

    const prevState = this.state;
    this.accumulatedText = finalText;
    this.emitLifecycle('finalizing');
    this.state = 'completed';
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();

    try {
      if (this.backendMode === 'streaming' && this.streamingBackend) {
        await this.finalizeStreamingCard('completed');
      } else if (this.messageId || this.multiCard) {
        await this.patchCard('completed');
      }
      this.emitLifecycle('completed');
    } catch (err) {
      // Revert state so abort() doesn't bail on the 'completed' check
      this.state = prevState;
      this.emitLifecycle('failed', err);
      throw err;
    }
  }

  /**
   * Patch a completed card to append a usage note at the bottom.
   * Called AFTER complete() because agent-runner emits usage after the final result.
   */
  async patchUsageNote(usage: {
    durationMs: number;
    numTurns: number;
    /** Used only to pick the primary model label; tokens are not displayed. */
    modelUsage?: Record<string, { outputTokens?: number }>;
  }): Promise<void> {
    if (this.state !== 'completed') return;

    try {
      if (this.backendMode === 'streaming' && this.streamingBackend) {
        // Skip if card was split during finalization — rebuilding a single card
        // would overwrite the first card with full text while continuation
        // cards remain. The explicit flag matters: for ASCII long replies the
        // truncated JSON is small, so a byte-size check alone never trips.
        if (this.finalizedAsSplit) return;
        const cardJson = this.buildStructuredFinalCard('completed', usage);
        const cardSize = Buffer.byteLength(JSON.stringify(cardJson), 'utf-8');
        if (cardSize > CARD_SIZE_LIMIT) return;
        await this.streamingBackend.updateCardFull(cardJson);
      } else if (this.messageId || this.multiCard) {
        // For CardKit v1 / legacy: skip if multiCard has split content
        if (this.multiCard && this.multiCard.getCardCount() > 1) return;
        const note = formatFeishuUsageNote({
          durationMs: usage.durationMs,
          // THESIS-39: group chats show duration only.
          numTurns: this.isGroupSlim ? 0 : usage.numTurns,
        });
        if (!note) return;
        await this.patchCard('completed', note);
      }
    } catch (err) {
      logger.debug(
        { err, chatId: this.chatId },
        'Streaming card: patchUsageNote failed (non-fatal)',
      );
    }
  }

  /**
   * Abort the streaming card (e.g., user interrupted).
   */
  async abort(reason?: string): Promise<void> {
    if (this.state === 'completed' || this.state === 'aborted') return;

    const wasActive = this.isActive();
    const creationInFlight =
      this.state === 'creating' ? this.creationPromise : null;
    this.state = 'aborted';
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();

    if (reason) {
      this.accumulatedText += `\n\n---\n*${reason}*`;
    }

    this.emitLifecycle('finalizing');
    let finalizationError: unknown;

    // If provider creation was in-flight, finishCardCreation observes the
    // aborted state and leaves finalization to this method. Awaiting it closes
    // the crash window where persistence said "aborted" while Feishu still
    // showed a newly-created "生成中" card.
    if (creationInFlight) {
      try {
        await creationInFlight;
      } catch (error) {
        finalizationError = error;
      }
    }

    if (
      finalizationError === undefined &&
      this.backendMode === 'streaming' &&
      this.streamingBackend &&
      wasActive
    ) {
      try {
        await this.finalizeStreamingCard('aborted');
      } catch (err) {
        finalizationError = err;
        logger.debug(
          { err, chatId: this.chatId },
          'Streaming card: abort finalize failed',
        );
      }
    } else if (
      finalizationError === undefined &&
      (this.messageId || this.multiCard) &&
      wasActive
    ) {
      try {
        await this.patchCard('aborted');
      } catch (err) {
        finalizationError = err;
        logger.debug(
          { err, chatId: this.chatId },
          'Streaming card: abort patch failed',
        );
      }
    }
    this.emitLifecycle(
      finalizationError === undefined ? 'aborted' : 'failed',
      finalizationError,
    );
  }

  dispose(): void {
    this.flushCtrl.dispose();
    this.textFlushCtrl?.dispose();
    this.auxFlushCtrl?.dispose();
    this.stopHeartbeat();
  }

  // ─── Internal Methods ──────────────────────────────────

  private async createInitialCard(): Promise<void> {
    const initialText = limitStreamingContent(
      this.accumulatedText || STREAMING_PLACEHOLDER,
    );

    // ── Level 0: Try streaming mode (cardElement.content typewriter) ──
    try {
      const backend = new StreamingModeBackend(this.client);
      const cardJson = buildStreamingAgentCard({
        initialText,
        ...(this.isGroupSlim ? { panels: { omitToolPanels: true } } : {}),
      });
      await backend.createCard(cardJson);
      const messageId = await backend.sendCard(
        this.chatId,
        this.replyToMsgId,
        this.replyInThread,
      );

      this.streamingBackend = backend;
      this.messageId = messageId;
      this.backendMode = 'streaming';
      this.useCardKit = true;
      this.startTime = Date.now();
      // Streaming mode: 600ms text flush, 1500ms aux flush.
      // Feishu caps card updates at ~5 QPS per card; text (1.7/s) + aux
      // (banner/footer/panels, ≤2-3 calls per flush after hash dedup) must
      // stay under that together, or pushes start failing and the controller
      // wrongly degrades. The native typewriter effect keeps 600ms smooth.
      this.textFlushCtrl = new FlushController(600, 30);
      this.auxFlushCtrl = new FlushController(1500, 0);
      this.maxPatchFailures = 3;

      logger.debug(
        { chatId: this.chatId, messageId, mode: 'streaming' },
        'Streaming card created via streaming mode',
      );

      this.finishCardCreation();
      return;
    } catch (streamingErr) {
      logger.info(
        { err: streamingErr, chatId: this.chatId },
        'Streaming mode unavailable, falling back to CardKit v1',
      );
      this.streamingBackend = null;
    }

    // ── Level 1: Try CardKit v1 full-update (card.update with full JSON) ──
    try {
      this.multiCard = new MultiCardManager(
        this.client,
        this.chatId,
        this.replyToMsgId,
        this.replyInThread,
        this.onCardCreated,
      );
      const messageId = await this.multiCard.initialize(initialText);

      this.messageId = messageId;
      this.backendMode = 'v1';
      this.useCardKit = true;
      this.startTime = Date.now();
      // CardKit v1 mode: 1000ms interval, bump failure tolerance
      this.flushCtrl.dispose();
      this.flushCtrl = new FlushController(1000, 50);
      this.maxPatchFailures = 3;

      logger.debug(
        { chatId: this.chatId, messageId, mode: 'cardkit-v1' },
        'Streaming card created via CardKit v1',
      );
    } catch (v1Err) {
      // ── Level 2: Legacy message.create + message.patch ──
      logger.info(
        { err: v1Err, chatId: this.chatId },
        'CardKit full-update unavailable, falling back to message.patch',
      );
      this.multiCard = null;
      this.useCardKit = false;
      this.backendMode = 'legacy';
      this.startTime = Date.now();

      await this.createLegacyCard(initialText);
      return;
    }

    // Handle state changes during await (same logic for both paths)
    this.finishCardCreation();
  }

  private async createLegacyCard(initialText: string): Promise<void> {
    const card = buildStreamingCard(initialText, 'streaming');
    const content = JSON.stringify(card);

    try {
      let resp: any;

      if (this.replyToMsgId) {
        resp = await replyInteractiveCard(
          this.client,
          this.replyToMsgId,
          content,
          this.replyInThread,
        );
      } else {
        resp = await this.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: this.chatId,
            msg_type: 'interactive',
            content,
          },
        });
      }

      this.messageId = resp?.data?.message_id || null;
      if (!this.messageId) {
        throw new Error('No message_id in response');
      }

      logger.debug(
        { chatId: this.chatId, messageId: this.messageId, mode: 'legacy' },
        'Streaming card created via legacy path',
      );

      this.finishCardCreation();
    } catch (err) {
      this.state = 'error';
      throw err;
    }
  }

  private finishCardCreation(): void {
    // Check if state changed while we were awaiting the API call.
    if (this.state !== 'creating') {
      const finalState = this.state as 'completed' | 'aborted';
      logger.debug(
        { chatId: this.chatId, messageId: this.messageId, finalState },
        'Streaming card created but state already changed, patching to final',
      );
      // abort() owns and awaits the provider finalization after this creation
      // promise resolves. Starting an untracked patch here would let durable
      // state reach terminal before the provider update is acknowledged.
      return;
    }

    this.state = 'streaming';
    if (this.backendMode === 'streaming') this.startHeartbeat();
    this.emitLifecycle('streaming');
    if (this.messageId) {
      this.onCardCreated?.(this.messageId);
    }

    if (this.backendMode === 'streaming') {
      // Replace the skeleton's neutral preparation state with the current
      // deterministic phase even when the model has emitted no text delta.
      this.scheduleAuxFlush();
    }

    // If text accumulated while creating, schedule a flush/patch
    if (this.accumulatedText.length > 3) {
      this.backendMode === 'streaming'
        ? this.scheduleTextFlush()
        : this.schedulePatch();
    }
  }

  private schedulePatch(): void {
    // Terminal guard: a late/in-flight flush failure after complete()/abort()
    // must never re-render the finalized card back to「生成中」(the patchCard
    // callback below hardcodes 'streaming').
    if (this.state === 'completed' || this.state === 'aborted') return;
    if (this.patchFailCount >= this.maxPatchFailures) {
      logger.info(
        { chatId: this.chatId, useCardKit: this.useCardKit },
        'Streaming card: too many patch failures, falling back',
      );
      this.state = 'error';
      this.emitLifecycle('failed', 'too many streaming card patch failures');
      this.flushCtrl.dispose();
      // Best-effort terminal patch — without it the card stays frozen on
      // 「生成中...」forever (zombie card). Updates have been failing, so this
      // may fail too; that's fine, it's the last attempt before giving up.
      this.patchCard(
        'aborted',
        '<font color="grey">⚠️ 流式更新中断，完整回复将以普通消息发送</font>',
      ).catch(() => {});
      this.onFallback?.();
      return;
    }

    // Use effectiveLength so FlushController detects non-text state changes
    // (thinking, tool status, system status, etc.)
    const effectiveLength =
      this.accumulatedText.length + this.stateVersion * 1000;
    this.flushCtrl.schedule(effectiveLength, async () => {
      // Execution-time terminal guard: the callback runs after a delay, during
      // which complete()/abort() may have finalized the card. Without this the
      // v1 path (unlike scheduleTextFlush/scheduleAuxFlush) could repaint a
      // finalized card back to「生成中」.
      if (this.state !== 'streaming' && this.state !== 'creating') return;
      await this.patchCard('streaming');
    });
  }

  private getAuxiliaryState(): AuxiliaryState {
    return {
      thinkingText: this.thinkingText,
      isThinking: this.thinking,
      // THESIS-39: the legacy flat card renders tool lines from toolCalls.
      toolCalls: this.isGroupSlim ? new Map() : this.toolCalls,
      systemStatus: this.systemStatus,
      recentEvents: this.recentEvents,
      tasks: this.tasks,
    };
  }

  /**
   * The canonical reducer is allowed to retract provisional narration back to
   * an empty string when the same assistant message turns into a tool call.
   * Provider projections must keep a visible neutral surface during that
   * transition without mutating canonical accumulatedText.
   */
  private liveDisplayText(): string {
    return this.accumulatedText || STREAMING_PLACEHOLDER;
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'streaming') return;
      // Elapsed time is bucketed by buildRichPanelPatches(), so this remains a
      // low-frequency liveness signal rather than an update storm.
      this.scheduleAuxFlush();
    }, 5000);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ─── Streaming Mode Methods ──────────────────────────────

  /**
   * Schedule a text content flush for streaming mode.
   * Falls back to schedulePatch() if streaming backend is not available.
   */
  private scheduleTextFlush(): void {
    if (!this.streamingBackend || !this.textFlushCtrl) {
      this.schedulePatch();
      return;
    }

    this.textFlushCtrl.schedule(this.accumulatedText.length, async () => {
      // Terminal guard: the controller may have completed/aborted between
      // scheduling and execution — don't push stale streaming content, and
      // never let a post-finalize failure count toward degradation.
      if (this.state !== 'streaming' || !this.streamingBackend) return;
      try {
        await this.streamingBackend.streamContent(this.liveDisplayText());
        this.textFlushCtrl!.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        this.emitLifecycle('streaming');
      } catch (err) {
        if (this.state !== 'streaming') return;
        this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'streaming',
          },
          'Streaming content push failed',
        );
        if (this.patchFailCount >= this.maxPatchFailures) {
          this.degradeToV1();
        }
      }
    });
  }

  /**
   * Schedule an auxiliary content flush for streaming mode.
   * Falls back to schedulePatch() if streaming backend is not available.
   */
  private derivePhase(): StreamingPhase {
    // A live AskUserQuestion is not an ordinary tool call. It is a protocol
    // boundary where the agent has yielded and is waiting for the user. Keep
    // it ahead of tooling/thinking so the banner can never claim 「思考中」and
    // 「等待输入」both at once.
    for (const tc of this.toolCalls.values()) {
      if (tc.name === 'AskUserQuestion' && tc.status === 'running') {
        return 'waiting';
      }
    }
    // Priority: active tool > thinking > streaming text > working > idle
    // THESIS-39: group chats never surface the running tool in the banner /
    // footer echo; they fall through to thinking / streaming / working.
    if (!this.isGroupSlim) {
      for (const tc of this.toolCalls.values()) {
        if (tc.status === 'running') return 'tooling';
      }
    }
    if (this.thinking && !this.accumulatedText) return 'thinking';
    if (this.accumulatedText) return 'streaming';
    if (this.systemStatus) return 'working';
    return 'idle';
  }

  private deriveBannerDetail(phase: StreamingPhase): string | undefined {
    if (phase === 'tooling') {
      const running = Array.from(this.toolCalls.values()).filter(
        (tc) => tc.status === 'running',
      );
      if (running.length === 0) return undefined;
      const primary = running[0];
      const name =
        primary.name === 'Skill' && primary.skillName
          ? primary.skillName
          : primary.name;
      const summary = primary.toolInputSummary
        ? `: ${primary.toolInputSummary.slice(0, 40)}`
        : '';
      const extra =
        running.length > 1
          ? ` <text_tag color='blue'>+${running.length - 1}</text_tag>`
          : '';
      return `\`${name}\`${summary}${extra}`;
    }
    if (phase === 'streaming') {
      const chars = this.accumulatedText.length;
      return `已输出 ${chars} 字`;
    }
    if (phase === 'working') {
      return this.systemStatus ?? undefined;
    }
    return undefined;
  }

  private buildRichPanelPatches(): {
    statusBanner: string;
    taskContent: string;
    toolsContent?: string;
    thinkingContent?: string;
    askContent?: string;
    timelineContent?: string;
    footerNote: string;
  } {
    const phase = this.derivePhase();
    // Bucket elapsed to 5s so the banner text doesn't change on every single
    // aux flush — sub-second precision would defeat the hash dedup and turn
    // each flush into 2 guaranteed API calls (banner + footer echo).
    const elapsedMs =
      this.startTime > 0
        ? Math.floor((Date.now() - this.startTime) / 5000) * 5000
        : 0;
    const statusBanner = buildStatusBannerText({
      phase,
      detail: this.deriveBannerDetail(phase),
      elapsedMs,
    });
    // Footer is the short status echo only — recent events have their own panel.
    const footerNote = `<font color='grey'>${statusBanner.replace(/<[^>]+>/g, '').trim()}</font>`;

    const now = Date.now();
    const taskViews = Array.from(this.tasks.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 10);
    const taskContent =
      taskViews.length > 0
        ? taskViews
            .map((task) => {
              const tagColor =
                task.status === 'running'
                  ? 'blue'
                  : task.status === 'completed'
                    ? 'green'
                    : task.status === 'backgrounded'
                      ? 'grey'
                      : 'red';
              const tagText =
                task.status === 'running'
                  ? '运行'
                  : task.status === 'completed'
                    ? '完成'
                    : task.status === 'backgrounded'
                      ? '后台'
                      : '失败';
              const type = task.subagentType
                ? ` <font color='grey'>${task.subagentType}</font>`
                : '';
              const summary = task.summary
                ? `\n  <font color='grey'>${task.summary.slice(0, 180)}</font>`
                : '';
              return `<text_tag color='${tagColor}'>${tagText}</text_tag> **${task.title.slice(0, 80)}**${type}${summary}`;
            })
            .join('\n')
        : "<font color='grey'>暂无子任务</font>";

    // Filter out AskUserQuestion from the tools timeline — it gets its own panel.
    const toolViews: ToolCallView[] | undefined = this.isGroupSlim
      ? undefined
      : Array.from(this.toolCalls.values())
          .filter((tc) => tc.name !== 'AskUserQuestion')
          .map((tc) => ({
            name: tc.name,
            status: tc.status,
            durationMs: now - tc.startTime,
            summary: tc.toolInputSummary,
            skillName: tc.skillName,
          }));
    const toolsContent = toolViews && buildToolsTimelineText(toolViews);

    const thinkingContent = this.thinkingText
      ? buildThinkingBlockquote(this.thinkingText)
      : undefined;

    // AskUserQuestion: gather every running tool of that name and flatten to
    // a question list (mirrors web AskUserQuestionCard).
    const askQuestions = Array.from(this.toolCalls.values())
      .filter((tc) => tc.name === 'AskUserQuestion' && tc.status === 'running')
      .flatMap((tc) => collectAskQuestions(tc.toolInput));
    const askContent =
      askQuestions.length > 0
        ? `**❓ 等待你的回复**\n${buildAskQuestionText(askQuestions)}`
        : undefined;

    const timelineContent =
      !this.isGroupSlim && this.recentEvents.length > 0
        ? buildTimelineText(this.recentEvents.map((e) => ({ text: e.text })))
        : undefined;

    return {
      statusBanner,
      taskContent,
      toolsContent,
      thinkingContent,
      askContent,
      timelineContent,
      footerNote,
    };
  }

  private scheduleAuxFlush(): void {
    if (!this.streamingBackend || !this.auxFlushCtrl) {
      this.schedulePatch();
      return;
    }

    this.auxFlushCtrl.schedule(this.stateVersion * 1000, async () => {
      // Terminal guard — mirror of scheduleTextFlush.
      if (this.state !== 'streaming' || !this.streamingBackend) return;
      const patches = this.buildRichPanelPatches();

      // THESIS-39: group-chat skeletons have no tools/trace panels to patch.
      const withToolPanels = !this.isGroupSlim;
      const result = await this.streamingBackend!.updateMarkdownContents([
        {
          elementId: CARD_ELEMENT_IDS.STATUS_BANNER,
          content: patches.statusBanner,
        },
        {
          elementId: CARD_ELEMENT_IDS.ASK_CONTENT,
          content: patches.askContent ?? '',
        },
        {
          elementId: CARD_ELEMENT_IDS.TASK_CONTENT,
          content: patches.taskContent,
        },
        ...(withToolPanels
          ? [
              {
                elementId: CARD_ELEMENT_IDS.TOOLS_CONTENT,
                content: patches.toolsContent ?? '',
              },
            ]
          : []),
        {
          elementId: CARD_ELEMENT_IDS.THINKING_CONTENT,
          content:
            patches.thinkingContent ??
            "<font color='grey'>尚未开始思考…</font>",
        },
        ...(withToolPanels
          ? [
              {
                elementId: CARD_ELEMENT_IDS.TIMELINE_CONTENT,
                content:
                  patches.timelineContent ??
                  "<font color='grey'>暂无调用记录</font>",
              },
            ]
          : []),
        {
          elementId: CARD_ELEMENT_IDS.FOOTER_NOTE,
          content: patches.footerNote,
        },
      ]);
      if (result.updated.length > 0) {
        // Persist the provider-acknowledged sequence. Without this, a crash
        // after heartbeat/auxiliary mutations would leave recovery using an
        // older sequence that CardKit correctly rejects as stale.
        this.emitLifecycle('streaming');
      }
      if (result.failed.length > 0) {
        logger.debug(
          {
            chatId: this.chatId,
            mode: 'streaming',
            failedSlots: result.failed,
          },
          'Some rich panel slots failed to update (non-fatal)',
        );
      }
    });
  }

  /**
   * Degrade from streaming mode to v1 full-update mode.
   */
  private degradeToV1(): void {
    // Re-entrancy guard: two failed flushes can both reach the degradation
    // threshold; the second call would null-deref streamingBackend.
    if (!this.streamingBackend) return;
    // Terminal guard: degrading AFTER complete()/abort() would build a fresh
    // MultiCardManager (frozenPrefixChars=0) over the full final text and
    // schedule a 'streaming' patch — overwriting the finalized card back to
    // 「生成中」and, for long replies, spraying (续) cards post-completion.
    if (this.state !== 'streaming' && this.state !== 'creating') return;
    logger.warn(
      { chatId: this.chatId },
      'Streaming mode: degrading to v1 full-update',
    );

    // Save card_id and sequence from streaming backend before clearing
    const existingCardId = this.streamingBackend.getCardId();
    const existingSeq = this.streamingBackend.getSequence();

    // Try to disable streaming mode gracefully (fire and forget)
    this.streamingBackend?.disableStreamingMode().catch(() => {});

    this.backendMode = 'v1';
    this.streamingBackend = null;
    this.textFlushCtrl?.dispose();
    this.textFlushCtrl = null;
    this.auxFlushCtrl?.dispose();
    this.auxFlushCtrl = null;
    this.stopHeartbeat();
    this.patchFailCount = 0;

    // Set up v1 flush controller
    this.flushCtrl.dispose();
    this.flushCtrl = new FlushController(1000, 50);

    // Adopt the existing streaming card into a CardKitBackend (reuses card_id, no new message)
    const adoptedCard = new CardKitBackend(this.client);
    adoptedCard.adoptCard(existingCardId!, this.messageId!, existingSeq);

    this.multiCard = new MultiCardManager(
      this.client,
      this.chatId,
      this.replyToMsgId,
      this.replyInThread,
      this.onCardCreated,
    );
    this.multiCard.adoptExistingCard(adoptedCard);

    // Schedule an immediate patch to sync the current state
    this.schedulePatch();
  }

  /**
   * Build a structured terminal card from the controller's accumulated state.
   * Reuses the shared v2 builder so the visual surface matches non-streaming
   * replies (metadata row, collapsible thinking/tool panels). The builder
   * decides the header off status: `done` has none, `aborted`→warning keeps an
   * orange status header.
   */
  private buildStructuredFinalCard(
    finalState: 'completed' | 'aborted',
    usage?: {
      durationMs: number;
      numTurns: number;
      /** Used only to pick the primary model label; tokens are not displayed. */
      modelUsage?: Record<string, { outputTokens?: number }>;
    },
  ): object {
    const status: CardStatus = finalState === 'aborted' ? 'warning' : 'done';
    const toolCounts = new Map<string, number>();
    for (const tc of this.toolCalls.values()) {
      // Task sub-agents are surfaced in the dedicated tasks panel; don't also
      // double-count them as ordinary tools (the streaming card registers each
      // Task via startTool('Task: …') for its timeline). Counting them here
      // would yield a confusing 'Task: xxx' entry in the tool stats.
      if (tc.name === 'Task' || tc.name.startsWith('Task:')) continue;
      toolCounts.set(tc.name, (toolCounts.get(tc.name) ?? 0) + 1);
    }
    const toolCalls: ToolCallStat[] = Array.from(
      toolCounts,
      ([name, count]) => ({ name, count }),
    );
    const thinking = this.thinkingText.trim() || undefined;
    return buildAgentReplyCard({
      status,
      text: this.accumulatedText || '> ⚠️ 本次运行没有生成可展示的最终内容。',
      thinking,
      // THESIS-39: group chats keep only model + duration (no turns/tools).
      meta: this.isGroupSlim
        ? {
            durationMs: usage?.durationMs,
            model: pickPrimaryModel(usage?.modelUsage),
          }
        : {
            toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            durationMs: usage?.durationMs,
            model: pickPrimaryModel(usage?.modelUsage),
            numTurns: usage?.numTurns,
          },
    });
  }

  /**
   * Finalize a streaming card: disable streaming mode, then set final state.
   */
  private async finalizeStreamingCard(
    finalState: 'completed' | 'aborted',
  ): Promise<void> {
    const backend = this.streamingBackend!;

    try {
      // 1. Let any provider mutation already accepted by the shared queue
      // settle before crossing the terminal boundary.
      await backend.drain();

      // 2. Disable streaming mode (allows header/button changes)
      await backend.disableStreamingMode();

      // 3. Build structured final card (usage note comes later via patchUsageNote)
      const cardJson = this.buildStructuredFinalCard(finalState);
      const cardSize = Buffer.byteLength(JSON.stringify(cardJson), 'utf-8');

      if (
        cardSize <= CARD_SIZE_LIMIT &&
        this.accumulatedText.length <= MAX_FINAL_SINGLE_CARD_CHARS
      ) {
        // 4a. Single card fits (both built JSON and RAW text length — the
        // latter catches ASCII replies whose truncated JSON looks small)
        await backend.updateCardFull(cardJson);
      } else {
        // 4b. Too large for single card — split on finalize (full content).
        // Set the flag BEFORE awaiting: patchUsageNote may fire mid-split and
        // must not rebuild a single card over the just-created continuations.
        this.finalizedAsSplit = true;
        await this.splitOnFinalize(finalState);
      }
    } catch (err) {
      logger.debug(
        { err, chatId: this.chatId },
        'Streaming finalize failed, trying truncated fallback',
      );
      // Fallback: truncate to a byte budget (CJK is 3 bytes/char, so a
      // char-count slice would still overflow) and try once more.
      try {
        let lo = 0;
        let hi = this.accumulatedText.length;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (byteLen(this.accumulatedText.slice(0, mid)) <= FREEZE_SLICE_BYTES)
            lo = mid;
          else hi = mid - 1;
        }
        const truncated = this.accumulatedText.slice(0, lo);
        const fallbackCard = buildSchema2Card(
          truncated + '\n\n> ⚠️ 输出已截断',
          finalState,
        );
        await backend.updateCardFull(fallbackCard);
      } catch (fallbackErr) {
        logger.warn(
          { err: fallbackErr, chatId: this.chatId },
          'Streaming finalize truncated fallback also failed',
        );
        // Both attempts failed — the card face is still stuck on「生成中」.
        // Rethrow so complete() reverts state and the caller falls back to a
        // static IM message; swallowing here would silently lose the reply
        // AND leave a zombie card.
        throw fallbackErr;
      }
    }
  }

  /**
   * Split content into multiple cards on finalize (only when streaming card content exceeds CARD_SIZE_LIMIT).
   * The first card (existing streaming card) gets frozen, subsequent cards are new.
   */
  private async splitOnFinalize(
    finalState: 'completed' | 'aborted',
  ): Promise<void> {
    const backend = this.streamingBackend!;
    const { title } = extractTitleAndBody(this.accumulatedText);
    const chunks = splitCodeBlockSafe(this.accumulatedText, CARD_MD_LIMIT);

    // Group chunks into cards bounded by element count AND UTF-8 byte budget.
    // Char-count budgeting under-counts CJK 3x — a 43-chunk or 18000-char card
    // can be 100KB+ / 54KB of JSON, far over the ~30KB API limit.
    const MAX_ELEMENTS_PER_CARD = 43;
    const groups: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;
    for (const chunk of chunks) {
      const chunkBytes = byteLen(chunk);
      if (
        current.length > 0 &&
        (current.length >= MAX_ELEMENTS_PER_CARD ||
          currentBytes + chunkBytes > FREEZE_SLICE_BYTES)
      ) {
        groups.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(chunk);
      currentBytes += chunkBytes;
    }
    if (current.length > 0) groups.push(current);

    for (let i = 0; i < groups.length; i++) {
      const text = groups[i].join('\n\n');
      const isLast = i === groups.length - 1;
      const state = isLast ? finalState : ('frozen' as const);
      if (i === 0) {
        // First card reuses the existing streaming card. It extracts its own
        // title (strip-first-line, #488); only continuation cards get the
        // override title so their first line stays in the body.
        const firstCard = buildSchema2Card(text, state, '');
        await backend.updateCardFull(firstCard);
      } else {
        const contCard = new CardKitBackend(this.client);
        const contCardJson = buildSchema2Card(text, state, '(续) ', title);
        await contCard.createCard(contCardJson);
        const newMsgId = await contCard.sendCard(
          this.chatId,
          this.replyToMsgId,
          this.replyInThread,
        );
        this.onCardCreated?.(newMsgId);
      }
    }
  }

  private async patchCard(
    displayState: 'streaming' | 'completed' | 'aborted',
    footerNote?: string,
  ): Promise<void> {
    const displayText =
      displayState === 'streaming'
        ? this.liveDisplayText()
        : this.accumulatedText;
    if (this.useCardKit && this.multiCard) {
      // CardKit v1 path — pass auxiliary state for rich display
      const auxState =
        displayState === 'streaming' ? this.getAuxiliaryState() : undefined;
      try {
        await this.multiCard.commitContent(
          displayText,
          displayState,
          auxState,
          footerNote,
        );
        this.flushCtrl.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        if (displayState === 'streaming') this.emitLifecycle('streaming');
      } catch (err) {
        this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'cardkit',
          },
          'CardKit card update failed',
        );
        throw err;
      }
    } else {
      // Legacy message.patch path (no auxiliary content)
      if (!this.messageId) return;

      const card = buildStreamingCard(displayText, displayState, footerNote);
      const content = JSON.stringify(card);

      try {
        const messageId = this.messageId;
        const run = this.legacyPatchChain.then(() =>
          this.client.im.v1.message.patch({
            path: { message_id: messageId },
            data: { content },
          }),
        );
        this.legacyPatchChain = run.then(
          () => undefined,
          () => undefined,
        );
        await run;
        this.flushCtrl.markFlushed(this.accumulatedText.length);
        this.patchFailCount = 0;
        if (displayState === 'streaming') this.emitLifecycle('streaming');
      } catch (err) {
        this.patchFailCount++;
        logger.debug(
          {
            err,
            chatId: this.chatId,
            failCount: this.patchFailCount,
            mode: 'legacy',
          },
          'Streaming card patch failed',
        );
        throw err;
      }
    }
  }
}

/**
 * Close a card left non-terminal by a dead process. This deliberately updates
 * the original card/message; creating a replacement would leave two active
 * cards for the same logical turn after SIGKILL recovery.
 */
export async function reconcileInterruptedStreamingCard(
  client: lark.Client,
  input: InterruptedStreamingCardInput,
): Promise<{ version: number; method: 'cardkit' | 'message_patch' }> {
  const saved = input.snapshot as
    | { text?: unknown; thinking?: unknown }
    | null
    | undefined;
  const partial = typeof saved?.text === 'string' ? saved.text.trim() : '';
  const reason = input.reason?.trim() || '上次服务中断，本次任务未完成';
  const text = partial ? `${partial}\n\n---\n> ⚠️ ${reason}` : `> ⚠️ ${reason}`;
  const card = buildAgentReplyCard({ status: 'warning', text });

  if (input.cardId) {
    let version = Math.max(0, Math.trunc(input.version));
    try {
      const settings = JSON.stringify({ config: { streaming_mode: false } });
      const sequence = ++version;
      const response = await client.cardkit.v1.card.settings({
        path: { card_id: input.cardId },
        data: {
          settings,
          sequence,
          uuid: cardMutationUuid(
            input.cardId,
            sequence,
            'reconcile:settings',
            quickHash(settings),
          ),
        },
      });
      assertCardKitAcknowledged(response, 'card.settings reconcile');
    } catch (error) {
      // A provider may report that streaming already expired. The original
      // card can still accept a full update, so do not create a second card.
      logger.debug(
        { err: error, cardId: input.cardId },
        'Interrupted card streaming disable failed; trying full update',
      );
    }
    const data = JSON.stringify(card);
    const sequence = ++version;
    const response = await client.cardkit.v1.card.update({
      path: { card_id: input.cardId },
      data: {
        card: { type: 'card_json', data },
        sequence,
        uuid: cardMutationUuid(
          input.cardId,
          sequence,
          'reconcile:update',
          quickHash(data),
        ),
      },
    });
    assertCardKitAcknowledged(response, 'card.update reconcile');
    return { version, method: 'cardkit' };
  }

  if (!input.messageId) {
    throw new Error('Interrupted streaming card has no cardId or messageId');
  }
  await client.im.v1.message.patch({
    path: { message_id: input.messageId },
    data: { content: JSON.stringify(card) },
  });
  return {
    version: Math.max(0, Math.trunc(input.version)),
    method: 'message_patch',
  };
}

// ─── MessageId → ChatJid Mapping ─────────────────────────────
// Reverse lookup for card callback: given a Feishu messageId from a button click,
// find which chatJid (streaming session) it belongs to.

const messageIdToChatJid = new Map<string, string>();

/**
 * Register a messageId → chatJid mapping for card callback routing.
 */
export function registerMessageIdMapping(
  messageId: string,
  chatJid: string,
): void {
  messageIdToChatJid.set(messageId, chatJid);
}

/**
 * Resolve a chatJid from a Feishu messageId.
 */
export function resolveJidByMessageId(messageId: string): string | undefined {
  return messageIdToChatJid.get(messageId);
}

/**
 * Remove a messageId mapping.
 */
function unregisterMessageId(messageId: string): void {
  messageIdToChatJid.delete(messageId);
}

// ─── Streaming Session Registry ───────────────────────────────

/**
 * Minimal interface for any streaming card session.
 * StreamingCardController implements this.
 */
interface IStreamingSession {
  isActive(): boolean;
  abort(reason?: string): Promise<void>;
  getAllMessageIds(): string[];
}

// Global registry for tracking active streaming sessions.
// Used by shutdown hooks to abort all active sessions.
const activeSessions = new Map<string, IStreamingSession>();

/**
 * Register a streaming session for a chatJid.
 * Replaces any existing session for the same chatJid.
 */
export function registerStreamingSession(
  chatJid: string,
  session: IStreamingSession,
): void {
  const existing = activeSessions.get(chatJid);
  if (existing && existing !== session) {
    if (existing.isActive()) {
      // Abort (not just dispose) so the old card shows "已中断" instead of stuck "生成中..."
      existing.abort('新的回复已开始').catch(() => {});
    }
    // Drop the replaced card's messageId routing entries — its interrupt
    // button is gone after abort, so keeping them only leaks the Map.
    for (const msgId of existing.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.set(chatJid, session);
}

/**
 * Remove a streaming session from the registry.
 * Also cleans up all messageId → chatJid mappings (including multi-card).
 */
export function unregisterStreamingSession(chatJid: string): void {
  const session = activeSessions.get(chatJid);
  if (session) {
    for (const msgId of session.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.delete(chatJid);
}

/**
 * Get the active streaming session for a chatJid.
 */
export function getStreamingSession(
  chatJid: string,
): IStreamingSession | undefined {
  return activeSessions.get(chatJid);
}

/**
 * Check if there's an active streaming session for a chatJid.
 */
export function hasActiveStreamingSession(chatJid: string): boolean {
  const session = activeSessions.get(chatJid);
  return session?.isActive() ?? false;
}

/**
 * Abort all active streaming sessions.
 * Called during graceful shutdown.
 */
export async function abortAllStreamingSessions(
  reason = '服务维护中',
): Promise<void> {
  const promises: Promise<void>[] = [];
  for (const [chatJid, session] of activeSessions.entries()) {
    if (session.isActive()) {
      promises.push(
        session.abort(reason).catch((err) => {
          logger.debug(
            { err, chatJid },
            'Failed to abort streaming session during shutdown',
          );
        }),
      );
    }
  }
  await Promise.allSettled(promises);
  // Clean up messageId → chatJid mappings before clearing sessions
  for (const session of activeSessions.values()) {
    for (const msgId of session.getAllMessageIds()) {
      unregisterMessageId(msgId);
    }
  }
  activeSessions.clear();
  logger.info({ count: promises.length }, 'All streaming sessions aborted');
}
