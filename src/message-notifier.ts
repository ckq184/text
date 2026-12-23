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

const notifiedChats = new Set<string>();

/**
 * Wake the message loop immediately and tell it which chat got a message.
 * Safe to call at any time.
 */
export function notifyNewImMessage(chatJid: string): void {
  notifiedChats.add(chatJid);
  wakeup?.();
}

/**
 * Add notified chats the global-cursor query did not return: IM messages carry
 * the platform send time and are stored after their downloads, so they can land
 * behind that cursor. `getPending` reads from the chat's own cursor, so an
 * already consumed message is not returned again.
 */
export function mergeNotifiedChats<T>(
  batches: Map<string, T[]>,
  registeredJids: string[],
  getPending: (chatJid: string) => T[],
): void {
  const registered = new Set(registeredJids);
  for (const chatJid of notifiedChats) {
    if (batches.has(chatJid) || !registered.has(chatJid)) continue;
    const pending = getPending(chatJid);
    if (pending.length > 0) batches.set(chatJid, pending);
  }
  notifiedChats.clear();
}
