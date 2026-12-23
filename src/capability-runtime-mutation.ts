import { deleteWorkspaceSessions, listAgentProfiles } from './db.js';
import {
  getWorkspaceRuntimeJids,
  listWorkspaceGroupsForAgentProfile,
  quiesceWorkspaceRunnersAroundCommit,
  WorkspaceRuntimeQuiesceError,
  type WorkspaceRuntimeQuiesceTarget,
} from './agent-profile-runtime.js';
import { getWebDeps } from './web-context.js';

export type CapabilityMutationImpact =
  | {
      kind: 'skills';
      /** Omit when a bulk operation may add/update more than one Skill. */
      ids?: string[];
    }
  | {
      kind: 'mcp';
      /** Omit when a bulk import may add/update more than one MCP server. */
      ids?: string[];
    };

export class CapabilityRuntimeCommitError extends Error {
  constructor(
    public readonly cause: unknown,
    public readonly runtimeJids: string[],
  ) {
    super(
      'Capability mutation may have persisted; runtime cleanup is required',
    );
    this.name = 'CapabilityRuntimeCommitError';
  }
}

function profileUsesCapability(
  profile: ReturnType<typeof listAgentProfiles>[number],
  impact: CapabilityMutationImpact,
): boolean {
  const policy =
    impact.kind === 'skills'
      ? profile.runtime_policy.skills
      : profile.runtime_policy.mcp;
  if (policy.mode === 'disabled') return false;
  if (policy.mode === 'inherit') return true;
  if (!impact.ids || impact.ids.length === 0) return true;

  const ids = new Set(impact.ids);
  return policy.ids.some((id) => ids.has(id));
}

function listCapabilityMutationRuntimeTargets(
  impact: CapabilityMutationImpact,
): WorkspaceRuntimeQuiesceTarget[] {
  const byFolder = new Map<string, WorkspaceRuntimeQuiesceTarget>();
  for (const profile of listAgentProfiles()) {
    if (!profileUsesCapability(profile, impact)) continue;
    for (const workspace of listWorkspaceGroupsForAgentProfile(profile.id)) {
      if (!byFolder.has(workspace.group.folder)) {
        byFolder.set(workspace.group.folder, {
          folder: workspace.group.folder,
          primaryJid: workspace.jid,
        });
      }
    }
  }
  return Array.from(byFolder.values());
}

function invalidateWorkspaceSessions(
  targets: WorkspaceRuntimeQuiesceTarget[],
): void {
  const deps = getWebDeps();
  for (const target of targets) {
    deleteWorkspaceSessions(target.folder);
    if (deps) delete deps.sessions[target.folder];
  }
}

/**
 * Stop every runner whose effective Agent policy can observe a managed
 * capability mutation. The capability commit and SDK-session invalidation run
 * under the queue mutation pause. Any uncertain/failed commit or post-commit
 * teardown installs the existing runtime-safety gate, so queued work cannot
 * restart with a stale MCP JSON/credential or Skill snapshot.
 */
export async function mutateCapabilityAroundRuntimeQuiesce<T>(
  impact: CapabilityMutationImpact,
  reason: string,
  commit: () => Promise<T> | T,
): Promise<{ value: T; invalidatedRuntimeJids: number }> {
  const deps = getWebDeps();
  // Route-level unit tests and early startup have no live queue/runners. Avoid
  // touching Agent/workspace DB projections before WebDeps is initialized.
  if (!deps) {
    return { value: await commit(), invalidatedRuntimeJids: 0 };
  }
  const targets = listCapabilityMutationRuntimeTargets(impact);
  if (targets.length === 0) {
    const value = await commit();
    invalidateWorkspaceSessions(targets);
    return { value, invalidatedRuntimeJids: 0 };
  }

  const knownRuntimeJids = Array.from(
    new Set(
      targets.flatMap((target) =>
        getWorkspaceRuntimeJids(deps, target.folder, target.primaryJid),
      ),
    ),
  );
  try {
    const result = await quiesceWorkspaceRunnersAroundCommit(
      deps,
      targets,
      {
        reason,
        onPostCommitFailure: (runtimeJids) =>
          deps.queue.blockGroupsForRuntimeSafety?.(
            runtimeJids,
            `${reason}: post-commit runtime cleanup failed`,
          ),
      },
      async () => {
        try {
          const value = await commit();
          invalidateWorkspaceSessions(targets);
          return value;
        } catch (error) {
          // Filesystem-backed capability commits can fail after an atomic
          // rename has already made part of the new state visible. Treat the
          // outcome as uncertain and keep all affected work fail-closed until
          // a retry completes cleanup.
          deps.queue.blockGroupsForRuntimeSafety?.(
            knownRuntimeJids,
            `${reason}: capability commit outcome requires cleanup`,
          );
          throw new CapabilityRuntimeCommitError(error, knownRuntimeJids);
        }
      },
    );
    deps.queue.unblockGroupsForRuntimeSafety?.(result.runtimeJids);
    return {
      value: result.value,
      invalidatedRuntimeJids: result.runtimeJids.length,
    };
  } catch (error) {
    throw error;
  }
}

/** Repair a persistent runtime-safety gate left by a previous retryable call. */
export async function repairCapabilityRuntimeSafetyBlock(
  impact: CapabilityMutationImpact,
  reason: string,
): Promise<number> {
  const deps = getWebDeps();
  if (!deps) return 0;
  const targets = listCapabilityMutationRuntimeTargets(impact);
  const hasBlockedRuntime = targets.some((target) =>
    getWorkspaceRuntimeJids(deps, target.folder, target.primaryJid).some(
      (jid) => deps.queue.isGroupRuntimeSafetyBlocked?.(jid) ?? false,
    ),
  );
  if (!hasBlockedRuntime) return 0;
  return (
    await mutateCapabilityAroundRuntimeQuiesce(
      impact,
      `${reason}: retrying pending runtime cleanup`,
      () => undefined,
    )
  ).invalidatedRuntimeJids;
}

/** Response body for a failed runtime cleanup; null when the error is something else. */
export function runtimeMutationFailure(error: unknown, action: string) {
  if (error instanceof WorkspaceRuntimeQuiesceError) {
    return {
      error: error.persisted
        ? `${action} was saved, but runtime cleanup failed; retry the request`
        : `Failed to stop affected workspaces; ${action} was not saved`,
      persisted: error.persisted,
      retryable: true,
    };
  }
  if (error instanceof CapabilityRuntimeCommitError) {
    return {
      error: `${action} has an uncertain commit outcome; retry the request to finish fail-closed cleanup`,
      persisted: 'unknown',
      retryable: true,
    };
  }
  return null;
}
