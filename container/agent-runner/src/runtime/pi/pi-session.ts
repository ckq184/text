/**
 * Pi 运行时的会话适配层：把 `@earendil-works/pi-coding-agent` 的
 * AgentSession 事件流翻译为运行时无关的 RuntimeEvent 契约（../types.ts），
 * 供 pi-runner 上层消费。除 SDK 自身事件外，还经 PiSubAgentAdapter 挂接
 * 子代理生命周期事件（同一监听器集合分发）。
 *
 * 计量核心在 aggregatePiTurnUsage（见其头注释）：回合级 usage 聚合 +
 * 幂等 eventId，语义必须与宿主对用量事件的消费契约对齐。
 */
import type {
  AgentSession,
  AgentSessionEvent,
} from '@earendil-works/pi-coding-agent';
import type {
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeInput,
  RuntimeResult,
  RuntimeSession,
  RuntimeUsage,
} from '../types.js';
import { PiSubAgentAdapter } from './pi-subagents.js';

function textFromMessage(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (item): item is { type: 'text'; text: string } =>
        !!item &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string',
    )
    .map((item) => item.text)
    .join('');
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

/**
 * Aggregate one Pi agent turn's billable usage across every assistant message.
 *
 * Pi attaches a per-API-call usage snapshot to each assistant message, so a
 * tool-using turn spans several snapshots; the last message alone undercounts.
 * Semantics that must stay aligned with the host usage-event contract:
 * - `reasoning` is a subset of Pi's `output` → carve it out so output and
 *   reasoning stay disjoint token classes.
 * - `cacheWrite1h` is a subset of `cacheWrite` (a retention split, not an
 *   increment) → never add it on top.
 * - model attribution prefers `responseModel` (the model that actually served).
 *
 * The event id seeds the host's reply-duration accumulator dedupe key: session
 * id + the turn's first assistant timestamp survive runner restarts and
 * session replays, so a re-delivered turn is counted once.
 */
export function aggregatePiTurnUsage(
  messages: ReadonlyArray<unknown>,
  sessionId?: string,
): RuntimeUsage | undefined {
  const modelUsage: NonNullable<RuntimeUsage['modelUsage']> = {};
  const root = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    costUSD: 0,
  };
  let durationMs = 0;
  let numTurns = 0;
  let firstTimestamp: number | undefined;

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if ((message as { role?: unknown }).role !== 'assistant') continue;
    const usage = (message as { usage?: Record<string, unknown> }).usage;
    if (!usage || typeof usage !== 'object') continue;

    const reasoning = nonNegative(usage.reasoning);
    const output = Math.max(0, nonNegative(usage.output) - reasoning);
    const input = nonNegative(usage.input);
    const cacheRead = nonNegative(usage.cacheRead);
    const cacheWrite = nonNegative(usage.cacheWrite);
    const cost = nonNegative(
      (usage.cost as { total?: unknown } | undefined)?.total,
    );
    const model =
      (
        (message as { responseModel?: unknown }).responseModel ||
        (message as { model?: unknown }).model ||
        ''
      )
        .toString()
        .trim() || 'unknown';

    const row = modelUsage[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      reasoningTokens: 0,
      costUSD: 0,
    };
    row.inputTokens += input;
    row.outputTokens += output;
    row.cacheReadInputTokens += cacheRead;
    row.cacheCreationInputTokens += cacheWrite;
    row.reasoningTokens += reasoning;
    row.costUSD += cost;
    modelUsage[model] = row;

    root.inputTokens += input;
    root.outputTokens += output;
    root.reasoningTokens += reasoning;
    root.cacheReadInputTokens += cacheRead;
    root.cacheCreationInputTokens += cacheWrite;
    root.costUSD += cost;
    durationMs += nonNegative((message as { durationMs?: unknown }).durationMs);
    numTurns += 1;
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === 'number' && firstTimestamp === undefined) {
      firstTimestamp = timestamp;
    }
  }

  if (numTurns === 0) return undefined;
  return {
    ...(sessionId !== undefined && firstTimestamp !== undefined
      ? { eventId: `pi:${sessionId}:${firstTimestamp}` }
      : {}),
    ...root,
    durationMs,
    numTurns,
    modelUsage,
  };
}

const LIFECYCLE_ERROR_LIMIT = 160;

function quoteError(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  return JSON.stringify(text.slice(0, LIFECYCLE_ERROR_LIMIT));
}

/**
 * One short diagnostic line per Pi lifecycle step (BUG-05 root cause 3): the
 * steps between an assistant's final message_end and the turn result, plus
 * auto-retry and compaction. Streaming deltas and non-assistant messages are
 * skipped so the host's stderr tail keeps the last steps a stalled turn hit.
 */
export function describePiLifecycleEvent(
  event: AgentSessionEvent,
): string | undefined {
  switch (event.type) {
    case 'message_end': {
      const message = event.message as {
        role?: unknown;
        stopReason?: unknown;
        errorMessage?: unknown;
      };
      if (message.role !== 'assistant') return undefined;
      const error = message.errorMessage
        ? ` error=${quoteError(message.errorMessage)}`
        : '';
      return `message_end assistant stop=${String(message.stopReason)}${error}`;
    }
    case 'turn_end':
      return `turn_end toolResults=${event.toolResults.length}`;
    case 'agent_end':
      return `agent_end willRetry=${event.willRetry} messages=${event.messages.length}`;
    case 'auto_retry_start':
      return `auto_retry_start ${event.attempt}/${event.maxAttempts} delayMs=${event.delayMs} error=${quoteError(event.errorMessage)}`;
    case 'auto_retry_end':
      return `auto_retry_end success=${event.success} attempt=${event.attempt}${event.finalError ? ` error=${quoteError(event.finalError)}` : ''}`;
    case 'compaction_start':
      return `compaction_start reason=${event.reason}`;
    case 'compaction_end':
      return `compaction_end reason=${event.reason} aborted=${event.aborted} willRetry=${event.willRetry}${event.errorMessage ? ` error=${quoteError(event.errorMessage)}` : ''}`;
    case 'agent_settled':
      return `agent_settled aborted=${event.aborted}`;
    default:
      return undefined;
  }
}

function writeLifecycleToStderr(line: string): void {
  console.error(
    `[agent-runner] pi-lifecycle ${new Date().toISOString()} ${line}`,
  );
}

/** 单个 SDK 事件 → RuntimeEvent 的映射；未识别类型返回 undefined（静默丢弃）。 */
function mapPiEvent(
  event: AgentSessionEvent,
  sessionId: string,
): RuntimeEvent | undefined {
  switch (event.type) {
    case 'message_start':
    case 'message_end': {
      // Only assistant messages host answer text; user/toolResult boundaries
      // carry no reducer-relevant content and stay unmapped (silent drop).
      if ((event.message as { role?: unknown }).role !== 'assistant') {
        return undefined;
      }
      if (event.type === 'message_start') {
        return { type: 'message_boundary', boundary: 'start', sessionId };
      }
      return {
        type: 'message_boundary',
        boundary: 'stop',
        sessionId,
        stopReason: String(
          (event.message as { stopReason?: unknown }).stopReason,
        ),
        text: textFromMessage(event.message),
      };
    }
    case 'message_update': {
      const update = event.assistantMessageEvent;
      if (update.type === 'text_delta') {
        return { type: 'text_delta', delta: update.delta, sessionId };
      }
      if (update.type === 'thinking_delta') {
        return { type: 'thinking_delta', delta: update.delta, sessionId };
      }
      if (update.type === 'toolcall_start') {
        const toolCall = update.partial.content.find(
          (item) => item.type === 'toolCall',
        );
        if (toolCall?.type === 'toolCall') {
          return {
            type: 'tool_start',
            sessionId,
            toolName: toolCall.name,
            toolCallId: toolCall.id,
            input: toolCall.arguments,
          };
        }
      }
      // toolcall_end 只是模型把参数写完了，工具还没执行；结束只认 tool_execution_end。
      return undefined;
    }
    case 'tool_execution_start':
      return {
        type: 'tool_start',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.args,
      };
    case 'tool_execution_update':
      return {
        type: 'tool_update',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input: event.args,
        result: event.partialResult,
      };
    case 'tool_execution_end':
      return {
        type: 'tool_end',
        sessionId,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        result: event.result,
        isError: event.isError,
      };
    case 'compaction_start':
      return { type: 'compaction_start', sessionId, reason: event.reason };
    case 'compaction_end':
      return {
        type: 'compaction_end',
        sessionId,
        reason: event.reason,
        error: event.errorMessage,
      };
    case 'queue_update':
      return {
        type: 'status',
        sessionId,
        statusText: `queued: ${event.steering.length} steer / ${event.followUp.length} follow-up`,
      };
    case 'agent_end': {
      const assistant = [...event.messages]
        .reverse()
        .find((message) => message.role === 'assistant');
      if (!assistant) return undefined;
      const error =
        'errorMessage' in assistant ? assistant.errorMessage : undefined;
      const result: RuntimeResult = {
        text: textFromMessage(assistant),
        sessionId,
        finalizationReason:
          assistant.stopReason === 'aborted'
            ? 'interrupted'
            : assistant.stopReason === 'error'
              ? 'error'
              : 'completed',
        stopReason: assistant.stopReason,
        usage: aggregatePiTurnUsage(event.messages, sessionId),
        ...(error ? { error } : {}),
      };
      return { type: 'result', sessionId, result };
    }
    default:
      return undefined;
  }
}

/**
 * RuntimeSession 的 Pi 实现：订阅 SDK 事件并转发给监听器，提供
 * prompt/steer/followUp/abort/compact 五个操作。dispose 须先退订两个事件
 * 源（SDK + 子代理总线）再释放会话，防 disposed 后仍收到回调。
 */
export class PiRuntimeSession implements RuntimeSession {
  readonly kind = 'pi' as const;
  private readonly listeners = new Set<RuntimeEventListener>();
  private readonly unsubscribeFromPi: () => void;
  private readonly unsubscribeFromSubagents: () => void;
  private disposed = false;
  /** Messages of attempts Pi may still retry; billed with the turn's final result. */
  private heldAttemptMessages: Extract<
    AgentSessionEvent,
    { type: 'agent_end' }
  >['messages'] = [];

  constructor(
    private readonly session: AgentSession,
    eventBus?: ConstructorParameters<typeof PiSubAgentAdapter>[0],
    lifecycleSink: (line: string) => void = writeLifecycleToStderr,
  ) {
    this.unsubscribeFromPi = session.subscribe((event) => {
      const lifecycle = describePiLifecycleEvent(event);
      if (lifecycle) lifecycleSink(lifecycle);
      if (event.type === 'agent_end') {
        // BUG-05 / ISSUE-52: an attempt Pi retries does not end the turn, and
        // publishing it drops the retried answer. willRetry marks only the
        // provider-error retry; overflow and cut-off recovery (compact, then
        // continue) are known only by the next agent_end, so hold those too.
        const messages = [...this.heldAttemptMessages, ...event.messages];
        const last = [...event.messages]
          .reverse()
          .find((message) => message.role === 'assistant');
        const stopReason = last && 'stopReason' in last && last.stopReason;
        if (
          event.willRetry ||
          stopReason === 'error' ||
          stopReason === 'length'
        ) {
          this.heldAttemptMessages = messages;
          return;
        }
        this.heldAttemptMessages = [];
        event = { ...event, messages };
      } else if (
        event.type === 'agent_settled' &&
        this.heldAttemptMessages.length > 0
      ) {
        // No later attempt came: the held one is the turn's result.
        const held = mapPiEvent(
          {
            type: 'agent_end',
            willRetry: false,
            messages: this.heldAttemptMessages,
          },
          session.sessionId,
        );
        this.heldAttemptMessages = [];
        if (held) this.emit(held);
      }
      const mapped = mapPiEvent(event, session.sessionId);
      if (mapped) this.emit(mapped);
    });
    this.unsubscribeFromSubagents = eventBus
      ? new PiSubAgentAdapter(eventBus).onLifecycle(
          session.sessionId,
          (event) => this.emit(event),
        )
      : () => {};
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  get isStreaming(): boolean {
    return this.session.isStreaming;
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async prompt(input: RuntimeInput): Promise<void> {
    await this.session.prompt(input.text, {
      images: input.images
        ?.filter((image) => !!image.mimeType)
        .map((image) => ({
          type: 'image' as const,
          data: image.data,
          mimeType: image.mimeType || 'image/jpeg',
        })),
    });
  }

  async steer(input: RuntimeInput): Promise<void> {
    await this.session.steer(input.text);
  }

  async followUp(input: RuntimeInput): Promise<void> {
    await this.session.followUp(input.text);
  }

  async abort(): Promise<void> {
    await this.session.abort();
  }

  async compact(instructions?: string): Promise<void> {
    await this.session.compact(instructions);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeFromPi();
    this.unsubscribeFromSubagents();
    // AgentSession.dispose() emits no session_shutdown, so extensions would keep
    // their MCP children, timers and still-running subagents.
    await this.session.extensionRunner?.emit({
      type: 'session_shutdown',
      reason: 'quit',
    });
    this.session.dispose();
    this.listeners.clear();
  }
}
