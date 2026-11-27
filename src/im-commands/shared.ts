import {
  getAllRegisteredGroups,
  getJidsByFolder,
  getRegisteredGroup,
  listAgentsByJid,
} from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import type { WorkspaceInfo } from '../im-command-utils.js';

/**
 * Collect every Web workspace as pure WorkspaceInfo[].
 */
export function collectWorkspaces(): WorkspaceInfo[] {
  const seen = new Set<string>();
  const workspaces: WorkspaceInfo[] = [];

  for (const [jid, g] of Object.entries(getAllRegisteredGroups())) {
    if (!jid.startsWith('web:')) continue;
    if (seen.has(g.folder)) continue;
    seen.add(g.folder);

    const agents = listAgentsByJid(jid)
      .filter((a) => a.kind === 'conversation')
      .map((a) => ({ id: a.id, name: a.name, status: a.status }));

    workspaces.push({ folder: g.folder, name: g.name, agents });
  }

  return workspaces;
}

export function resolveBindingTarget(rawSpec: string): {
  target_agent_id?: string;
  target_main_jid?: string;
  display: string;
} | null {
  const spec = rawSpec.trim();
  if (!spec) return null;

  const [workspaceSpecRaw, sessionSpecRaw] = spec.split('/', 2);
  const workspaceSpec = workspaceSpecRaw.trim().toLowerCase();
  const sessionSpec = sessionSpecRaw?.trim().toLowerCase();
  const workspaces = collectWorkspaces();
  const workspace = workspaces.find(
    (ws) =>
      ws.folder.toLowerCase() === workspaceSpec ||
      ws.name.trim().toLowerCase() === workspaceSpec,
  );
  if (!workspace) return null;

  if (
    !sessionSpec ||
    sessionSpec === 'main' ||
    sessionSpec === '主会话' ||
    sessionSpec === '主对话'
  ) {
    const mainJid = findWebJidForFolder(workspace.folder);
    if (!mainJid) return null;
    return {
      target_main_jid: mainJid,
      display: `${workspace.name} / 主会话`,
    };
  }

  const agent = workspace.agents.find(
    (item) =>
      item.id.toLowerCase().startsWith(sessionSpec) ||
      item.name.trim().toLowerCase() === sessionSpec,
  );
  if (!agent) return null;

  return {
    target_agent_id: agent.id,
    display: `${workspace.name} / ${agent.name}`,
  };
}

/**
 * Find the primary web JID for a folder (the one used for web:xxx groups).
 */
export function findWebJidForFolder(folder: string): string | null {
  for (const [jid, group] of Object.entries(getRegisteredGroups())) {
    if (group.folder === folder && jid.startsWith('web:')) return jid;
  }
  const jids = getJidsByFolder(folder);
  for (const jid of jids) {
    if (jid.startsWith('web:')) return jid;
  }
  return null;
}

/**
 * Find the display name for a folder by looking up its web group.
 */
export function findGroupNameByFolder(folder: string): string {
  const webJid = findWebJidForFolder(folder);
  if (webJid) {
    const group = getRegisteredGroups()[webJid] ?? getRegisteredGroup(webJid);
    if (group) return group.name;
  }
  return folder;
}
