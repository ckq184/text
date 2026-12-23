import {
  discardPreparedAgentDraft,
  getAgentBuilderDraftForBuilder,
  getAgentCapabilityCatalogForBuilder,
  getAgentProfileForBuilder,
  listAgentProfilesForBuilder,
  prepareAgentBuilderDraft,
  publishAgentBuilderDraft,
  type AgentBuilderActor,
} from '../agent-builder.js';

// Agent Builder 的 IPC 操作：列表/读取/草稿读取/能力目录/准备/发布/丢弃。
// 每个 case 先验证 actor 再调用 store，统一经 respond 写回执；抛错由外层 catch 回报。

export interface IpcBuilderOpsInput {
  /** processTaskIpc 解析出的 IPC 请求 JSON（结构类型同壳层，any 语义保留）。 */
  data: any;
  tasksDir: string;
  writeTaskResult: (
    tasksDir: string,
    type: string,
    requestId: string | undefined,
    payload: Record<string, unknown>,
  ) => void;
  requireAgentBuilderActor: () => AgentBuilderActor;
}

export async function processIpcBuilderOps(
  input: IpcBuilderOpsInput,
): Promise<void> {
  const { data, tasksDir, writeTaskResult, requireAgentBuilderActor } = input;
  const respond = async (
    operation: (actor: AgentBuilderActor) => object | Promise<object>,
  ): Promise<void> => {
    try {
      const payload = await operation(requireAgentBuilderActor());
      writeTaskResult(tasksDir, data.type, data.requestId, {
        success: true,
        ...payload,
      });
    } catch (error) {
      writeTaskResult(tasksDir, data.type, data.requestId, {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const requireDraftRevision = () => {
    if (!data.draftId || data.expectedDraftRevision === undefined) {
      throw new Error('draftId and expectedDraftRevision are required');
    }
  };
  switch (data.type) {
    case 'agent_profile_list':
      return respond(() => listAgentProfilesForBuilder());

    case 'agent_profile_get':
      return respond(() => {
        if (!data.profileId) throw new Error('profileId is required');
        return getAgentProfileForBuilder(data.profileId);
      });

    case 'agent_profile_draft_get':
      return respond(() => {
        if (!data.draftId) throw new Error('draftId is required');
        return { draft: getAgentBuilderDraftForBuilder(data.draftId) };
      });

    case 'agent_capability_catalog':
      return respond(() => ({
        catalog: getAgentCapabilityCatalogForBuilder(),
      }));

    case 'agent_profile_prepare':
      return respond((actor) =>
        prepareAgentBuilderDraft(actor, {
          draftId: data.draftId,
          expectedDraftRevision: data.expectedDraftRevision,
          targetAgentProfileId: data.targetAgentProfileId,
          expectedAgentVersion: data.expectedAgentVersion,
          definition: data.definition,
          assumptions: data.assumptions,
        }),
      );

    case 'agent_profile_publish':
      return respond((actor) => {
        requireDraftRevision();
        return publishAgentBuilderDraft(
          actor,
          data.draftId,
          data.expectedDraftRevision,
        );
      });

    case 'agent_profile_discard':
      return respond(() => {
        requireDraftRevision();
        return {
          draft: discardPreparedAgentDraft(
            data.draftId,
            data.expectedDraftRevision,
          ),
        };
      });
  }
}
