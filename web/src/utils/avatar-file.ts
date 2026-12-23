import { toast } from 'sonner';

/** 头像文件不合格时提示原因并返回 false。 */
export function acceptAvatarFile(file: File): boolean {
  if (file.size > 3 * 1024 * 1024) {
    toast.error('图片文件不能超过 3MB');
    return false;
  }
  if (
    !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(file.type)
  ) {
    toast.error('仅支持 jpg、png、gif、webp 格式');
    return false;
  }
  return true;
}
