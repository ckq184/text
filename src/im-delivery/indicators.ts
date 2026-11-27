import { logger } from '../logger.js';
import { imManager } from '../im-manager.js';
import { hasActiveStreamingSession } from '../feishu-streaming-card.js';
import { getChannelType } from '../im-channel.js';
import type { NewMessage } from '../types.js';

export async function setTyping(
  jid: string,
  isTyping: boolean,
  leaseId?: string,
  transportJid = jid,
): Promise<void> {
  // Skip Feishu Reaction when a streaming card is active — the card itself
  // serves as a live typing indicator.
  if (isTyping && hasActiveStreamingSession(transportJid)) {
    return;
  }
  await imManager.setTyping(transportJid, isTyping, leaseId);
}

export async function clearStandaloneProcessingIndicator(
  logicalJid: string,
  transportJid: string,
  inputTurnId: string,
): Promise<void> {
  await setTyping(logicalJid, false, inputTurnId, transportJid);
  let ackCleared = false;
  await imManager.clearAckReaction(transportJid, inputTurnId).then(
    () => {
      ackCleared = true;
    },
    (err) => {
      logger.debug(
        { err, logicalJid, transportJid, inputTurnId },
        'Failed to clear standalone exact processing indicator',
      );
    },
  );
  if (ackCleared) untrackProcessingIndicator(logicalJid, inputTurnId);
}

export async function clearStandaloneProcessingIndicatorsForMessages(
  logicalJid: string,
  messages: Array<Pick<NewMessage, 'id' | 'source_jid' | 'chat_jid'>>,
): Promise<void> {
  for (const message of messages) {
    const sourceJid = message.source_jid || message.chat_jid;
    if (!getChannelType(sourceJid)) continue;
    await clearStandaloneProcessingIndicator(logicalJid, sourceJid, message.id);
  }
}

const trackedProcessingIndicators = new Map<string, Map<string, string>>();
const trackedTypingIndicators = new Map<
  string,
  Map<string, { transportJid: string; ready: Promise<void> }>
>();

export function trackProcessingIndicator(
  logicalJid: string,
  inputTurnId: string,
  transportJid: string,
): void {
  let inputs = trackedProcessingIndicators.get(logicalJid);
  if (!inputs) {
    inputs = new Map<string, string>();
    trackedProcessingIndicators.set(logicalJid, inputs);
  }
  inputs.set(inputTurnId, transportJid);
}

export function untrackProcessingIndicator(
  logicalJid: string,
  inputTurnId: string,
): void {
  const inputs = trackedProcessingIndicators.get(logicalJid);
  inputs?.delete(inputTurnId);
  if (inputs?.size === 0) trackedProcessingIndicators.delete(logicalJid);
}

export function trackTypingIndicator(
  logicalJid: string,
  leaseId: string,
  transportJid: string,
  ready: Promise<void>,
): void {
  let leases = trackedTypingIndicators.get(logicalJid);
  if (!leases) {
    leases = new Map();
    trackedTypingIndicators.set(logicalJid, leases);
  }
  // Observe acquisition failure immediately to avoid an unhandled rejection;
  // a later clear still sends the provider stop because some adapters install
  // their local lease before the provider call settles.
  const observedReady = ready.catch((err) => {
    logger.debug(
      { err, logicalJid, leaseId, transportJid },
      'Processing typing indicator acquisition failed',
    );
  });
  leases.set(leaseId, { transportJid, ready: observedReady });
}

export function untrackTypingIndicator(
  logicalJid: string,
  leaseId: string,
): void {
  const leases = trackedTypingIndicators.get(logicalJid);
  leases?.delete(leaseId);
  if (leases?.size === 0) trackedTypingIndicators.delete(logicalJid);
}

export async function clearTrackedTypingIndicator(
  logicalJid: string,
  leaseId: string,
  fallbackTransportJid?: string,
): Promise<void> {
  const owner = trackedTypingIndicators.get(logicalJid)?.get(leaseId);
  if (owner) {
    await owner.ready;
    await setTyping(logicalJid, false, leaseId, owner.transportJid);
    untrackTypingIndicator(logicalJid, leaseId);
    return;
  }
  if (fallbackTransportJid) {
    await setTyping(logicalJid, false, leaseId, fallbackTransportJid);
  }
}

export async function clearTrackedProcessingIndicators(
  logicalJid: string,
): Promise<void> {
  const inputs = trackedProcessingIndicators.get(logicalJid);
  const typingLeases = trackedTypingIndicators.get(logicalJid);
  await Promise.allSettled([
    ...[...(inputs ?? [])].map(async ([inputTurnId, transportJid]) => {
      await setTyping(logicalJid, false, inputTurnId, transportJid);
      await imManager.clearAckReaction(transportJid, inputTurnId);
      untrackProcessingIndicator(logicalJid, inputTurnId);
    }),
    ...[...(typingLeases ?? [])].map(async ([leaseId]) => {
      await clearTrackedTypingIndicator(logicalJid, leaseId);
    }),
  ]);
}
