/**
 * Lightweight notification mechanism for IM messages.
 *
 * The message polling loop in index.ts sleeps for POLL_INTERVAL (2s) between
 * iterations.  When a Feishu / QQ handler stores a new message it
 * calls `notifyNewImMessage()` which wakes the loop immediately so the message
 * is picked up without waiting for the remaining sleep time.
 *
 * Web messages are NOT routed through this notifier — they already bypass the
 * polling loop via direct IPC injection + `enqueueMessageCheck()`.
 */

let wakeup: (() => void) | null = null;

/**
 * Returns a Promise that resolves after `ms` milliseconds **or** as soon as
 * `notifyNewImMessage()` is called — whichever comes first.
 */
export function interruptibleSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      wakeup = null;
      resolve();
    }, ms);

    wakeup = () => {
      clearTimeout(timer);
      wakeup = null;
      resolve();
    };
  });
}

const notified = new Map<string, Set<string>>(); // chat jid -> message ids

/**
 * Wake the message loop immediately and tell it which message was stored.
 * Safe to call at any time.
 */
export function notifyNewImMessage(chatJid: string, messageId: string): void {
  const ids = notified.get(chatJid) ?? new Set<string>();
  notified.set(chatJid, ids.add(messageId));
  wakeup?.();
}

/**
 * Add notified chats the global-cursor query did not return: IM messages carry
 * the platform send time and are stored after their downloads, so they can land
 * behind that cursor. A chat is added only when a notified message is itself
 * still pending, so a steered, queued or already consumed one adds nothing.
 * A pending late message brings the whole uncommitted batch with it, as any
 * new message does (ISSUE-41). Returns the ids that were notified.
 */
export function mergeNotifiedChats<T extends { id: string }>(
  batches: Map<string, T[]>,
  registeredJids: string[],
  getPending: (chatJid: string) => T[],
): Set<string> {
  const notifiedIds = new Set<string>();
  const registered = new Set(registeredJids);
  for (const [chatJid, ids] of notified) {
    for (const id of ids) notifiedIds.add(id);
    if (batches.has(chatJid) || !registered.has(chatJid)) continue;
    const pending = getPending(chatJid);
    if (pending.some((m) => ids.has(m.id))) batches.set(chatJid, pending);
  }
  notified.clear();
  return notifiedIds;
}
