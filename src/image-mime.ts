/** Image MIME → filename extension maps shared by channel media and avatars. */
export const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

/** Feishu inbound attachments also persist bmp/tiff images. */
export const FEISHU_IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  ...IMAGE_MIME_EXTENSIONS,
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
};

export function imageExtensionForMime(
  mime: string,
  map: Record<string, string> = IMAGE_MIME_EXTENSIONS,
): string {
  return map[mime] ?? '.jpg';
}
