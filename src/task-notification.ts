import {
  finalizeDeliveredGroupTaskRun,
  recordTaskRunNotificationReceipt,
  replaceTaskRunNotificationReceipt,
  TaskRunAtomicNotificationPayload,
  TaskRunNotificationPayload,
  TaskRunNotificationReceipt,
} from './db.js';
import { ContainerOutput } from './container-runner.js';
import { logger } from './logger.js';
import { ClaimedTaskRun, TaskRunNotificationSummary } from './types.js';
import type { SchedulerDependencies } from './task-scheduler.js';

export interface TaskNotificationDeliveryAttempt {
  channel: string;
  payload: TaskRunAtomicNotificationPayload;
  deliver: () => Promise<boolean>;
}

/** Build durable retry work when image IPC processing fails before delivery
 * has been safely settled. The original workspace image remains the source of
 * truth; the retry payload stores only a workspace-relative path. */
export function buildFailedTaskImageNotification(input: {
  targetJids: string[];
  workspaceFolder: string;
  filePath: string;
  mimeType: string;
  caption?: string;
  fileName?: string;
  error: unknown;
  getChannel: (jid: string) => string | null;
}):
  | {
      receipt: TaskRunNotificationReceipt;
      payload: TaskRunNotificationPayload;
    }
  | undefined {
  const targets = [...new Set(input.targetJids)];
  if (targets.length === 0 || !input.filePath) return undefined;
  const items = targets.map(
    (targetJid): TaskRunAtomicNotificationPayload => ({
      kind: 'im_image',
      targetJid,
      workspaceFolder: input.workspaceFolder,
      filePath: input.filePath,
      mimeType: input.mimeType,
      caption: input.caption,
      fileName: input.fileName,
    }),
  );
  const channels = [
    ...new Set(targets.map((jid) => input.getChannel(jid) ?? jid)),
  ];
  return {
    receipt: {
      status: 'failed',
      summary: {
        attempted: targets.length,
        succeeded: 0,
        failed: targets.length,
        failed_channels: channels,
      },
      error:
        input.error instanceof Error
          ? input.error.message
          : String(input.error),
    },
    payload: items.length === 1 ? items[0] : { kind: 'batch', items: items },
  };
}

/**
 * Settle required scheduled-task deliveries using explicit boolean ACKs.
 * A resolved `false` is a failure (not an acknowledgement); only failed
 * concrete payloads are returned for notification-only retry.
 */
export async function settleTaskNotificationDeliveries(
  attempts: TaskNotificationDeliveryAttempt[],
): Promise<{
  receipt: TaskRunNotificationReceipt;
  retryPayload?: TaskRunNotificationPayload;
}> {
  if (attempts.length === 0) {
    return {
      receipt: {
        status: 'skipped',
        summary: {
          attempted: 0,
          succeeded: 0,
          failed: 0,
          failed_channels: [],
        },
      },
    };
  }

  const outcomes = await Promise.all(
    attempts.map(async (attempt) => {
      try {
        return { attempt, success: (await attempt.deliver()) === true };
      } catch (error) {
        return { attempt, success: false, error };
      }
    }),
  );
  const failed = outcomes.filter((outcome) => !outcome.success);
  const failedChannels = [
    ...new Set(failed.map((outcome) => outcome.attempt.channel)),
  ];
  const succeeded = outcomes.length - failed.length;
  const failedPayloads = failed.map((outcome) => outcome.attempt.payload);
  const retryPayload =
    failedPayloads.length === 0
      ? undefined
      : failedPayloads.length === 1
        ? failedPayloads[0]
        : ({ kind: 'batch', items: failedPayloads } as const);
  const errorMessages = failed
    .map((outcome) =>
      'error' in outcome
        ? outcome.error instanceof Error
          ? outcome.error.message
          : String(outcome.error)
        : null,
    )
    .filter(Boolean);

  return {
    receipt: {
      status:
        failed.length === 0
          ? 'success'
          : succeeded > 0
            ? 'partial_failed'
            : 'failed',
      summary: {
        attempted: outcomes.length,
        succeeded,
        failed: failed.length,
        failed_channels: failedChannels,
      },
      error:
        failed.length > 0
          ? errorMessages.join('; ') ||
            `Notification delivery failed: ${failedChannels.join(', ')}`
          : null,
    },
    retryPayload,
  };
}

function mergeNotificationReceipts(
  current: TaskRunNotificationReceipt | null,
  next: TaskRunNotificationReceipt,
): TaskRunNotificationReceipt {
  if (!current) return next;
  const failedChannels = [
    ...new Set([
      ...current.summary.failed_channels,
      ...next.summary.failed_channels,
    ]),
  ];
  const summary: TaskRunNotificationSummary = {
    attempted: current.summary.attempted + next.summary.attempted,
    succeeded: current.summary.succeeded + next.summary.succeeded,
    failed: current.summary.failed + next.summary.failed,
    failed_channels: failedChannels,
  };
  const status =
    summary.failed === 0
      ? summary.attempted === 0
        ? 'skipped'
        : 'success'
      : summary.succeeded > 0
        ? 'partial_failed'
        : 'failed';
  return {
    status,
    summary,
    error: [current.error, next.error].filter(Boolean).join('; ') || null,
  };
}

function failedNotificationReceipt(
  channel: string,
  error: unknown,
): TaskRunNotificationReceipt {
  return {
    status: 'failed',
    summary: {
      attempted: 1,
      succeeded: 0,
      failed: 1,
      failed_channels: [channel],
    },
    error: error instanceof Error ? error.message : String(error),
  };
}

export function trackTaskRunNotifications(
  claim: ClaimedTaskRun,
  deps: SchedulerDependencies,
): {
  deps: SchedulerDependencies;
  receipt: () => TaskRunNotificationReceipt | null;
  deferredReceipt: () => TaskRunNotificationReceipt | null;
  hasUnconfirmedAttempt: () => boolean;
} {
  let aggregate: TaskRunNotificationReceipt | null = null;
  let deferred: TaskRunNotificationReceipt | null = null;
  let unconfirmed = false;
  const directlyDeliveredJids = new Set<string>();
  let pendingDirectFailure:
    | {
        jid: string;
        receipt: TaskRunNotificationReceipt;
        payload: TaskRunNotificationPayload;
      }
    | undefined;
  const record = (
    receipt: TaskRunNotificationReceipt,
    payload?: TaskRunNotificationPayload,
  ) => {
    aggregate = mergeNotificationReceipts(aggregate, receipt);
    if (receipt.status === 'failed' || receipt.status === 'partial_failed') {
      const retryPayload = payload
        ? payload.kind === 'batch'
          ? payload
          : retryPayloadForReceipt(payload, receipt)
        : undefined;
      // Failure recovery must survive a process crash before the execution
      // lease is finalized. Generation-aware completion will preserve this
      // payload and merge any later success receipt instead of overwriting it.
      recordTaskRunNotificationReceipt(claim.id, receipt, retryPayload);
    } else {
      deferred = mergeNotificationReceipts(deferred, receipt);
    }
  };
  const trackPersistedReceipt = (receipt: TaskRunNotificationReceipt) => {
    aggregate = mergeNotificationReceipts(aggregate, receipt);
  };

  const trackedDeps: SchedulerDependencies = {
    ...deps,
    sendMessage: async (jid, text, options) => {
      const payload: TaskRunNotificationPayload = {
        kind: 'send_message',
        chatJid: jid,
        text,
        sendOptions: options,
      };
      try {
        const result = await deps.sendMessage(jid, text, options);
        directlyDeliveredJids.add(jid);
        if (pendingDirectFailure?.jid === jid) pendingDirectFailure = undefined;
        record({
          status: 'success',
          summary: {
            attempted: 1,
            succeeded: 1,
            failed: 0,
            failed_channels: [],
          },
        });
        return result;
      } catch (err) {
        directlyDeliveredJids.delete(jid);
        const receipt = failedNotificationReceipt(jid, err);
        // Persist before returning to Agent/script work: the process may crash
        // or continue running for a long time before the owner fallback/finish.
        recordTaskRunNotificationReceipt(claim.id, receipt, payload);
        pendingDirectFailure = {
          jid,
          receipt,
          payload,
        };
        // Notification transport is independent of execution. The durable
        // retry payload above owns recovery; do not turn successful script or
        // Agent work into an execution failure.
        return undefined;
      }
    },
    storeResultAndNotify: deps.storeResultAndNotify
      ? async (chatJid, text, options) => {
          // ownerId is the signal that this call performs external task
          // notification. The scheduled_task_result call is the canonical Web
          // projection: it is still a durable side effect, but it must never
          // trigger or validate an Agent-owned external tool such as
          // feishu-cli. Other ownerless writes are ephemeral task-session
          // audit rows and are cleaned with that isolated session.
          if (
            !options.ownerId &&
            options.sourceKind === 'scheduled_task_result'
          ) {
            const payload: TaskRunNotificationPayload = {
              kind: 'workspace_result',
              chatJid,
              text,
              options: {
                ...options,
                sourceKind: options.sourceKind,
                // Unlike an IM-only retry, a workspace projection retry must
                // replay the idempotent DB/Web write.
                skipStore: false,
              },
            };
            try {
              await deps.storeResultAndNotify!(chatJid, text, options);
              // A normal Web projection is not an external notification, so
              // keep the notification ledger's usual `skipped` semantics.
              // Only failures enter the ledger because they carry durable
              // repair work that operators must be able to observe.
              return undefined;
            } catch (err) {
              const receipt = failedNotificationReceipt(
                `workspace:${chatJid}`,
                err,
              );
              record(receipt, payload);
              throw err;
            }
          }
          if (!options.ownerId) {
            return deps.storeResultAndNotify!(chatJid, text, options);
          }
          const payload: TaskRunNotificationPayload = {
            kind: 'store_result_and_notify',
            chatJid,
            text,
            options: {
              ...options,
              sourceKind: options.sourceKind,
              // The first attempt already persisted the task result. Durable
              // retry must only redeliver notification, never duplicate chat.
              skipStore: true,
              sourceAlreadyDelivered: directlyDeliveredJids.has(chatJid),
            },
          };
          try {
            const receipt = await deps.storeResultAndNotify!(chatJid, text, {
              ...options,
              sourceAlreadyDelivered: directlyDeliveredJids.has(chatJid),
            });
            const directFailure =
              pendingDirectFailure?.jid === chatJid
                ? pendingDirectFailure
                : undefined;
            if (directFailure) pendingDirectFailure = undefined;
            if (receipt && receipt.summary.attempted > 0) {
              if (directFailure) {
                // Atomically consume only the provisional source retry item.
                // Unrelated IPC/channel failures remain durable.
                const replaced = replaceTaskRunNotificationReceipt(
                  claim.id,
                  directFailure.receipt,
                  directFailure.payload,
                  receipt,
                  receipt.status === 'failed' ||
                    receipt.status === 'partial_failed'
                    ? retryPayloadForReceipt(payload, receipt)
                    : undefined,
                );
                if (!replaced) {
                  logger.warn(
                    { runId: claim.id, chatJid },
                    'Failed to atomically replace provisional source notification failure',
                  );
                }
                trackPersistedReceipt(receipt);
              } else {
                record(receipt, payload);
              }
            } else if (directFailure) {
              // No fallback attempt occurred; the source failure was already
              // persisted at catch time and remains the exact retry work.
              trackPersistedReceipt(directFailure.receipt);
            } else if (receipt) {
              record(receipt, payload);
            } else {
              unconfirmed = true;
            }
            return receipt;
          } catch (err) {
            const directFailure =
              pendingDirectFailure?.jid === chatJid
                ? pendingDirectFailure
                : undefined;
            if (directFailure) {
              pendingDirectFailure = undefined;
            }
            const receipt = failedNotificationReceipt(chatJid, err);
            if (directFailure) {
              replaceTaskRunNotificationReceipt(
                claim.id,
                directFailure.receipt,
                directFailure.payload,
                receipt,
                retryPayloadForReceipt(payload, receipt),
              );
              trackPersistedReceipt(receipt);
            } else {
              record(receipt, payload);
            }
            throw err;
          }
        }
      : undefined,
  };
  return {
    deps: trackedDeps,
    receipt: () => {
      if (pendingDirectFailure) {
        const pending = pendingDirectFailure;
        pendingDirectFailure = undefined;
        // Already durable from sendMessage's catch; only add it to the
        // execution-local aggregate used to choose the final run state.
        trackPersistedReceipt(pending.receipt);
      }
      return aggregate;
    },
    deferredReceipt: () => deferred,
    hasUnconfirmedAttempt: () => unconfirmed,
  };
}

function retryPayloadForReceipt(
  payload: TaskRunAtomicNotificationPayload,
  receipt: TaskRunNotificationReceipt,
): TaskRunAtomicNotificationPayload {
  if (
    payload.kind !== 'store_result_and_notify' ||
    !payload.options ||
    receipt.summary.failed_channels.length === 0
  ) {
    return payload;
  }
  const knownChannelTypes = new Set(['feishu', 'qq', 'wechat']);
  let failedChannels = receipt.summary.failed_channels.filter((channel) =>
    knownChannelTypes.has(channel),
  );
  const originalChannels = payload.options.notifyChannels;
  if (Array.isArray(originalChannels)) {
    const allowed = new Set(originalChannels);
    failedChannels = failedChannels.filter((channel) => allowed.has(channel));
  }
  // Generic exceptions identify the source with a concrete JID (or an
  // internal label), while broadcast filtering expects channel *types*.
  // Preserve the original selection rather than narrowing to an unusable JID.
  if (failedChannels.length === 0) return payload;
  return {
    ...payload,
    options: {
      ...payload.options,
      notifyChannels: failedChannels,
    },
  };
}

export async function deliverPersistedNotificationPayload(
  payload: TaskRunNotificationPayload,
  deps: SchedulerDependencies,
): Promise<{
  receipt: TaskRunNotificationReceipt;
  retryPayload?: TaskRunNotificationPayload;
}> {
  const items = payload.kind === 'batch' ? payload.items : [payload];
  let aggregate: TaskRunNotificationReceipt | null = null;
  const failedItems: TaskRunAtomicNotificationPayload[] = [];

  for (const item of items) {
    let receipt: TaskRunNotificationReceipt;
    try {
      if (item.kind === 'send_message') {
        // The initial source send already persisted the script result for Web.
        // A durable retry must perform only the physical IM notification.
        if (deps.retryTaskNotification) {
          receipt = await deps.retryTaskNotification({
            kind: 'im_message',
            targetJid: item.chatJid,
            text: item.text,
            localImagePaths: [],
          });
        } else {
          await deps.sendMessage(item.chatJid, item.text, item.sendOptions);
          receipt = {
            status: 'success',
            summary: {
              attempted: 1,
              succeeded: 1,
              failed: 0,
              failed_channels: [],
            },
          };
        }
      } else if (
        item.kind === 'workspace_result' &&
        deps.storeResultAndNotify &&
        item.options
      ) {
        await deps.storeResultAndNotify(item.chatJid, item.text, {
          ...item.options,
          sourceKind: item.options.sourceKind as ContainerOutput['sourceKind'],
          // messageId is stable, so the canonical workspace write is safe to
          // replay after either a DB failure or a post-commit broadcast error.
          skipStore: false,
        });
        if (
          item.groupRunId &&
          item.groupTaskId &&
          !finalizeDeliveredGroupTaskRun(item.groupRunId, item.groupTaskId, {
            status: item.groupStatus,
            result: item.groupResult,
            error: item.groupError,
          })
        ) {
          throw new Error(
            `Group task run ${item.groupRunId} no longer accepts its workspace result`,
          );
        }
        receipt = {
          status: 'success',
          summary: {
            attempted: 1,
            succeeded: 1,
            failed: 0,
            failed_channels: [],
          },
        };
      } else if (
        item.kind === 'store_result_and_notify' &&
        deps.storeResultAndNotify &&
        item.options
      ) {
        const result = await deps.storeResultAndNotify(
          item.chatJid,
          item.text,
          {
            ...item.options,
            sourceKind: item.options
              .sourceKind as ContainerOutput['sourceKind'],
            // Persisted retries never write the Web result a second time.
            skipStore: true,
          },
        );
        receipt =
          result ??
          failedNotificationReceipt(
            item.chatJid,
            'Notification transport returned no delivery receipt',
          );
      } else if (deps.retryTaskNotification) {
        receipt = await deps.retryTaskNotification(item);
      } else {
        receipt = failedNotificationReceipt(
          'notification',
          'Notification dependency is unavailable',
        );
      }
    } catch (err) {
      const channel =
        'targetJid' in item
          ? item.targetJid
          : 'chatJid' in item
            ? item.chatJid
            : 'notification';
      receipt = failedNotificationReceipt(channel, err);
    }
    aggregate = mergeNotificationReceipts(aggregate, receipt);
    if (receipt.status === 'failed' || receipt.status === 'partial_failed') {
      const retry = retryPayloadForReceipt(item, receipt);
      failedItems.push(retry);
    }
  }

  const retryPayload =
    failedItems.length === 0
      ? undefined
      : failedItems.length === 1
        ? failedItems[0]
        : ({ kind: 'batch', items: failedItems } as const);
  return {
    receipt: aggregate ?? {
      status: 'skipped',
      summary: {
        attempted: 0,
        succeeded: 0,
        failed: 0,
        failed_channels: [],
      },
    },
    retryPayload,
  };
}
