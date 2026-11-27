import type { GroupQueue } from '../group-queue.js';
import type { MessageCursor, RegisteredGroup } from '../types.js';

/** IM 通道传入的 @提及成员（飞书 open_id）。 */
export interface ImMention {
  key?: string;
  name?: string;
  id?: { open_id?: string };
}

/**
 * THESIS-29：IM 命令模块需要的宿主动作。
 *
 * 命令 handler 不反向 import src/index.ts；queue、群持久化/mount 收尾、
 * 策略判定与 runner 入口都由宿主编排层经此接口显式传入。
 */
export interface ImCommandRuntime {
  queue: Pick<GroupQueue, 'getStatus' | 'enqueueTask' | 'stopGroup'>;
  isAdminHostOnlyPolicyActive: () => boolean;
  setCursors: (jid: string, cursor: MessageCursor) => void;
  resolveRegisteredWorkspaceJid: (targetMainJid: string) => string | null;
  markThreadMapWorkspace: (targetMainJid?: string) => void;
  persistActivationAwareGroupUpdate: (
    chatJid: string,
    previous: RegisteredGroup,
    candidate: RegisteredGroup,
  ) => boolean;
  unbindImGroup: (jid: string, reason: string) => boolean;
  registerGroup: (jid: string, group: RegisteredGroup) => void;
  resetImFailureCounters: (jid: string) => void;
  createAutoImConversationAgent: (input: {
    userId: string;
    sourceJid: string;
    groupFolder: string;
    name: string;
  }) => {
    agentId: string;
    workspaceJid: string;
    workspaceFolder: string;
  } | null;
  resolveEffectiveGroup: (group: RegisteredGroup) => {
    effectiveGroup: RegisteredGroup;
    isHome: boolean;
  };
  processAgentConversation: (
    chatJid: string,
    agentId: string,
  ) => Promise<void | boolean>;
}
