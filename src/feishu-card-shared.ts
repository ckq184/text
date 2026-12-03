/**
 * Feishu card shared helpers.
 *
 * Card content builders and CardKit protocol helpers moved out of
 * `feishu-streaming-card.ts`. Shared by the streaming controller and the
 * CardKit / streaming-mode backends and multi-card manager. Dependency
 * direction is one-way: this module must never import
 * `feishu-streaming-card.js`.
 */
import * as lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'crypto';
import { logger } from './logger.js';
import { formatElapsed } from './utils.js';
import { optimizeMarkdownStyle } from './feishu-markdown-style.js';
import { buildAgentReplyCard } from './feishu-cards/builder.js';
import { CARD_ELEMENT_IDS, statusHeadline } from './feishu-cards/sections.js';

/** Extract the platform error code from both rejected SDK calls and resolved
 * error envelopes. Lark SDK versions differ in where they expose this field. */
function feishuErrorCode(value: unknown): number | undefined {
  const error = value as {
    code?: unknown;
    data?: { code?: unknown };
    response?: { data?: { code?: unknown } };
    message?: unknown;
  };
  const raw =
    error?.response?.data?.code ??
    error?.data?.code ??
    error?.code ??
    undefined;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  const match =
    typeof error?.message === 'string'
      ? error.message.match(/\b(230071|230072)\b/)
      : null;
  return match ? Number(match[1]) : undefined;
}

function isReplyInThreadUnsupported(value: unknown): boolean {
  const code = feishuErrorCode(value);
  return code === 230071 || code === 230072;
}

/**
 * Reply in a topic when requested. Some Feishu chat/message combinations
 * reject `reply_in_thread` with 230071/230072 even though an ordinary reply to
 * the same message is legal. Retry exactly once without the flag; all other
 * errors remain fail-closed and bubble to the existing degradation/fallback.
 */
export async function replyInteractiveCard(
  client: lark.Client,
  messageId: string,
  content: string,
  replyInThread: boolean,
): Promise<any> {
  const send = (inThread: boolean) =>
    client.im.message.reply({
      path: { message_id: messageId },
      data: {
        content,
        msg_type: 'interactive',
        ...(inThread ? { reply_in_thread: true } : {}),
      },
    });

  try {
    const response = await send(replyInThread);
    if (replyInThread && isReplyInThreadUnsupported(response)) {
      logger.warn(
        { messageId, code: feishuErrorCode(response) },
        'reply_in_thread unsupported for streaming card, retrying plain reply',
      );
      return send(false);
    }
    return response;
  } catch (error) {
    if (!replyInThread || !isReplyInThreadUnsupported(error)) throw error;
    logger.warn(
      { messageId, code: feishuErrorCode(error) },
      'reply_in_thread unsupported for streaming card, retrying plain reply',
    );
    return send(false);
  }
}

// ─── Code-Block-Safe Splitting ───────────────────────────────

export interface CodeBlockRange {
  open: number;
  close: number;
  lang: string;
}

/**
 * Scan text for fenced code block ranges (``` ... ```).
 */
export function findCodeBlockRanges(text: string): CodeBlockRange[] {
  const ranges: CodeBlockRange[] = [];
  const regex = /^```(\w*)\s*$/gm;
  let match: RegExpExecArray | null;
  let openMatch: RegExpExecArray | null = null;
  let openLang = '';

  while ((match = regex.exec(text)) !== null) {
    if (!openMatch) {
      openMatch = match;
      openLang = match[1] || '';
    } else {
      ranges.push({
        open: openMatch.index,
        close: match.index + match[0].length,
        lang: openLang,
      });
      openMatch = null;
      openLang = '';
    }
  }

  // Unclosed code block — treat from open to end of text
  if (openMatch) {
    ranges.push({
      open: openMatch.index,
      close: text.length,
      lang: openLang,
    });
  }

  return ranges;
}

/**
 * Check if a position falls inside any code block range.
 * Returns the range if found, null otherwise.
 */
function findContainingBlock(
  pos: number,
  ranges: CodeBlockRange[],
): CodeBlockRange | null {
  for (const r of ranges) {
    if (pos > r.open && pos < r.close) return r;
  }
  return null;
}

/**
 * Split text respecting fenced code block boundaries — never truncates inside
 * a code block without properly closing/reopening the fence.
 */
export function splitCodeBlockSafe(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    // Recompute ranges on current remaining text each iteration.
    // This handles synthetic reopeners correctly since all positions
    // are relative to `remaining`, not the original text.
    const ranges = findCodeBlockRanges(remaining);

    // Find a split point around maxLen
    let idx = remaining.lastIndexOf('\n\n', maxLen);
    if (idx < maxLen * 0.3) idx = remaining.lastIndexOf('\n', maxLen);
    if (idx < maxLen * 0.3) idx = maxLen;

    const block = findContainingBlock(idx, ranges);

    if (block) {
      // Split point is inside a code block
      if (block.open > 0 && block.open > maxLen * 0.3) {
        // Retreat to just before the code block opening
        const retreatIdx = remaining.lastIndexOf('\n', block.open);
        idx = retreatIdx > maxLen * 0.3 ? retreatIdx : block.open;
        chunks.push(remaining.slice(0, idx).trimEnd());
        remaining = remaining.slice(idx).replace(/^\n+/, '');
      } else {
        // Block starts too early to retreat — split inside but close/reopen fence
        const chunk = remaining.slice(0, idx).trimEnd() + '\n```';
        chunks.push(chunk);
        const reopener = '```' + block.lang + '\n';
        remaining = reopener + remaining.slice(idx).replace(/^\n/, '');
      }
    } else {
      chunks.push(remaining.slice(0, idx).trimEnd());
      remaining = remaining.slice(idx).replace(/^\n+/, '');
    }
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

export const CARD_MD_LIMIT = 4000;
export const CARD_SIZE_LIMIT = 25 * 1024; // Feishu limit ~30KB, 5KB safety margin

/**
 * Per-card BODY byte budget for rollover/finalize splitting. Must be measured
 * in UTF-8 BYTES, not chars: CJK is 3 bytes/char, so an 18000-CHAR budget
 * yields ~54KB cards that the Feishu ~30KB API rejects — the exact failure
 * that made long Chinese replies finalize into a zombie「生成中」card. Leaves
 * headroom under CARD_SIZE_LIMIT for the card skeleton + JSON escaping.
 */
export const FREEZE_SLICE_BYTES = 16 * 1024;

export const byteLen = (s: string): number => Buffer.byteLength(s, 'utf-8');

export function extractTitleAndBody(text: string): {
  title: string;
  body: string;
} {
  const lines = text.split('\n');
  let title = '';
  let bodyStartIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (/^#{1,3}\s+/.test(lines[i])) {
      title = lines[i].replace(/^#+\s*/, '').trim();
    } else {
      const firstLine = lines[i].replace(/[*_`#\[\]]/g, '').trim();
      title =
        firstLine.length > 40 ? firstLine.slice(0, 37) + '...' : firstLine;
    }
    bodyStartIdx = i + 1;
    break;
  }

  const body = lines.slice(bodyStartIdx).join('\n').trim();

  if (!title) title = 'Reply';

  return { title, body };
}

// ─── Shared Card Content Builder ─────────────────────────────

export interface CardContentResult {
  title: string;
  contentElements: Array<Record<string, unknown>>;
}

/**
 * Build the content elements shared by both Legacy and Schema 2.0 card builders.
 * Splits long text, handles `---` section dividers, and extracts the title.
 * Applies optimizeMarkdownStyle() for proper Feishu rendering.
 */
export function buildCardContent(
  text: string,
  splitFn: (text: string, maxLen: number) => string[],
  overrideTitle?: string,
): CardContentResult {
  const { title: extractedTitle, body } = extractTitleAndBody(text);
  const title = overrideTitle || extractedTitle;
  // When the auto-extracted title is the first line, body excludes that line so
  // we don't echo it back into the content area (issue #488). With an
  // overrideTitle the first line is ordinary content (e.g. mid-stream text on a
  // continuation card, possibly a ``` fence line) — dropping it would silently
  // lose content, so render the full text instead.
  const rendered = overrideTitle ? text : body;
  const contentToRender = rendered ? optimizeMarkdownStyle(rendered, 2) : '';
  const elements: Array<Record<string, unknown>> = [];

  if (contentToRender.length > CARD_MD_LIMIT) {
    for (const chunk of splitFn(contentToRender, CARD_MD_LIMIT)) {
      elements.push({ tag: 'markdown', content: chunk });
    }
  } else if (contentToRender) {
    // Keep --- as markdown content instead of using { tag: 'hr' }
    // because Schema 2.0 (CardKit) does not support the hr tag.
    elements.push({ tag: 'markdown', content: contentToRender });
  }

  return { title, contentElements: elements };
}

// ─── Interrupt Button Element ────────────────────────────────

/**
 * Schema 2.0 standalone button — used by every card path (legacy + CardKit).
 * Interrupting is a routine user choice, not a destructive action, so the button
 * stays a neutral `default` button. Reserve the red `danger` accent for genuine
 * error states (failed/timeout cards) so red keeps its "something went wrong"
 * meaning instead of glowing on every in-progress reply.
 */
const INTERRUPT_BUTTON_V2 = {
  tag: 'button',
  text: { tag: 'plain_text', content: '⏹ 中断回复' },
  type: 'default',
  value: { action: 'interrupt_stream' },
} as const;

// ─── Streaming Mode Constants ─────────────────────────────────

export const STREAMING_CONFIG = {
  print_frequency_ms: { default: 50 },
  print_step: { default: 2 },
  print_strategy: 'fast' as const,
};

/**
 * CardKit may accept larger values, but the official SDK uses a conservative
 * 30K live-element budget. Staying below it also leaves room for Markdown
 * fence repair and avoids a late provider rejection after a long run.
 * Finalization still renders the complete accumulated text across cards.
 */
const MAX_STREAMING_CONTENT = 30000;
export const STREAMING_PLACEHOLDER =
  '> 正在分析请求，最终结论完成后会显示在这里。';

export function limitStreamingContent(text: string): string {
  if (text.length <= MAX_STREAMING_CONTENT) return text;
  const hint = '\n\n> ⚠️ 内容较长，完成后将展示完整结果';
  // Reserve space for splitCodeBlockSafe's synthetic closing fence.
  const [head] = splitCodeBlockSafe(
    text,
    MAX_STREAMING_CONTENT - hint.length - 16,
  );
  return `${head}${hint}`;
}

// ─── Tool Progress & Elapsed Helpers ─────────────────────────

/** Extended tool call state with timing and parameter summary */
export interface ToolCallState {
  name: string;
  status: 'running' | 'complete' | 'error';
  startTime: number;
  toolInputSummary?: string;
  /** When wrapping a Skill, the concrete skill name for display. */
  skillName?: string;
  /** Raw tool input, needed for AskUserQuestion structured rendering. */
  toolInput?: Record<string, unknown>;
}

export interface TaskRunState {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'error' | 'backgrounded';
  subagentType?: string;
  summary?: string;
  updatedAt: number;
}

/** Extra metadata a caller can attach to a running tool call. */
export interface ToolCallMeta {
  skillName?: string;
  toolInput?: Record<string, unknown>;
}

// ─── Auxiliary State & Builder ────────────────────────────────

export const MAX_THINKING_CHARS = 2000;

const MAX_TOOL_DISPLAY = 5;
const MAX_TOOL_SUMMARY_CHARS = 60;
const MAX_ELEMENT_CHARS = 4000;

export interface AuxiliaryState {
  thinkingText: string;
  isThinking: boolean;
  toolCalls: Map<string, ToolCallState>;
  systemStatus: string | null;
  recentEvents: Array<{ text: string }>;
  tasks: Map<string, TaskRunState>;
}

/**
 * Build auxiliary markdown elements for the streaming card.
 * Returns elements to insert before and after the main text content.
 */
export function buildAuxiliaryElements(aux: AuxiliaryState): {
  before: Array<Record<string, unknown>>;
  after: Array<Record<string, unknown>>;
} {
  const before: Array<Record<string, unknown>> = [];
  const after: Array<Record<string, unknown>> = [];

  // ① System Status
  if (aux.systemStatus) {
    before.push({
      tag: 'markdown',
      content: `⏳ ${aux.systemStatus}`.slice(0, MAX_ELEMENT_CHARS),
      text_size: 'notation',
    });
  }

  // ② Thinking — v2-styled with text_tag + blockquote so the legacy degraded
  // path mirrors the structured thinking panel used in streaming mode.
  if (aux.isThinking && aux.thinkingText) {
    const truncated =
      aux.thinkingText.length > MAX_THINKING_CHARS
        ? '…' + aux.thinkingText.slice(-(MAX_THINKING_CHARS - 1))
        : aux.thinkingText;
    const quoted = truncated
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>'))
      .join('\n');
    before.push({
      tag: 'markdown',
      content:
        `<text_tag color='blue'>思考中</text_tag> 🧠 <font color='grey'>正在推理…</font>\n${quoted}`.slice(
          0,
          MAX_ELEMENT_CHARS,
        ),
      text_size: 'notation',
    });
  } else if (aux.isThinking) {
    before.push({
      tag: 'markdown',
      content:
        "<text_tag color='blue'>思考中</text_tag> 🧠 <font color='grey'>正在推理…</font>",
      text_size: 'notation',
    });
  }

  // ③ Active Tools (running first, then recent completed, max MAX_TOOL_DISPLAY)
  const now = Date.now();
  const running: Array<[string, ToolCallState]> = [];
  const completed: Array<[string, ToolCallState]> = [];
  for (const [id, tc] of aux.toolCalls) {
    if (tc.status === 'running') running.push([id, tc]);
    else completed.push([id, tc]);
  }
  // Show running tools first, fill remaining slots with latest completed
  const display = [
    ...running,
    ...completed.slice(-Math.max(0, MAX_TOOL_DISPLAY - running.length)),
  ].slice(0, MAX_TOOL_DISPLAY);

  if (display.length > 0) {
    const lines = display.map(([, tc]) => {
      const icon =
        tc.status === 'running' ? '🔄' : tc.status === 'complete' ? '✅' : '❌';
      const elapsed = formatElapsed(now - tc.startTime);
      let summary = '';
      if (tc.toolInputSummary) {
        const s =
          tc.toolInputSummary.length > MAX_TOOL_SUMMARY_CHARS
            ? tc.toolInputSummary.slice(0, MAX_TOOL_SUMMARY_CHARS) + '...'
            : tc.toolInputSummary;
        summary = `  ${s}`;
      }
      return `${icon} \`${tc.name}\` (${elapsed})${summary}`;
    });
    before.push({
      tag: 'markdown',
      content: lines.join('\n').slice(0, MAX_ELEMENT_CHARS),
      text_size: 'notation',
    });
  }

  // ④ Task / sub-agent status
  if (aux.tasks.size > 0) {
    const tasks = Array.from(aux.tasks.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 8);
    const lines = tasks.map((task) => {
      const icon =
        task.status === 'running'
          ? '🔄'
          : task.status === 'completed'
            ? '✅'
            : task.status === 'backgrounded'
              ? '🌙'
              : '❌';
      const type = task.subagentType
        ? ` <font color='grey'>${task.subagentType}</font>`
        : '';
      const summary = task.summary
        ? `\n  <font color='grey'>${task.summary.slice(0, 160)}</font>`
        : '';
      return `${icon} **${task.title.slice(0, 80)}**${type}${summary}`;
    });
    before.push({
      tag: 'markdown',
      content: `🤖 **子 Agent / Task**\n${lines.join('\n')}`.slice(
        0,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  // ⑤ Recent Events (call trace)
  if (aux.recentEvents.length > 0) {
    const lines = aux.recentEvents.map((e) => `- ${e.text}`);
    after.push({
      tag: 'markdown',
      content: `📝 **调用轨迹**\n${lines.join('\n')}`.slice(
        0,
        MAX_ELEMENT_CHARS,
      ),
      text_size: 'notation',
    });
  }

  return { before, after };
}

// ─── Legacy Card Builder (Schema 2.0, im.v1.message.patch path) ──────
//
// Used when CardKit streaming_mode / updateCard are unavailable and we fall
// back to patching the full interactive card JSON via im.v1.message.patch.
// The shape is v2 throughout — no `action`/`note` containers, no
// `wide_screen_mode` — so Feishu clients render it with the same look as the
// CardKit-driven path. Layout stays flat (no collapsible panels) because each
// patch resends the full card JSON and we want payloads to stay small.

export function buildStreamingCard(
  text: string,
  state: 'streaming' | 'completed' | 'aborted',
  footerNote?: string,
): object {
  // Terminal states delegate to the structured v2 builder, which drives the
  // header off status: `done` drops the header so short replies aren't reduced
  // to a truncated title (issue #488), while `aborted`→warning keeps an orange
  // status header. Body, metadata slot and grey-notation footer match every
  // other reply.
  if (state === 'completed') {
    return buildAgentReplyCard({
      status: 'done',
      text,
      footer: footerNote,
    });
  }
  if (state === 'aborted') {
    return buildAgentReplyCard({
      status: 'warning',
      text,
      footer: footerNote,
    });
  }

  // Streaming state — flat v2 layout for cheap full-card patches. The header is
  // a fixed status word ("生成中"), never the reply's first line: keeping the
  // body intact (first line stays in MAIN_CONTENT) means the streaming→terminal
  // transition no longer shuffles the first line between header and body.
  const optimized = optimizeMarkdownStyle(text || STREAMING_PLACEHOLDER, 2);
  const streamingTitle = statusHeadline('running');
  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: optimized,
      element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
    },
    { ...INTERRUPT_BUTTON_V2, element_id: CARD_ELEMENT_IDS.INTERRUPT_BTN },
    {
      tag: 'markdown',
      content: '⏳ 生成中...',
      element_id: CARD_ELEMENT_IDS.STATUS_NOTE,
      text_size: 'notation',
    },
  ];
  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: footerNote,
      text_size: 'notation',
      element_id: CARD_ELEMENT_IDS.FOOTER_NOTE,
    });
  }
  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      summary: { content: streamingTitle },
    },
    header: {
      title: { tag: 'plain_text', content: streamingTitle },
      template: 'blue',
    },
    body: { elements },
  };
}

// ─── Schema 2.0 Card Builder ─────────────────────────────────

export type Schema2State = 'streaming' | 'completed' | 'aborted' | 'frozen';

const SCHEMA2_NOTE_MAP: Record<Schema2State, string> = {
  streaming: '⏳ 生成中...',
  completed: '',
  aborted: '⚠️ 已中断',
  frozen: '',
};

const SCHEMA2_HEADER_MAP: Record<Schema2State, string> = {
  streaming: 'blue',
  completed: 'violet',
  aborted: 'orange',
  frozen: 'grey',
};

export function buildSchema2Card(
  text: string,
  state: Schema2State,
  titlePrefix = '',
  overrideTitle?: string,
  auxiliaryState?: AuxiliaryState,
  footerNote?: string,
): object {
  const { title, contentElements } = buildCardContent(
    text,
    splitCodeBlockSafe,
    overrideTitle,
  );
  if (
    state === 'streaming' &&
    text === STREAMING_PLACEHOLDER &&
    contentElements.length === 0
  ) {
    contentElements.push({
      tag: 'markdown',
      content: STREAMING_PLACEHOLDER,
      element_id: CARD_ELEMENT_IDS.MAIN_CONTENT,
    });
  }
  const displayTitle = titlePrefix ? `${titlePrefix}${title}` : title;

  // Build final elements array with auxiliary sections
  const elements: Array<Record<string, unknown>> = [];

  if (auxiliaryState) {
    const { before, after } = buildAuxiliaryElements(auxiliaryState);
    elements.push(...before);
    elements.push(...contentElements);
    elements.push(...after);
  } else {
    elements.push(...contentElements);
  }

  if (state === 'streaming') {
    elements.push(INTERRUPT_BUTTON_V2);
  }

  if (SCHEMA2_NOTE_MAP[state]) {
    elements.push({
      tag: 'markdown',
      content: SCHEMA2_NOTE_MAP[state],
      text_size: 'notation',
    });
  }

  if (footerNote) {
    elements.push({
      tag: 'markdown',
      content: footerNote,
      text_size: 'notation',
    });
  }

  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
      summary: { content: displayTitle },
    },
    header: {
      title: { tag: 'plain_text', content: displayTitle },
      template: SCHEMA2_HEADER_MAP[state],
    },
    body: { elements },
  };
}

// ─── CardKit Protocol Helpers ────────────────────────────────

export function quickHash(data: string): string {
  return createHash('md5').update(data).digest('hex');
}

export class CardKitRejectedError extends Error {
  readonly code: number;

  constructor(operation: string, code: number, message: string) {
    super(
      `${operation} was rejected by CardKit (code=${code}, msg=${message})`,
    );
    this.name = 'CardKitRejectedError';
    this.code = code;
  }
}

export function assertCardKitAcknowledged(
  response: unknown,
  operation: string,
): void {
  const envelope = response as { code?: unknown; msg?: unknown } | undefined;
  if (
    envelope?.code !== undefined &&
    envelope.code !== null &&
    Number(envelope.code) !== 0
  ) {
    throw new CardKitRejectedError(
      operation,
      Number(envelope.code),
      String(envelope.msg ?? ''),
    );
  }
}

export function cardMutationUuid(
  cardId: string,
  sequence: number,
  operation: string,
  payloadHash: string,
): string {
  return `hc_${quickHash(`${cardId}:${sequence}:${operation}:${payloadHash}`)}`;
}

export function collectElementContentHashes(
  value: unknown,
  hashes: Map<string, string>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectElementContentHashes(item, hashes);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (
    typeof record.element_id === 'string' &&
    typeof record.content === 'string'
  ) {
    hashes.set(record.element_id, quickHash(record.content));
  }
  for (const child of Object.values(record)) {
    collectElementContentHashes(child, hashes);
  }
}
