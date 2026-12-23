/**
 * 飞书入站附件下载与正文内联引用替换。
 *
 * 段位前提：只能在消息通过受众门 / mention 门 / 路由准入与内容 enrich 之后
 * 调用——未授权发送者 / 未 @bot 的群消息在那之前已 return，绝不会触发
 * 图片/文件下载落盘或对飞书 API 的拉取（防止未授权资源消耗 / SSRF 式拉取）。
 * 该顺序由 tests/channel-route-side-effect-order.test.ts 锁定。
 *
 * 下载/落盘失败一律 logger.warn 后继续，其余异常上抛由主管道 intake catch
 * 兜底重试。返回替换后的正文、Vision 附件 JSON 与引用消息副本。
 */
import type { EnrichedFeishuInboundContent } from './feishu-rich-content.js';
import type * as lark from '@larksuiteoapi/node-sdk';
import { logger } from './logger.js';
import {
  saveDownloadedFile,
  sanitizeImFilename,
  buildInlinedFileContent,
} from './im-downloader.js';
import {
  downloadFeishuFileToDisk,
  downloadFeishuImage,
} from './feishu-media.js';
import {
  FEISHU_IMAGE_MIME_EXTENSIONS,
  imageExtensionForMime,
} from './image-mime.js';
import type { ChannelReferencedMessage } from './types.js';

/** extractMessageContent 产出的文件信息。 */
export interface FeishuInboundFileInfo {
  fileKey: string;
  filename: string;
}

/** 附件处理实际用到的三个可选字段。 */
export type FeishuInboundEnrichedRefs = Pick<
  EnrichedFeishuInboundContent,
  'currentImageRefs' | 'referencedImageRefs' | 'references'
>;

export interface FeishuInboundAttachmentRefs {
  /** 当前消息 id（飞书 messageResource API 的资源属主）。 */
  messageId: string;
  /** 聊天 JID（resolveGroupFolder 落盘目录解析键）。 */
  chatJid: string;
  /** 消息类型（文件下载日志沿用原字段）。 */
  messageType: string;
  /** extractMessageContent 解析结果（当前消息图片键与文件信息）。 */
  extracted: {
    imageKeys?: string[];
    fileInfos?: FeishuInboundFileInfo[];
  };
  /** enrichFeishuInboundContent 回传（引用图片与引用消息）。 */
  enriched: FeishuInboundEnrichedRefs;
}

export interface FeishuInboundAttachmentOpts {
  /** ConnectOptions.resolveGroupFolder 回调（工作区落盘目录；缺省只走占位符通道）。 */
  resolveGroupFolder?: (chatJid: string) => string | undefined;
  /** 门控与 enrich 之后的正文文本；段内追加图片/文件标记后随结果回传。 */
  text: string;
}

/** 附件段结果：沿主管道原下游变量名回接。 */
export interface FeishuInboundAttachmentResult {
  /** 追加图片/文件标记与内联替换后的正文。 */
  text: string;
  /** Vision 附件 JSON（无可视附件时为 undefined）。 */
  attachmentsJson: string | undefined;
  /** 引用消息副本（标记替换后由主管道 channelContext 消费）。 */
  referencedMessages: ChannelReferencedMessage[];
}

/**
 * 当前消息图片双轨下载（Vision base64 + 工作区落盘）、引用图片下载与标记替换、
 * 文件落盘与 buildInlinedFileContent 内联（弱模型兜底 ?? 仅路径标记）。
 */
export async function downloadFeishuInboundAttachments(
  getClient: () => lark.Client | null,
  refs: FeishuInboundAttachmentRefs,
  opts: FeishuInboundAttachmentOpts,
): Promise<FeishuInboundAttachmentResult> {
  const { extracted, enriched, messageId, chatJid, messageType } = refs;
  const { resolveGroupFolder } = opts;
  let text = opts.text;
  let attachmentsJson: string | undefined;

  const currentImageKeys = extracted.imageKeys ?? [];
  const currentImageRefs =
    enriched.currentImageRefs ??
    currentImageKeys.map((imageKey) => ({ messageId, imageKey }));
  const referencedImageRefs = enriched.referencedImageRefs ?? [];
  const referencedMessages: ChannelReferencedMessage[] = (
    enriched.references ?? []
  ).map((reference) => ({ ...reference }));
  const replaceReferenceMarker = (
    referenceMessageId: string,
    marker: string,
    replacement: string,
    attachmentIndex?: number,
  ): void => {
    const reference = referencedMessages.find(
      (item) => item.id === referenceMessageId && item.text.includes(marker),
    );
    if (!reference) return;
    reference.text = reference.text.replace(marker, replacement);
    reference.attachmentHints = [
      ...(reference.attachmentHints ?? []),
      replacement,
    ];
    if (attachmentIndex !== undefined) {
      reference.attachmentIndexes = [
        ...(reference.attachmentIndexes ?? []),
        attachmentIndex,
      ];
    }
  };
  if (currentImageRefs.length > 0 || referencedImageRefs.length > 0) {
    // 图片消息：下载后双轨处理
    // 1. Vision 通道：base64 附件供模型看图
    // 2. 存盘通道：写入工作区文件，agent 可直接操作（压缩、发送等）
    const attachments = [];
    const groupFolder = resolveGroupFolder?.(chatJid);
    const savedPaths: string[] = [];
    let downloadedCurrentImages = 0;

    for (const imageRef of currentImageRefs) {
      const { imageKey } = imageRef;
      const imageData = await downloadFeishuImage(
        getClient,
        imageRef.messageId,
        imageKey,
      );
      if (!imageData) continue;
      downloadedCurrentImages++;

      // Vision 附件
      attachments.push({
        type: 'image',
        data: imageData.base64,
        mimeType: imageData.mimeType,
      });

      // 存盘：扩展名从 mimeType 推断，对齐文件消息处理逻辑
      if (groupFolder) {
        const ext = imageExtensionForMime(
          imageData.mimeType,
          FEISHU_IMAGE_MIME_EXTENSIONS,
        );
        const fileName = `feishu_img_${imageKey.slice(-8)}${ext}`;
        try {
          const relPath = await saveDownloadedFile(
            groupFolder,
            'feishu',
            fileName,
            Buffer.from(imageData.base64, 'base64'),
          );
          if (relPath) savedPaths.push(relPath);
        } catch (err) {
          logger.warn({ err, imageKey }, 'Failed to save Feishu image to disk');
        }
      }
    }

    // Referenced images must be downloaded against the message that owns
    // the image key, not the current event. The normalized text carries a
    // stable marker so the saved path stays associated with the correct
    // quoted message while the same bytes are also supplied to vision.
    for (const ref of referencedImageRefs) {
      const imageData = await downloadFeishuImage(
        getClient,
        ref.messageId,
        ref.imageKey,
      );
      if (!imageData) {
        replaceReferenceMarker(
          ref.referenceMessageId,
          ref.marker,
          '[引用图片下载失败]',
        );
        continue;
      }
      const attachmentIndex = attachments.length;
      attachments.push({
        type: 'image',
        data: imageData.base64,
        mimeType: imageData.mimeType,
      });
      let replacement = '[引用图片]';
      if (groupFolder) {
        const ext = imageExtensionForMime(
          imageData.mimeType,
          FEISHU_IMAGE_MIME_EXTENSIONS,
        );
        const fileName = `feishu_ref_${ref.imageKey.slice(-8)}${ext}`;
        try {
          const relPath = await saveDownloadedFile(
            groupFolder,
            'feishu',
            fileName,
            Buffer.from(imageData.base64, 'base64'),
          );
          if (relPath) replacement = `[引用图片: ${relPath}]`;
        } catch (err) {
          logger.warn(
            { err, messageId: ref.messageId, imageKey: ref.imageKey },
            'Failed to save referenced Feishu image to disk',
          );
        }
      }
      replaceReferenceMarker(
        ref.referenceMessageId,
        ref.marker,
        replacement,
        attachmentIndex,
      );
    }

    // 拼接图片标记：成功下载的用路径，失败的用占位符，确保 text 不为空。
    // 否则长图/超大图片下载失败时会落入 agent 的空消息分支，回复"消息是空的"。
    const failedCount = currentImageRefs.length - downloadedCurrentImages;
    const markers: string[] = [];
    if (attachments.length > 0) {
      attachmentsJson = JSON.stringify(attachments);
    }
    if (downloadedCurrentImages > 0) {
      if (savedPaths.length > 0) {
        markers.push(...savedPaths.map((p) => `[图片: ${p}]`));
      } else {
        markers.push('[图片]');
      }
    }
    if (failedCount > 0) {
      markers.push(
        `[图片下载失败: ${failedCount} 张，可能超过飞书接口限制或网络异常]`,
      );
      logger.warn(
        {
          chatJid,
          messageId,
          failedCount,
          totalKeys: currentImageRefs.length,
        },
        'Feishu image download failed for some or all images',
      );
    }
    const imgMarker = markers.join('\n');
    if (imgMarker) {
      text = text ? `${imgMarker}\n${text}` : imgMarker;
    }
  }
  if (extracted.fileInfos && extracted.fileInfos.length > 0) {
    // 文件消息：下载到磁盘，路径内联替换
    logger.info(
      {
        chatJid,
        messageId,
        messageType,
        fileCount: extracted.fileInfos.length,
      },
      'Processing Feishu file download',
    );
    const groupFolder = resolveGroupFolder?.(chatJid);
    if (!groupFolder) {
      logger.warn({ chatJid }, 'Cannot resolve group folder for file download');
      for (const fi of extracted.fileInfos) {
        const safeFilename = sanitizeImFilename(fi.filename || fi.fileKey);
        const placeholder = `[文件: ${safeFilename}]`;
        text = text.replace(placeholder, `[文件下载失败: ${safeFilename}]`);
      }
    } else {
      for (const fi of extracted.fileInfos) {
        const safeFilename = sanitizeImFilename(fi.filename || fi.fileKey);
        const relPath = await downloadFeishuFileToDisk(
          getClient,
          messageId,
          fi.fileKey,
          fi.filename,
          groupFolder,
        );
        const placeholder = `[文件: ${safeFilename}]`;
        // 弱模型兜底：抽取成功则内联文件文本，失败回退仅路径标记。
        const replacement = !relPath
          ? `[文件下载失败: ${safeFilename}]`
          : ((await buildInlinedFileContent(groupFolder, relPath)) ??
            `[文件: ${relPath}]`);
        // replacer 用函数形式：replacement 含文件抽取文本，其中的
        // $& / $' 等特殊序列不能被 String.replace 展开。
        text = text.replace(placeholder, () => replacement);
      }
    }
  }
  return { text, attachmentsJson, referencedMessages };
}
