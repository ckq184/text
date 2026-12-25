import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');

const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), 'utf8');

describe('THESIS-26 IPC delivery deps share one declaration (B4)', () => {
  test('IpcDeliveryDeps and IpcChannelOutboxDeliveryRef live in delivery-deps.ts only', () => {
    const deliveryDeps = read('src/ipc/delivery-deps.ts');
    expect(deliveryDeps).toMatch(/export interface IpcDeliveryDeps\b/);
    expect(deliveryDeps).toMatch(
      /export interface IpcChannelOutboxDeliveryRef\b/,
    );
    for (const file of [
      'src/ipc/watcher.ts',
      'src/ipc/message-delivery.ts',
      'src/ipc/image-delivery.ts',
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(
        /interface IpcChannelOutboxDeliveryRef\b/,
      );
      expect(source, file).toContain("from './delivery-deps.js'");
    }
  });

  test('watcher extends the shared deps and delivery inputs Pick from it', () => {
    expect(read('src/ipc/watcher.ts')).toMatch(
      /interface IpcWatcherDeps\s+extends\s+IpcDeliveryDeps\b/,
    );
    expect(read('src/ipc/message-delivery.ts')).toMatch(
      /interface IpcSendMessageInput\s+extends\s+IpcSendItem,\s*IpcDeliveryDeps\b/,
    );
    expect(read('src/ipc/image-delivery.ts')).toMatch(
      /interface IpcSendImageInput\s+extends\s+IpcSendItem,\s*IpcSendImageDeps\b/,
    );
    expect(read('src/ipc/delivery-deps.ts')).toMatch(
      /export type IpcSendImageDeps = Pick<\s*IpcDeliveryDeps,/,
    );
  });
});
