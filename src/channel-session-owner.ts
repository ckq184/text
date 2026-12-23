import { getChannelType } from './im-channel.js';
import { channelConversationJid } from './channel-address.js';

/**
 * Where the answer to one input goes: back to the chat it came from, with the
 * thread it came from.
 *
 * Input without a channel (Web, scheduled prompts) goes to the session owner,
 * the first channel chat that used the session. It must not follow the latest
 * chat: what is typed in Web would then show up in whichever group asked last.
 * Inside the owner's own chat it keeps the thread of the current route.
 */
export function resolveReplyRoute(
  ownerJid: string | null,
  currentRouteJid: string | null,
  incomingSourceJid: string | null,
): string | null {
  if (incomingSourceJid && getChannelType(incomingSourceJid)) {
    return incomingSourceJid;
  }
  if (!ownerJid || !getChannelType(ownerJid)) return currentRouteJid;
  return currentRouteJid &&
    channelConversationJid(currentRouteJid) === channelConversationJid(ownerJid)
    ? currentRouteJid
    : ownerJid;
}

/**
 * One turn has one reply target, so it may only hold messages of one chat.
 * The first message picks the chat; a scheduled prompt, which cannot wait in
 * the follow-up queue, goes first.
 */
export function splitByConversation<
  T extends { source_jid?: string | null; task_id?: string | null },
>(chatJid: string, messages: T[]): { batch: T[]; deferred: T[] } {
  const conversation = (message: T) =>
    channelConversationJid(message.source_jid || chatJid);
  const lead = messages.find((message) => message.task_id) ?? messages[0];
  const belongs = (message: T) =>
    !!message.task_id || conversation(message) === conversation(lead);
  return {
    batch: messages.filter(belongs),
    deferred: messages.filter((message) => !belongs(message)),
  };
}

/**
 * What to do with a chat's pending messages while an answer is running.
 * Text injected into a running answer replaces that answer, and lands in the
 * wrong chat when the two came from different ones. So new messages wait for
 * the turn to end; messages already being answered are left alone. Only a new
 * scheduled prompt, which cannot wait, is sent, with the uncommitted batch.
 */
export function splitWhileRunning<
  T extends { id: string; task_id?: string | null },
>(pending: T[], newIds: Set<string>): { batch: T[]; deferred: T[] } {
  const arrived = pending.filter((message) => newIds.has(message.id));
  const deferred = arrived.filter((message) => !message.task_id);
  return {
    batch:
      deferred.length < arrived.length
        ? pending.filter((message) => !deferred.includes(message))
        : [],
    deferred,
  };
}
