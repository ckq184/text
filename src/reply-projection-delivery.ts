import type { StreamingSession } from './im-channel.js';
import { logger } from './logger.js';
import {
  buildInterruptedReply,
  buildSteeredReply,
  buildStoppedReply,
} from './reply-finalization.js';

/**
 * 回复投影投递，主对话与对话型 Agent 共用：建文案 → 卡收口 → 落库 →
 * 状态收口 → cursor 提交。
 *
 * 两侧差异经参数注入：
 * - 持久化：主对话经 sendMessage 产出 outcome（sendToIM:false + messageMeta）；
 *   对话型 Agent 经 storeMessageDirect + broadcastNewMessage 直投；
 * - commitCursor：主对话在中断路径不直接提交，由外层裁决；对话型 Agent
 *   直接提交。
 */

/** Footer of a streaming card whose turn was cut short by 立即发送 (steer). */
export const STEERED_CARD_REASON = '已被新消息打断，回复见下一张卡片';

export interface InterruptedStreamPersistInput {
  steered: boolean;
  accumulatedText: string;
  /** 只有主对话传入。 */
  stoppedThinking?: string;
  session?: StreamingSession;
  /** 持久化后端注入：A sendMessage(sendToIM:false)；B storeDirect+broadcast。 */
  persist: (interruptedText: string) => Promise<void>;
  /** 落库后的状态收口：旗标（A sentReply / B agentInterruptFinalized）、快照
   * 清理、累积文本清零——闭包变量归调用方。 */
  onPersisted: () => void;
  commitCursor: () => void;
  logContext: (err: unknown) => Record<string, unknown>;
  logMessage: string;
}

/** M25：中断状态事件到达时立即保存已输出内容（runner 中断后不退出进程，
 * finally 不会执行，必须在此处立即保存）。 */
export async function persistInterruptedStreamText(
  input: InterruptedStreamPersistInput,
): Promise<void> {
  const {
    steered,
    accumulatedText,
    stoppedThinking,
    session,
    persist,
    onPersisted,
    commitCursor,
    logContext,
    logMessage,
  } = input;
  const interruptedText = steered
    ? buildSteeredReply(accumulatedText)
    : buildStoppedReply(accumulatedText, stoppedThinking);
  try {
    if (session?.isActive()) {
      if (steered) {
        // NEW-03: complete() headed the superseded card 「已完成」 over half a
        // sentence. A steer interrupts this turn; say so on the card.
        await session.abort(STEERED_CARD_REASON).catch(() => {});
      } else {
        await session.abort('已停止').catch(() => {});
      }
    }
    if (interruptedText) {
      await persist(interruptedText);
    }
    onPersisted();
    commitCursor();
  } catch (err) {
    logger.warn(logContext(err), logMessage);
  }
}

export interface InterruptedTextExitSaveInput {
  /** A：wasInterrupted && !alreadySavedByShutdown（shutdown 去重）；B：wasInterrupted。 */
  guard: boolean;
  steered: boolean;
  accumulatedText: string;
  /** 只有主对话传入。 */
  stoppedThinking?: string;
  persist: (interruptedText: string) => Promise<void>;
  /** A：sentReply = true；B：agentInterruptFinalized = true（均在无文本时也置位）。 */
  onPersisted: () => void;
  logContext: (err: unknown) => Record<string, unknown>;
  logMessage: string;
}

/** M37：finally 保存中断内容到数据库 + 广播到 Web（落库后端经 persist 注入）。 */
export async function saveInterruptedTextOnExit(
  input: InterruptedTextExitSaveInput,
): Promise<void> {
  const {
    guard,
    steered,
    accumulatedText,
    stoppedThinking,
    persist,
    onPersisted,
    logContext,
    logMessage,
  } = input;
  if (!guard) return;
  const interruptedText = steered
    ? buildSteeredReply(accumulatedText)
    : buildStoppedReply(accumulatedText, stoppedThinking);
  try {
    if (interruptedText) {
      await persist(interruptedText);
    }
    onPersisted();
  } catch (err) {
    logger.warn(logContext(err), logMessage);
  }
}

export interface FallbackPartialSaveInput {
  /** A：!sentReply && !alreadySavedByShutdown && accText.trim()；B：
   * publishesFrameworkAnswer && !isCursorCommitted() && accText.trim()。 */
  guard: boolean;
  accumulatedText: string;
  /** 只有主对话传入。 */
  interruptedThinking?: string;
  persist: (partialReply: string) => Promise<void>;
  /** 主对话在此置 sentReply；对话型 Agent 不需要。 */
  onPersisted?: () => void;
  /** B 侧静态 IM 兜底子步骤（sendImWithRetry + outbox token）；A 无。 */
  afterPersisted?: (partialReply: string) => Promise<void>;
  logContext: (err: unknown) => Record<string, unknown>;
  logMessage: string;
}

/** M38：兜底保存——进程异常退出导致累积文本未持久化。 */
export async function saveFallbackPartialTextOnExit(
  input: FallbackPartialSaveInput,
): Promise<void> {
  const {
    guard,
    accumulatedText,
    interruptedThinking,
    persist,
    onPersisted,
    afterPersisted,
    logContext,
    logMessage,
  } = input;
  if (!guard) return;
  try {
    const partialReply = buildInterruptedReply(
      accumulatedText,
      interruptedThinking,
    );
    await persist(partialReply);
    onPersisted?.();
    await afterPersisted?.(partialReply);
  } catch (err) {
    logger.warn(logContext(err), logMessage);
  }
}
