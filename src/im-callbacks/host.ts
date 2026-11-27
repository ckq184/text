import type {
  GroupQueue,
  IpcDeliveryReceipt,
  IpcDeliveryTarget,
  IpcPrePublishAdmission,
} from '../group-queue.js';
import type { ImMention } from '../im-commands/types.js';
import type {
  FollowUpActionResult,
  MessageCursor,
  NewMessage,
  RegisteredGroup,
} from '../types.js';

/**
 * THESIS-31：IM 连接回调、渠道账号重载与绑定健康检查模块的宿主动作注入面。
 *
 * 回调构建器不反向 import src/index.ts；queue、消息投递、follow-up 队列、
 * 群绑定收尾与策略判定都由宿主编排层经此接口显式传入。
 */
export interface ImCallbacksHost {
  isAdminHostOnlyPolicyActive(): boolean;
  registerGroup(jid: string, group: RegisteredGroup): void;
  removeImGroupRecord(jid: string, reason: string): void;
  markThreadMapWorkspace(targetMainJid?: string): void;
  shuttingDown(): boolean;
  queue: Pick<
    GroupQueue,
    | 'closeStdin'
    | 'enqueueTask'
    | 'sendMessage'
    | 'getActiveQueryId'
    | 'interruptQuery'
  >;
  processAgentConversation(
    chatJid: string,
    agentId: string,
  ): Promise<void | boolean>;
  invokeActiveRouteAdmission(
    folder: string,
    sourceJid: string | null,
    receipt: IpcDeliveryReceipt | undefined,
    runtimeAgentId?: string,
  ): IpcPrePublishAdmission | false;
  advanceNextPullCursorOnly(jid: string, cursor: MessageCursor): void;
  createIpcDeliveryTarget(
    chatJid: string,
    messages: Array<{
      timestamp: string;
      id: string;
      source_jid?: string;
      chat_jid?: string;
    }>,
  ): IpcDeliveryTarget | undefined;
  collectPersistedReferencedMessageIds(
    chatJid: string,
    messages: NewMessage[],
  ): Set<string>;
  collectMessageImages(
    chatJid: string,
    messages: NewMessage[],
    options?: { knownMessageIds?: ReadonlySet<string> },
  ): Array<{ data: string; mimeType: string }>;
  activeAgentAdmissionHooks: Map<
    string,
    (sourceJid?: string | null, inputTurnId?: string) => void
  >;
  emptyCursor: MessageCursor;
  promoteFollowUp(
    chatJid: string,
    messageId: string,
    expectedRunId: string,
  ): FollowUpActionResult;
  cancelFollowUp(chatJid: string, messageId: string): FollowUpActionResult;
  interruptAndRunFollowUp(
    chatJid: string,
    messageId: string,
    expectedRunId: string,
  ): FollowUpActionResult;
  resolveEffectiveFolder(jid: string): string | undefined;
  dispatchImCommand(
    chatJid: string,
    command: string,
    senderImId?: string,
    mentions?: ImMention[],
  ): Promise<string | null>;
  ensureFeishuSyncScheduler(): void;
  unbindImGroup(jid: string, reason: string): boolean;
}

let imCallbacksHost: ImCallbacksHost | null = null;

export function setImCallbacksHost(host: ImCallbacksHost): void {
  imCallbacksHost = host;
}

export function getImCallbacksHost(): ImCallbacksHost {
  if (!imCallbacksHost) {
    throw new Error('ImCallbacksHost 未配置：请在 src/index.ts 启动前注入');
  }
  return imCallbacksHost;
}
