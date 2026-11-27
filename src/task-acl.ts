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
 * `isHome` intentionally does not appear here. A Home workspace Agent is an
 * LLM exposed to untrusted content, and a schedule's `prompt` is replayed on a
 * timer under the Bot's identity in the target chat. The Home-only privileges
 * (script tasks, cross-group delivery) are capability boundaries, not
 * workspace scope: they stay at the call sites and gate *what* may be
 * scheduled, not *which* existing workspace it lands in.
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
