import type { ContainerOutput } from './container-runner.js';
import { ChannelTurnRuntime } from './channel-turn-runtime.js';
import type { ActiveChannelOutboxScope } from './channel-outbox-runtime-scope.js';
import { getUncertainChannelOutboxForTurn } from './channel-reliability-store.js';
import { resolveContainerOutputInputTurnId } from './channel-output-correlation.js';
import { logger } from './logger.js';
import { STEERED_CARD_REASON } from './reply-projection-delivery.js';
import type { StreamingSession } from './im-channel.js';

/**
 * 渠道回合（ChannelTurnRuntime 集合）的收尾编排，主对话与对话型 Agent 共用。
 *
 * 两侧差异经参数注入：
 * - complete 台账载荷键：主对话写 sentReply，对话型 Agent 写 replyDelivered。
 *   两个名字都已落库，经 completePayloadKey 保留，不统一、不做兼容读取；
 * - runtime/scope/ack/rejected 四张表与 healthy 集合由调用方持有（按引用读写）；
 * - manual-reconciliation 通知与指标清理经回调注入；日志文案与字段参数化。
 */

export interface ChannelManualReconciliationNoticeArgs {
  targetJid: string;
  runtime: ChannelTurnRuntime;
  presentation: 'default' | 'native';
  route: {
    provider: string;
    accountId: string;
    sourceJid: string;
    chatId: string;
    rootId?: string | null;
    threadId?: string | null;
  };
}

export interface CompleteChannelRuntimesInput {
  result: ContainerOutput;
  runtimes: Map<string, ChannelTurnRuntime>;
  scopesByInput: Map<string, ActiveChannelOutboxScope>;
  ackByInput: Map<string, boolean>;
  markHealthyInput: (inputId: string) => void;
  clearIndicatorForInput: (inputId: string) => Promise<void>;
  onNeedsManualReconciliation: () => void;
  deliverManualReconciliationNotice: (
    args: ChannelManualReconciliationNoticeArgs,
  ) => Promise<boolean>;
  presentation: 'default' | 'native';
  fallbackInputId: string;
  publishesAnswer: boolean;
  /** 分歧②：A='sentReply' / B='replyDelivered'（保留原名，不统一）。 */
  completePayloadKey: 'sentReply' | 'replyDelivered';
  baseLogContext: Record<string, unknown>;
  refusalLogMessage: string;
  terminalFailureLogMessage: string;
}

export async function completeChannelTurnRuntimesForOutput(
  input: CompleteChannelRuntimesInput,
): Promise<boolean> {
  const { result } = input;
  if (!result.inputTurnCompleted) return false;
  let allCompleted = true;
  const inputIds = result.ipcReceipts?.length
    ? result.ipcReceipts.map((receipt) => receipt.deliveryId)
    : [result.inputTurnId ?? input.fallbackInputId];
  for (const inputId of inputIds) {
    input.markHealthyInput(inputId);
    const runtime = input.runtimes.get(inputId);
    if (!runtime) {
      await input.clearIndicatorForInput(inputId);
      continue;
    }
    const uncertainDelivery = getUncertainChannelOutboxForTurn(runtime.runId);
    if (uncertainDelivery) {
      input.onNeedsManualReconciliation();
      const interrupted = runtime.interrupt(
        `Channel delivery ${uncertainDelivery.id} is uncertain; manual reconciliation required`,
      );
      const exactScope = input.scopesByInput.get(inputId);
      const notified = exactScope?.chatId
        ? await input.deliverManualReconciliationNotice({
            targetJid: exactScope.sourceJid,
            runtime,
            presentation: input.presentation,
            route: { ...exactScope, chatId: exactScope.chatId },
          })
        : false;
      if (interrupted && notified) {
        await input.clearIndicatorForInput(inputId);
        runtime.dispose();
        input.runtimes.delete(inputId);
      } else {
        allCompleted = false;
      }
      continue;
    }
    const utteranceDelivered = input.ackByInput.get(inputId) === true;
    if (input.publishesAnswer && !utteranceDelivered) {
      allCompleted = false;
      logger.error(
        {
          ...input.baseLogContext,
          inputTurnId: inputId,
          runId: runtime.runId,
        },
        input.refusalLogMessage,
      );
      continue;
    }
    const ledgerPayload =
      input.completePayloadKey === 'sentReply'
        ? { sentReply: utteranceDelivered }
        : { replyDelivered: utteranceDelivered };
    const completed =
      runtime.markFinalizing() &&
      runtime.complete({
        cursorCommitted: true,
        ...ledgerPayload,
        silent: !utteranceDelivered,
        inputTurnId: inputId,
      });
    if (completed) {
      // Keep the immutable scope projection until the whole warm runner
      // exits. A late duplicate SDK callback for this already-completed
      // input must still resolve the same delivered Outbox item instead of
      // falling back to an ungoverned legacy send.
      await input.clearIndicatorForInput(inputId);
      runtime.dispose();
      input.runtimes.delete(inputId);
    } else {
      allCompleted = false;
      logger.error(
        {
          ...input.baseLogContext,
          inputTurnId: inputId,
          runId: runtime.runId,
          durabilityFailure: runtime.hasDurabilityFailure,
          lostFence: runtime.hasLostFence,
        },
        input.terminalFailureLogMessage,
      );
    }
  }
  return allCompleted;
}

export interface ChannelScopeForOutputInput {
  result: ContainerOutput;
  scopesByInput: Map<string, ActiveChannelOutboxScope>;
  rejectedInputTurns: Set<string>;
  fallbackInputId: string;
}

export interface ChannelScopeForOutputResult {
  inputId: string;
  scope?: ActiveChannelOutboxScope;
  rejected: boolean;
}

export function resolveChannelScopeForOutput(
  input: ChannelScopeForOutputInput,
): ChannelScopeForOutputResult {
  const inputIds = input.result.ipcReceipts?.length
    ? input.result.ipcReceipts.map((receipt) => receipt.deliveryId)
    : [];
  const inputId = resolveContainerOutputInputTurnId(
    input.result,
    input.fallbackInputId,
  );
  return {
    inputId,
    scope: input.scopesByInput.get(inputId),
    rejected: inputIds.some((id) => input.rejectedInputTurns.has(id)),
  };
}

/**
 * NEW-01: a deliberate steer or Stop owns the interrupted input. Settle its
 * channel turn as cancelled when the runner acknowledges the interrupt, instead
 * of leaving it `running` until the warm runner exits and then releasing it to
 * `retry_wait` (which could replay that message). Aborting the card session also
 * closes the durable record of a card which was never sent. A turn with an
 * uncertain provider side effect is left for end-of-run manual reconciliation.
 */
export async function cancelInterruptedChannelTurns(input: {
  runtimes: Map<string, ChannelTurnRuntime>;
  sessions: Map<string, { session: Pick<StreamingSession, 'abort'> }>;
  output: Pick<ContainerOutput, 'inputTurnId' | 'ipcReceipts'>;
  fallbackInputId: string;
  steered: boolean;
  clearIndicatorForInput: (inputId: string) => Promise<void>;
}): Promise<void> {
  const inputIds = input.output.ipcReceipts?.length
    ? input.output.ipcReceipts.map((receipt) => receipt.deliveryId)
    : [input.output.inputTurnId ?? input.fallbackInputId];
  for (const inputId of inputIds) {
    const runtime = input.runtimes.get(inputId);
    if (!runtime) continue;
    if (getUncertainChannelOutboxForTurn(runtime.runId)) continue;
    await input.sessions
      .get(inputId)
      ?.session.abort(input.steered ? STEERED_CARD_REASON : '已停止')
      .catch((err) =>
        logger.warn({ err, inputId }, 'Failed to abort interrupted card'),
      );
    const reason = input.steered ? 'Superseded by steer' : 'Stopped by user';
    if (!runtime.cancel(reason)) continue;
    await input.clearIndicatorForInput(inputId);
    runtime.dispose();
    input.runtimes.delete(inputId);
  }
}

/** Undo a warm admission whose IPC publish failed. */
export function releaseWarmAdmissionRuntime(
  { runtime, lifecycle }: { runtime?: ChannelTurnRuntime; lifecycle?: object },
  retryReason: string,
  interruptReason: string,
): void {
  if (!runtime) return;
  if (!lifecycle || runtime.rollbackUnpublishedStreamingCardReservation()) {
    runtime.retry(retryReason);
  } else {
    runtime.interrupt(interruptReason);
  }
  runtime.dispose();
}
