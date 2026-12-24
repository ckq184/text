import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../logger.js';
import { imManager } from '../im-manager.js';
import { detectImageMimeType } from '../image-detector.js';
import { buildInteractionTextOutboxPayload } from '../workspace-interaction-runtime.js';
import type { ChannelMessageDeliveryOptions } from '../im-channel.js';
import type { TurnMessageDeliveryRole } from '../turn-output-coordinator.js';
import {
  deliverScopedChannelOutput,
  type ChannelOutboxDeliveryRef,
} from './outbox.js';

/**
 * Generic IM operation retry with linear backoff (2s, 4s, 6s).
 * Returns true on success, false when all retries are exhausted.
 */
const IM_SEND_MAX_RETRIES = 3;
const IM_SEND_RETRY_DELAY_MS = 2_000;

export async function retryImOperation(
  label: string,
  imJid: string,
  fn: () => Promise<void>,
): Promise<boolean> {
  for (let attempt = 0; attempt < IM_SEND_MAX_RETRIES; attempt++) {
    try {
      await fn();
      return true;
    } catch (err) {
      logger.warn(
        { imJid, attempt, label, err },
        'IM operation attempt failed',
      );
      if (attempt < IM_SEND_MAX_RETRIES - 1) {
        await new Promise((r) =>
          setTimeout(r, IM_SEND_RETRY_DELAY_MS * (attempt + 1)),
        );
      }
    }
  }
  logger.error({ imJid, label }, 'IM operation failed after all retries');
  return false;
}

/** Send an IM message with retry. */
export async function sendImWithRetry(
  imJid: string,
  text: string,
  localImagePaths: string[],
  outbox?: ChannelOutboxDeliveryRef,
  deliveryOptions?: ChannelMessageDeliveryOptions,
  outboxMetadata?: {
    deliveryRole?: TurnMessageDeliveryRole | null;
    inputTurnId?: string | null;
    logicalChatJid?: string | null;
  },
): Promise<boolean> {
  let ok: boolean;
  const durableScoped = outbox !== undefined;
  if (durableScoped) {
    ok = true;
    if (text) {
      const delivered = await deliverScopedChannelOutput(
        imJid,
        {
          ...outbox!,
          operationKey: `${outbox!.operationKey}:text`,
          ordinalSlot: `${outbox!.ordinalSlot ?? 'message'}:text`,
        },
        {
          kind: 'text',
          payload: buildInteractionTextOutboxPayload(
            text,
            deliveryOptions?.presentation,
            outboxMetadata,
          ),
          send: () => imManager.sendMessage(imJid, text, [], deliveryOptions),
        },
      );
      ok = delivered === true;
    }
    for (let index = 0; index < localImagePaths.length; index++) {
      const imagePath = localImagePaths[index];
      const imageBuffer = fs.readFileSync(imagePath);
      const contentHash = crypto
        .createHash('sha256')
        .update(imageBuffer)
        .digest('hex');
      const mimeType = detectImageMimeType(imageBuffer);
      const delivered = await deliverScopedChannelOutput(
        imJid,
        {
          ...outbox!,
          operationKey: `${outbox!.operationKey}:image:${index}`,
          ordinalSlot: `${outbox!.ordinalSlot ?? 'message'}:image:${index}`,
        },
        {
          kind: 'image',
          payload: {
            fileName: path.basename(imagePath),
            contentHash,
          },
          // One physical attachment per outbox row. A later attachment failure
          // therefore cannot cause the already delivered body to be resent.
          send: () =>
            imManager.sendImage(
              imJid,
              imageBuffer,
              mimeType,
              undefined,
              path.basename(imagePath),
            ),
        },
      );
      if (delivered !== true) ok = false;
    }
  } else {
    // One key for all attempts: what the provider already took is not sent twice.
    const options = {
      ...deliveryOptions,
      idempotencyKey: crypto.randomUUID(),
    };
    ok = await retryImOperation('send_message', imJid, () =>
      imManager.sendMessage(imJid, text, localImagePaths, options),
    );
  }
  return ok;
}
