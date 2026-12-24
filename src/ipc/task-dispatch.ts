import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';
import { getRegisteredGroup, getHomeGroup } from '../db.js';
import { extractDurableTaskRunIdFromNamespace } from '../isolated-task-ipc.js';
import { resolveBroadcastFolder } from '../task-routing.js';
import {
  canIpcActorAccessGroup,
  canIpcActorManageTask,
  type TaskAclDeps,
} from '../task-acl.js';
import type { AgentBuilderActor } from '../agent-builder.js';
import {
  processIpcMemoryOwnerOps,
  requireAgentBuilderActorImpl,
} from './memory-owner-ops.js';
import { processIpcBuilderOps } from './builder-ops.js';
import { processIpcTaskOps } from './task-ops.js';
import { processIpcSendFile } from './file-delivery.js';
import { processIpcFeishuCapability } from './feishu-capability-ops.js';
import {
  processIpcInstallSkill,
  processIpcRegisterGroup,
  processIpcUninstallSkill,
} from './skill-registry-ops.js';
import type { IpcSendFileInput } from './file-delivery.js';
import type { IpcSkillRegistryInput } from './skill-registry-ops.js';
import type { IpcFeishuCapabilityInput } from './feishu-capability-ops.js';

// 任务类 IPC 的入口：装配 ACL 谓词与 actor，再按 data.type 分发到各模块。
// index.ts 的依赖经 input 注入，避免成环。
// registeredGroups 会被整体替换，必须经 getRegisteredGroups() 现读。

export type IpcTaskRequest = {
  type: string;
  taskId?: string;
  runId?: string;
  expectedRevision?: number;
  idempotencyKey?: string;
  isScheduledTask?: boolean;
  prompt?: string;
  schedule_type?: string;
  schedule_value?: string;
  context_mode?: string;
  execution_type?: string;
  execution_mode?: string;
  script_command?: string;
  groupFolder?: string;
  chatJid?: string;
  targetJid?: string;
  // For register_group
  jid?: string;
  name?: string;
  folder?: string;
  containerConfig?: RegisteredGroup['containerConfig'];
  executionMode?: string;
  // For install_skill / uninstall_skill
  package?: string;
  requestId?: string;
  skillId?: string;
  // For send_file
  filePath?: string;
  fileName?: string;
  // For list_tasks / list_task_runs / workspace_memory snapshots
  includeDeleted?: boolean;
  limit?: number;
  before?: string;
  // Host-side Feishu capability broker
  inputTurnId?: string;
  operation?: string;
  params?: Record<string, unknown>;
  // Workspace Memory v2. Workspace/actor/sourceType are never accepted from
  // IPC; processTaskIpc derives them from the verified namespace.
  query?: string;
  kind?: string;
  maxChars?: number;
  itemId?: string;
  title?: string;
  content?: string;
  canonicalKey?: string | null;
  importance?: number;
  confidence?: number;
  validFrom?: string | null;
  validUntil?: string | null;
  expiresAt?: string | null;
  patch?: Record<string, unknown>;
  sessionId?: string;
  timestamp?: string;
  runnerInstanceId?: string;
  mutationSignature?: string;
  // Dedicated built-in CKQClaw Owner Profile facade.
  preferredAddress?: string;
  expectedOnboardingRevision?: number;
  leaseToken?: number;
  // For the main CKQClaw's conversational Agent Builder
  profileId?: string;
  draftId?: string;
  expectedDraftRevision?: number;
  targetAgentProfileId?: string;
  expectedAgentVersion?: number;
  definition?: unknown;
  assumptions?: string[];
};

export type IpcFileDeliveryDeps = Omit<
  IpcSendFileInput,
  | 'data'
  | 'sourceGroup'
  | 'isHome'
  | 'sourceGroupEntry'
  | 'tasksDir'
  | 'ipcAgentId'
  | 'ipcTaskId'
  | 'durableTaskRunId'
  | 'broadcastFolder'
>;
export type IpcSkillRegistryDeps = Omit<
  IpcSkillRegistryInput,
  'data' | 'sourceGroup'
>;
export type IpcFeishuCapabilityDeps = Omit<
  IpcFeishuCapabilityInput,
  'data' | 'sourceGroup' | 'ipcAgentId' | 'tasksDir'
>;

export interface IpcTaskDispatchInput {
  data: IpcTaskRequest;
  sourceGroup: string;
  isHome: boolean;
  sourceGroupEntry: RegisteredGroup | undefined;
  tasksDir: string;
  ipcAgentId: string | null;
  ipcTaskId: string | null;
  getRegisteredGroups: () => Record<string, RegisteredGroup>;
  writeTaskResult: (
    tasksDir: string,
    type: string,
    requestId: string | undefined,
    payload: Record<string, unknown>,
  ) => void;
  SAFE_REQUEST_ID_RE: RegExp;
  isAdminHostOnlyPolicyActive: () => boolean;
  ipcFileDeliveryDeps: IpcFileDeliveryDeps;
  ipcSkillRegistryDeps: IpcSkillRegistryDeps;
  ipcFeishuCapabilityDeps: IpcFeishuCapabilityDeps;
}

export async function processTaskIpcImpl(
  input: IpcTaskDispatchInput,
): Promise<void> {
  const {
    data,
    sourceGroup,
    isHome,
    sourceGroupEntry,
    tasksDir,
    ipcAgentId,
    ipcTaskId,
    getRegisteredGroups,
    writeTaskResult,
    SAFE_REQUEST_ID_RE,
    isAdminHostOnlyPolicyActive,
    ipcFileDeliveryDeps,
    ipcSkillRegistryDeps,
    ipcFeishuCapabilityDeps,
  } = input;
  const durableTaskRunId = extractDurableTaskRunIdFromNamespace(ipcTaskId);
  const ownerHomeFolderCandidate = getHomeGroup()?.folder ?? null;
  const broadcastFolder = resolveBroadcastFolder(
    sourceGroup,
    ownerHomeFolderCandidate,
  );

  // Scheduled-task reachability for this IPC surface. The predicate itself
  // lives in src/task-acl.ts so it is unit-testable and cannot silently
  // regress; see that module for why Home access is deliberately absent.
  const taskAclDeps: TaskAclDeps = {
    lookupGroup: (jid) => getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
  };
  const ipcActorCanAccessGroupJid = (targetJid: string): boolean =>
    canIpcActorAccessGroup(targetJid, taskAclDeps);
  const ipcActorCanManageTask = (task: {
    group_folder: string;
    chat_jid: string;
  }): boolean => canIpcActorManageTask(sourceGroup, task, taskAclDeps);

  const requireAgentBuilderActor = (): AgentBuilderActor =>
    requireAgentBuilderActorImpl({
      data,
      sourceGroup,
      sourceGroupEntry,
      ipcAgentId,
      ipcTaskId,
      getRegisteredGroups,
    });

  // 在函数内构造：两个 ACL 谓词是本函数的局部闭包。
  const ipcTaskOpsDeps = {
    writeTaskResult,
    getRegisteredGroups,
    ipcActorCanAccessGroupJid,
    ipcActorCanManageTask,
    isAdminHostOnlyPolicyActive,
    SAFE_REQUEST_ID_RE,
  };

  // Skills are account-wide. Only Home runners offer these tools, but a
  // container can write the request file itself.
  if (
    !isHome &&
    (data.type === 'install_skill' || data.type === 'uninstall_skill')
  ) {
    logger.warn(
      { sourceGroup, type: data.type },
      'Unauthorized skill request blocked',
    );
    writeTaskResult(tasksDir, data.type, data.requestId, {
      success: false,
      error: 'Only the Home workspace can manage skills',
    });
    return;
  }

  switch (data.type) {
    case 'ckqclaw_owner_profile':
    case 'workspace_memory':
      await processIpcMemoryOwnerOps({
        writeTaskResult,
        SAFE_REQUEST_ID_RE,
        data,
        sourceGroup,
        sourceGroupEntry,
        tasksDir,
        ipcAgentId,
        ipcTaskId,
        isHome,
        getRegisteredGroups,
      });
      break;

    case 'agent_profile_list':
    case 'agent_profile_get':
    case 'agent_profile_draft_get':
    case 'agent_capability_catalog':
    case 'agent_profile_prepare':
    case 'agent_profile_publish':
    case 'agent_profile_discard':
      await processIpcBuilderOps({
        writeTaskResult,
        requireAgentBuilderActor,
        data,
        tasksDir,
      });
      break;

    case 'schedule_task':
    case 'pause_task':
    case 'resume_task':
    case 'cancel_task':
    case 'update_task':
    case 'run_task_now':
    case 'stop_task_run':
    case 'restore_task':
    case 'list_task_runs':
    case 'list_tasks':
      await processIpcTaskOps({
        ...ipcTaskOpsDeps,
        data,
        sourceGroup,
        isHome,
        tasksDir,
        ipcAgentId,
      });
      break;

    case 'feishu_capability': {
      await processIpcFeishuCapability({
        ...ipcFeishuCapabilityDeps,
        data,
        sourceGroup,
        ipcAgentId,
        tasksDir,
      });
      break;
    }

    case 'register_group':
      processIpcRegisterGroup({
        ...ipcSkillRegistryDeps,
        data,
        sourceGroup,
        isHome,
      });
      break;

    case 'install_skill':
      await processIpcInstallSkill({
        ...ipcSkillRegistryDeps,
        data,
        sourceGroup,
      });
      break;

    case 'uninstall_skill':
      await processIpcUninstallSkill({
        ...ipcSkillRegistryDeps,
        data,
        sourceGroup,
      });
      break;

    case 'send_file':
      await processIpcSendFile({
        data,
        sourceGroup,
        isHome,
        sourceGroupEntry,
        tasksDir,
        ipcAgentId,
        ipcTaskId,
        durableTaskRunId,
        broadcastFolder,
        ...ipcFileDeliveryDeps,
      });
      break;

    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
