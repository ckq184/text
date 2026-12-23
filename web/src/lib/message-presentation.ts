import type { Message } from '../stores/chat';
import { resolveSystemMessage } from './system-message-registry';

const LEGACY_INTERRUPTED_SUFFIX = /\n\n---\n\*⚠️ 已中断\*\s*$/;
const LEGACY_STOPPED_SUFFIX = /(?:^|\n\n)---\n\*已停止\*\s*$/;
const LEGACY_HELD_PREFIX =
  /^[\s\S]*?>\s*⏳\s*\d+\s*个后台任务运行中，完成后将继续汇总\s*\n\n---\s*\n\n/u;
const REDUNDANT_COMPLETION_PREAMBLE =
  /^(?:(?:分析|任务|工作流|处理).{0,24}完成|已完成)[^\n]{0,240}\s*\n\n---\s*\n\n(?=#\s)/u;
/**
 * Older intentional stops and steers were persisted with a warning footer.
 * Present those normal user-directed transitions without failure styling,
 * while retaining warnings for genuine error/crash recovery rows.
 */
export function getPresentedMessageContent(
  message: Pick<Message, 'content' | 'source_kind' | 'finalization_reason'>,
): string {
  const cleanCompletedContent = (content: string) =>
    content
      .replace(LEGACY_HELD_PREFIX, '')
      .replace(REDUNDANT_COMPLETION_PREAMBLE, '');
  if (
    message.source_kind !== 'interrupt_partial' ||
    message.finalization_reason !== 'interrupted'
  ) {
    return cleanCompletedContent(message.content);
  }

  return message.content
    .replace(
      '<summary>💭 Reasoning (已中断)</summary>',
      '<summary>💭 Reasoning</summary>',
    )
    .replace(LEGACY_INTERRUPTED_SUFFIX, '')
    .replace(LEGACY_STOPPED_SUFFIX, '')
    .trimEnd();
}

/** One plain line for lists: folded blocks such as saved reasoning are left out. */
export function getMessagePreview(content: string | undefined): string {
  const presented = getPresentedMessageContent({
    content: content || '',
    source_kind: null,
    finalization_reason: null,
  });
  // System rows store a code such as `query_interrupted`; others pass through.
  return resolveSystemMessage(presented)
    .text.replace(/<details>[\s\S]*?(?:<\/details>|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
