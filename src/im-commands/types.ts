import type { GroupQueue } from '../group-queue.js';
import type { MessageCursor, RegisteredGroup } from '../types.js';

/** IM 通道传入的 @提及成员（飞书 open_id）。 */
export interface ImMention {
  key?: string;
  name?: string;
  id?: { open_id?: string };
}

/** IM 命令模块需要的宿主动作；由 src/index.ts 注入，命令不反向 import 它。 */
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
