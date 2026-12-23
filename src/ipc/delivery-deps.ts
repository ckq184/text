import type { RegisteredGroup } from '../types.js';
import type { TaskRunNotificationReceipt } from '../db.js';
import type { ChannelMessageDeliveryOptions } from '../im-channel.js';
import type { TurnMessageDeliveryRole } from '../turn-output-coordinator.js';
import type { MessageFinalizationReason, MessageSourceKind } from '../types.js';
import type { TaskNotificationDeliveryAttempt } from '../task-notification.js';

/** index.ts 的 ChannelOutboxDeliveryRef 结构副本（index.ts 本地接口未导出）。 */
export interface IpcChannelOutboxDeliveryRef {
  scopeKey: string;
  operationKey: string;
  scopeToken: string;
  ordinalSlot?: string;
}

/** send_message 与 send_image 两个投递分支共用的请求字段。 */
export interface IpcSendItem {
  /** 扫描循环解析出的 IPC 请求 JSON（原循环内 JSON.parse 结果，any 语义保留）。 */
  data: any;
  file: string;
  filePath: string;
  messageRequestId: string | undefined;
  messageResultsDir: string;
  sourceGroup: string;
  sourceGroupEntry: RegisteredGroup | undefined;
  ipcAgentId: string | null;
  ipcTaskId: string | null;
  durableTaskRunId: string | null;
  isHome: boolean;
  broadcastFolder: string;
}

/**
 * send_message 与 send_image 两个投递分支共享的宿主依赖。此前
 * IpcWatcherDeps、IpcSendMessageInput、IpcSendImageInput 各自逐字段重述。
 */
export interface IpcDeliveryDeps {
  REPLY_LIMIT_REACHED_ERROR: string;
  activeImReplyRoutes: Map<string, string | null>;
  canSendCrossGroupMessage: (
    isHome: boolean,
    sourceFolder: string,
    targetGroup: RegisteredGroup | undefined,
  ) => boolean;
  getIpcDeliveryTargetGroup: (chatJid: string) => RegisteredGroup | undefined;
  writeIpcMessageResult: (
    resultsDir: string,
    requestId: string | undefined,
    payload: Record<string, unknown>,
  ) => boolean;
  isRetryDuplicateIpcSend: (
    sourceGroup: string,
    chatJid: string,
    text: string,
  ) => boolean;
  recordSuccessfulIpcSend: (
    sourceGroup: string,
    chatJid: string,
    text: string,
  ) => void;
  taskRunAcceptsLateIpcOutput: (runId: string | null) => boolean;
  resolveImRoute: (opts: {
    ipcAgentId: string | null | undefined;
    isHome: boolean;
    chatJid: string;
    sourceGroup: string;
    inputTurnId: unknown;
  }) => string | null;
  extractFeishuCardText: (text: string) => string | null;
  extractLocalImImagePaths: (text: string, groupFolder?: string) => string[];
  channelOutboxRefForInput: (
    scopeKey: string,
    targetJid: string,
    inputTurnId: unknown,
    operationKey: string,
  ) => IpcChannelOutboxDeliveryRef | undefined;
  sendImWithRetry: (
    imJid: string,
    text: string,
    localImagePaths: string[],
    outbox?: IpcChannelOutboxDeliveryRef,
    deliveryOptions?: ChannelMessageDeliveryOptions,
    outboxMetadata?: {
      deliveryRole?: TurnMessageDeliveryRole | null;
      inputTurnId?: string | null;
      logicalChatJid?: string | null;
    },
  ) => Promise<boolean>;
  sendTaskImageWithRetry: (
    targetJid: string,
    imageBuffer: Buffer,
    mimeType: string,
    caption?: string,
    fileName?: string,
    outbox?: IpcChannelOutboxDeliveryRef,
  ) => Promise<boolean>;
  broadcastToOwnerIMChannels: (
    sourceFolder: string,
    alreadySentJids: Set<string>,
    sendFn: (jid: string) => void,
    notifyChannels?: string[] | null,
  ) => void;
  settleAndRecordTaskIpcDeliveries: (
    runId: string | null,
    attempts: TaskNotificationDeliveryAttempt[],
  ) => Promise<{ accepted: boolean; receipt: TaskRunNotificationReceipt }>;
  resolveIpcOutputRuntimeChatJid: (
    sourceGroup: string,
    ipcAgentId: string | null | undefined,
    inputTurnId: unknown,
    targetJid: string,
  ) => string | null;
  resolveIpcOutputWorkspaceJid: (chatJid: string) => string | null;
  sendMessageWithOutcome: (
    jid: string,
    text: string,
    options: {
      sendToIM?: boolean;
      messageId?: string;
      messageMeta?: {
        turnId?: string;
        sourceKind?: MessageSourceKind;
        finalizationReason?: MessageFinalizationReason;
      };
    },
  ) => Promise<{ targetDelivered: boolean }>;
}

/** send_image 只消费其中 12 项，其余仍由 watcher 的 send_message 分支使用。 */
export type IpcSendImageDeps = Pick<
  IpcDeliveryDeps,
  | 'REPLY_LIMIT_REACHED_ERROR'
  | 'canSendCrossGroupMessage'
  | 'getIpcDeliveryTargetGroup'
  | 'writeIpcMessageResult'
  | 'taskRunAcceptsLateIpcOutput'
  | 'resolveImRoute'
  | 'channelOutboxRefForInput'
  | 'sendTaskImageWithRetry'
  | 'broadcastToOwnerIMChannels'
  | 'settleAndRecordTaskIpcDeliveries'
  | 'resolveIpcOutputRuntimeChatJid'
  | 'resolveIpcOutputWorkspaceJid'
>;
