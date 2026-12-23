/** WeChat iLink 入站 CDN 媒体下载、解密与落盘。 */
import { type Dispatcher } from 'undici';
import { logger } from './logger.js';
import {
  saveDownloadedFile,
  buildInlinedFileContent,
  MAX_FILE_SIZE,
} from './im-downloader.js';
import { detectImageMimeType } from './image-detector.js';
import { imageExtensionForMime } from './image-mime.js';
import { downloadAndDecryptMedia } from './wechat-crypto.js';
import { DEFAULT_CDN_BASE_URL } from './wechat-outbound.js';
import type { CDNMedia, MessageItem } from './wechat-types.js';

// ─── Constants ──────────────────────────────────────────────────

const IMAGE_MAX_BASE64_SIZE = 5 * 1024 * 1024; // 5 MB for inline base64

// ─── Types ──────────────────────────────────────────────────────

export interface WeChatMediaApi {
  ensureDispatcher: () => Dispatcher;
}

// src/wechat.ts 的 WeChatConnectionConfig 的结构子集——仅收媒体段实际消费
// 的 cdnBaseUrl?；完整配置经结构化类型自然满足。
interface WeChatMediaConfig {
  cdnBaseUrl?: string;
}

// ─── Factory ─────────────────────────────────────────────────────

export function createWeChatMedia(
  api: WeChatMediaApi,
  config: WeChatMediaConfig,
) {
  const { ensureDispatcher } = api;

  const cdnBaseUrl = config.cdnBaseUrl || DEFAULT_CDN_BASE_URL;

  // ─── CDN Media Download ────────────────────────────────────

  /**
   * Download, decrypt, and save a CDN media item (image, file, etc.).
   * `resolveFileName` receives the decrypted buffer so callers can inspect
   * content (e.g. MIME-detect for images) before choosing a name.
   */
  async function downloadCdnMediaItem(
    media: CDNMedia | undefined,
    groupFolder: string | undefined,
    label: string,
    resolveFileName: (buffer: Buffer) => string,
  ): Promise<{ buffer: Buffer; savedPath?: string } | null> {
    if (!media?.encrypt_query_param || !media?.aes_key) {
      logger.debug(`WeChat ${label} missing media or aes_key, skipping`);
      return null;
    }

    const buffer = await downloadAndDecryptMedia(
      media.encrypt_query_param,
      media.aes_key,
      cdnBaseUrl,
      ensureDispatcher(),
    );

    if (!buffer || buffer.length === 0) {
      logger.warn(`WeChat ${label} download returned empty buffer`);
      return null;
    }

    if (buffer.length > MAX_FILE_SIZE) {
      logger.warn(
        { size: buffer.length },
        `WeChat ${label} exceeds max file size, skipping`,
      );
      return null;
    }

    let savedPath: string | undefined;
    if (groupFolder) {
      try {
        const fileName = resolveFileName(buffer);
        savedPath =
          (await saveDownloadedFile(groupFolder, 'wechat', fileName, buffer)) ??
          undefined;
      } catch (err) {
        logger.warn({ err }, `Failed to save WeChat ${label} to disk`);
      }
    }

    return { buffer, savedPath };
  }

  async function processImageItem(
    item: MessageItem,
    msgIdentifier: string,
    groupFolder: string | undefined,
  ): Promise<{
    attachmentEntry?: { type: string; data: string; mimeType: string };
    textPrefix?: string;
  }> {
    try {
      const result = await downloadCdnMediaItem(
        item.image_item?.media,
        groupFolder,
        'image',
        (buffer) => {
          const mimeType = detectImageMimeType(buffer);
          return `wechat_img_${msgIdentifier}${imageExtensionForMime(mimeType)}`;
        },
      );
      if (!result) return {};

      const textPrefix = result.savedPath
        ? `[图片: ${result.savedPath}]`
        : undefined;

      let attachmentEntry:
        | { type: string; data: string; mimeType: string }
        | undefined;
      if (result.buffer.length <= IMAGE_MAX_BASE64_SIZE) {
        const mimeType = detectImageMimeType(result.buffer);
        attachmentEntry = {
          type: 'image',
          data: result.buffer.toString('base64'),
          mimeType,
        };
      }

      return { attachmentEntry, textPrefix };
    } catch (err) {
      logger.warn({ err }, 'WeChat image download/decrypt failed, skipping');
      return {};
    }
  }

  async function processFileItem(
    item: MessageItem,
    groupFolder: string | undefined,
  ): Promise<string | null> {
    const fileName = item.file_item?.file_name || 'unknown_file';
    try {
      const result = await downloadCdnMediaItem(
        item.file_item?.media,
        groupFolder,
        'file',
        () => fileName,
      );
      if (result?.savedPath) {
        // 弱模型兜底：抽取成功则内联文件文本，失败回退仅路径标记。
        const inlined = groupFolder
          ? await buildInlinedFileContent(groupFolder, result.savedPath)
          : null;
        return inlined ?? `[文件: ${result.savedPath}]`;
      }
      // CDN media unavailable, fall back to name-only label
      return `[文件: ${fileName}]`;
    } catch (err) {
      logger.warn({ err, fileName }, 'WeChat file download/decrypt failed');
      return `[文件: ${fileName}]`;
    }
  }

  return {
    processImageItem,
    processFileItem,
  };
}
