import type { RegisteredGroup } from './types.js';

/**
 * Scheduled-task reachability for the IPC/MCP surface.
 *
 * The REST surface (`src/routes/tasks.ts`) answers any request for an
 * existing task, so this surface reaches the same verdict for the same row:
 * a target the Agent can address is simply a target that exists. There is no
 * per-account ownership — a single-account install has one owner for every
 * row — and `registered_groups.created_by` is not consulted.
 *
 * Reachability ignores `isHome`; execution does not. Making a prompt run on
 * the host in another workspace is a Home-only privilege (ISSUE-28), checked
 * by `canIpcActorExecuteTask` on top of reachability, because a container can
 * write IPC requests directly and bypass the runner-side checks.
 */

export interface TaskAclDeps {
  /** Resolve a registered group by JID. */
  lookupGroup: (jid: string) => RegisteredGroup | undefined;
}

/** The target group exists. */
export function canIpcActorAccessGroup(
  targetJid: string,
  deps: TaskAclDeps,
): boolean {
  return deps.lookupGroup(targetJid) !== undefined;
}

/**
 * Same verdict for an existing task, addressed through its bound chat. A task
 * that belongs to the Agent's own folder is addressable even when its chat
 * row is gone: the folder is the Agent's own scope.
 */
export function canIpcActorManageTask(
  sourceFolder: string,
  task: { group_folder: string; chat_jid: string },
  deps: TaskAclDeps,
): boolean {
  if (task.group_folder === sourceFolder) return true;
  return canIpcActorAccessGroup(task.chat_jid, deps);
}

/**
 * Whether the actor may create, change or trigger this task's execution.
 * Non-Home actors may not reach host execution outside their own workspace.
 * A workspace is host when any of its rows is: IM rows sharing the Home folder
 * inherit its mode.
 */
export function canIpcActorExecuteTask(
  actor: { sourceFolder: string; isHome: boolean },
  task: {
    group_folder: string;
    chat_jid: string;
    execution_mode?: string | null;
  },
  groups: Record<string, RegisteredGroup>,
): boolean {
  if (actor.isHome) return true;
  const folders = [task.group_folder, groups[task.chat_jid]?.folder].filter(
    (folder) => folder && folder !== actor.sourceFolder,
  );
  if (folders.length === 0) return true;
  if (task.execution_mode === 'host') return false;
  return !Object.values(groups).some(
    (group) => group.executionMode === 'host' && folders.includes(group.folder),
  );
}
