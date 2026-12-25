import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';
import {
  getAgent,
  getAgentBuilderInputMessage,
  getAgentProfileForWorkspace,
  getJidsByFolder,
  getRegisteredGroup,
  getActiveAccount,
} from '../db.js';
import {
  WorkspaceMemoryServiceError,
  createWorkspaceMemory,
  forgetWorkspaceMemory,
  getWorkspaceMemory,
  getWorkspaceMemorySnapshot,
  searchWorkspaceMemory,
  updateWorkspaceMemory,
} from '../memory-service.js';
import {
  buildWorkspaceMemoryUpdateInput,
  workspaceMemoryWriteRejection,
} from '../workspace-memory-ipc.js';
import { verifyAndConsumeWorkspaceMemoryMutation } from '../workspace-memory-capability.js';
import {
  agentBuilderTurnScope,
  getAgentBuilderRuntimeRejection,
  isAgentBuilderOwnerInput,
} from '../agent-builder-turn-auth.js';
import type { AgentBuilderActor } from '../agent-builder.js';
import { activeAgentBuilderTurns } from '../host-state.js';

// workspace_memory 的 IPC 处理，以及 Agent Builder 的 actor 构建器。
// registeredGroups 会被整体替换，必须经 getRegisteredGroups() 现读。

export interface IpcActorContextInput {
  /** processTaskIpc 解析出的 IPC 请求 JSON（结构类型同壳层，any 语义保留）。 */
  data: any;
  sourceGroup: string;
  ipcAgentId: string | null;
  ipcTaskId: string | null;
  getRegisteredGroups: () => Record<string, RegisteredGroup>;
}

export function requireAgentBuilderActorImpl(
  input: IpcActorContextInput,
): AgentBuilderActor {
  const { data, sourceGroup, ipcAgentId, ipcTaskId, getRegisteredGroups } =
    input;
  // The account behind every IPC root is the single CKQClaw account.
  const user = getActiveAccount();
  if (!user) {
    throw new Error('No active account');
  }
  const sourceProfile = getAgentProfileForWorkspace(sourceGroup);
  const runtimeAgent = ipcAgentId ? getAgent(ipcAgentId) : undefined;
  const runtimeRejection = getAgentBuilderRuntimeRejection({
    isScheduledTask: data.isScheduledTask === true,
    isolatedTaskId: ipcTaskId,
    runtimeAgentId: ipcAgentId,
    runtimeAgentKind: runtimeAgent?.kind ?? null,
    runtimeAgentFolder: runtimeAgent?.group_folder ?? null,
    sourceFolder: sourceGroup,
    sourceProfileIsDefault: sourceProfile?.is_default === true,
  });
  if (runtimeRejection) throw new Error(runtimeRejection);

  const activeTurn = activeAgentBuilderTurns.requireOwnerHumanTurn(
    agentBuilderTurnScope(sourceGroup, ipcAgentId),
    getAgentBuilderInputMessage,
    (input) =>
      isAgentBuilderOwnerInput(
        input,
        user.id,
        (jid) => getRegisteredGroups()[jid] ?? getRegisteredGroup(jid),
      ),
  );
  return {
    user,
    sourceGroup,
    sourceChatJid: activeTurn.chatJid,
    sourceTurnId: activeTurn.messageId,
    sourceMessageContent: activeTurn.content,
  };
}

export interface IpcMemoryOwnerOpsInput {
  /** processTaskIpc 解析出的 IPC 请求 JSON（结构类型同壳层，any 语义保留）。 */
  data: any;
  sourceGroup: string;
  tasksDir: string;
  ipcAgentId: string | null;
  ipcTaskId: string | null;
  writeTaskResult: (
    tasksDir: string,
    type: string,
    requestId: string | undefined,
    payload: Record<string, unknown>,
  ) => void;
  SAFE_REQUEST_ID_RE: RegExp;
}

export async function processIpcMemoryOwnerOps(
  input: IpcMemoryOwnerOpsInput,
): Promise<void> {
  const {
    data,
    sourceGroup,
    tasksDir,
    ipcAgentId,
    ipcTaskId,
    writeTaskResult,
    SAFE_REQUEST_ID_RE,
  } = input;
  switch (data.type) {
    case 'workspace_memory': {
      const finish = (payload: Record<string, unknown>): void =>
        writeTaskResult(tasksDir, 'workspace_memory', data.requestId, payload);
      try {
        if (!data.requestId || !SAFE_REQUEST_ID_RE.test(data.requestId)) {
          throw new Error('Invalid Workspace Memory request ID');
        }
        const actor = getActiveAccount();
        if (!actor) {
          throw new WorkspaceMemoryServiceError(
            'not_found',
            'Workspace memory not found',
          );
        }
        // Folder IPC is shared by Web and bound IM sessions. Resolve the
        // canonical registered Web workspace; never trust a model-supplied JID.
        const siblingJids = getJidsByFolder(sourceGroup);
        const workspaceJid =
          siblingJids.find((jid) => jid.startsWith('web:')) ?? siblingJids[0];
        if (!workspaceJid) {
          throw new WorkspaceMemoryServiceError(
            'not_found',
            'Workspace memory not found',
          );
        }
        const base = {
          actor: { id: actor.id },
          workspaceJid,
        };
        const hostTurnKind = ipcTaskId
          ? ('scheduled' as const)
          : activeAgentBuilderTurns.classifyActiveTurn(
              agentBuilderTurnScope(sourceGroup, ipcAgentId),
              data.inputTurnId,
              getAgentBuilderInputMessage,
            );
        const runtimeAgentKind = ipcAgentId
          ? (getAgent(ipcAgentId)?.kind ?? null)
          : null;
        const sourceType =
          hostTurnKind === 'scheduled'
            ? ('scheduled_task' as const)
            : ('agent_runtime' as const);
        const mutation = {
          sourceType,
          provenance: {
            // Correlation fields are non-authoritative provenance only. Actor,
            // workspace, and source type are host-derived above.
            sourceId: data.inputTurnId ?? null,
            sessionId: data.sessionId ?? null,
            observedAt: new Date().toISOString(),
          },
        };
        const mutationOperation =
          data.operation === 'create' ||
          data.operation === 'update' ||
          data.operation === 'delete';
        const capabilityValid =
          mutationOperation &&
          (!ipcAgentId || runtimeAgentKind === 'conversation') &&
          hostTurnKind === 'interactive' &&
          verifyAndConsumeWorkspaceMemoryMutation(
            {
              groupFolder: sourceGroup,
              agentId: ipcAgentId,
              taskRunId: ipcTaskId,
            },
            data as Record<string, unknown>,
            data.mutationSignature,
          );
        const writeRejection = workspaceMemoryWriteRejection({
          operation: data.operation,
          hostTurnKind,
          runtimeAgentId: ipcAgentId,
          runtimeAgentKind,
          capabilityValid,
        });
        if (writeRejection) {
          finish({
            success: false,
            ...writeRejection,
          });
          break;
        }

        let result: Record<string, unknown>;
        switch (data.operation) {
          case 'snapshot': {
            const snapshot = getWorkspaceMemorySnapshot({
              ...base,
              query: data.query,
              kind: data.kind as
                | 'fact'
                | 'decision'
                | 'lesson'
                | 'open_loop'
                | undefined,
              limit: data.limit,
              maxChars: data.maxChars,
            });
            result = { snapshot };
            logger.info(
              {
                sourceGroup,
                workspaceJid,
                storeRevision: snapshot.storeRevision,
                retrievalTrace: snapshot.retrievalTrace,
              },
              'Workspace Memory snapshot retrieved for runtime turn',
            );
            break;
          }
          case 'search':
            result = searchWorkspaceMemory({
              ...base,
              query: data.query ?? '',
              kind: data.kind as
                | 'fact'
                | 'decision'
                | 'lesson'
                | 'open_loop'
                | undefined,
              limit: data.limit,
            });
            break;
          case 'get':
            result = getWorkspaceMemory({
              ...base,
              itemId: data.itemId ?? '',
            });
            break;
          case 'create':
            result = createWorkspaceMemory({
              ...base,
              ...mutation,
              kind: data.kind as 'fact' | 'decision' | 'lesson' | 'open_loop',
              title: data.title,
              content: data.content ?? '',
              canonicalKey: data.canonicalKey,
              importance: data.importance,
              confidence: data.confidence,
              validFrom: data.validFrom,
              validUntil: data.validUntil,
              expiresAt: data.expiresAt,
              idempotencyKey: data.idempotencyKey,
            });
            break;
          case 'update': {
            result = updateWorkspaceMemory(
              buildWorkspaceMemoryUpdateInput(data, {
                ...base,
                ...mutation,
              }) as unknown as Parameters<typeof updateWorkspaceMemory>[0],
            );
            break;
          }
          case 'delete':
            result = forgetWorkspaceMemory({
              ...base,
              ...mutation,
              itemId: data.itemId ?? '',
              expectedRevision: data.expectedRevision ?? 0,
              idempotencyKey: data.idempotencyKey,
            });
            break;
          default:
            throw new WorkspaceMemoryServiceError(
              'invalid_request',
              'Unknown Workspace Memory operation',
            );
        }
        finish({ success: true, ...result });
      } catch (error) {
        const code =
          error instanceof WorkspaceMemoryServiceError
            ? error.code
            : 'internal_error';
        finish({
          success: false,
          code,
          error:
            error instanceof WorkspaceMemoryServiceError
              ? error.message
              : 'Internal error while processing Workspace Memory request.',
          ...(error instanceof WorkspaceMemoryServiceError && error.details
            ? { details: error.details }
            : {}),
        });
        logger.warn(
          {
            sourceGroup,
            operation: data.operation,
            code,
            error: error instanceof Error ? error.message : String(error),
          },
          'Workspace Memory IPC request failed',
        );
      }
      break;
    }
  }
}
