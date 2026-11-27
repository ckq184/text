import crypto from 'crypto';
import fs from 'fs';
import { imManager } from '../im-manager.js';
import {
  deliverScopedChannelOutput,
  type ChannelOutboxDeliveryRef,
} from './outbox.js';
import { retryImOperation } from './send.js';

export async function sendTaskImageWithRetry(
  targetJid: string,
  imageBuffer: Buffer,
  mimeType: string,
  caption?: string,
  fileName?: string,
  outbox?: ChannelOutboxDeliveryRef,
): Promise<boolean> {
  if (!imManager.isChannelAvailableForJid(targetJid)) return false;
  const scoped = await deliverScopedChannelOutput(targetJid, outbox, {
    kind: 'image',
    payload: {
      mimeType,
      caption: caption ?? null,
      fileName: fileName ?? null,
      contentHash: crypto
        .createHash('sha256')
        .update(imageBuffer)
        .digest('hex'),
    },
    send: () =>
      imManager.sendImage(targetJid, imageBuffer, mimeType, caption, fileName),
  });
  if (scoped !== null) return scoped;
  return retryImOperation('send_task_image', targetJid, () =>
    imManager.sendImage(targetJid, imageBuffer, mimeType, caption, fileName),
  );
}

export async function sendTaskFileWithRetry(
  targetJid: string,
  filePath: string,
  fileName: string,
  outbox?: ChannelOutboxDeliveryRef,
): Promise<boolean> {
  if (!imManager.isChannelAvailableForJid(targetJid)) return false;
  const scoped = await deliverScopedChannelOutput(targetJid, outbox, {
    kind: 'file',
    payload: {
      fileName,
      contentHash: crypto
        .createHash('sha256')
        .update(fs.readFileSync(filePath))
        .digest('hex'),
    },
    send: () => imManager.sendFile(targetJid, filePath, fileName),
  });
  if (scoped !== null) return scoped;
  return retryImOperation('send_task_file', targetJid, () =>
    imManager.sendFile(targetJid, filePath, fileName),
  );
}
