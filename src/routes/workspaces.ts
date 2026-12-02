/**
 * 工作区治理 REST API（挂载于 /api/workspaces，见 src/web.ts）。
 *
 * 路由一览：
 * - GET  /  可见工作区摘要列表
 *
 * 权限模型：只要求登录会话；列表只返回可见且可解析的 web 工作区。细分治理
 * 字段随工作区摘要返回。
 */
import { Hono } from 'hono';
import type { Variables } from '../web-context.js';
import { authMiddleware } from '../middleware/auth.js';
import type { RegisteredGroup } from '../types.js';
import {
  getAgentProfile,
  getRegisteredGroup,
  getWorkspaceAgentProfileId,
  getWorkspaceInteractionMode,
  listAgentChannelMountsByWorkspace,
  listWorkspaceRecords,
  listWorkspaceRuntimeSessionsByWorkspace,
  type WorkspaceRecord,
} from '../db.js';

const workspaceRoutes = new Hono<{ Variables: Variables }>();

type ResolvedWorkspaceAccess = {
  workspace: WorkspaceRecord;
  group: RegisteredGroup & { jid: string };
};

function resolveWorkspaceAccess(
  workspace: WorkspaceRecord,
): ResolvedWorkspaceAccess | null {
  const group = getRegisteredGroup(workspace.jid);
  if (!group || !workspace.jid.startsWith('web:')) return null;
  return { workspace, group: { ...group, jid: workspace.jid } };
}

function getAgentProfileSnapshot(workspace: WorkspaceRecord) {
  const profileId = getWorkspaceAgentProfileId(workspace.folder);
  if (!profileId) return null;
  const profile = getAgentProfile(profileId);
  if (!profile || profile.status !== 'active') return null;
  return {
    id: profile.id,
    name: profile.name,
    version: profile.version,
    identity_hash: profile.identity_hash,
    runtime_policy: profile.runtime_policy,
    is_default: profile.is_default,
  };
}

function serializeWorkspaceSummary(access: ResolvedWorkspaceAccess) {
  const { workspace, group } = access;
  const runtimeSessions = listWorkspaceRuntimeSessionsByWorkspace(
    workspace.jid,
  );
  const channelMounts = listAgentChannelMountsByWorkspace(workspace.jid);
  return {
    jid: workspace.jid,
    folder: workspace.folder,
    owner_user_id: workspace.owner_user_id,
    name: workspace.name,
    status: workspace.status,
    is_home: workspace.is_home,
    execution_mode: group.executionMode ?? 'container',
    interaction_mode: getWorkspaceInteractionMode(workspace.folder),
    custom_cwd: group.customCwd ?? null,
    agent_profile: getAgentProfileSnapshot(workspace),
    runtime_session_count: runtimeSessions.length,
    channel_mount_count: channelMounts.length,
    created_at: workspace.created_at,
    updated_at: workspace.updated_at,
  };
}

function listWorkspaces(): ResolvedWorkspaceAccess[] {
  return listWorkspaceRecords()
    .map((workspace) => resolveWorkspaceAccess(workspace))
    .filter((access): access is ResolvedWorkspaceAccess => access !== null);
}

workspaceRoutes.get('/', authMiddleware, (c) => {
  const workspaces = listWorkspaces().map((access) =>
    serializeWorkspaceSummary(access),
  );
  return c.json({ workspaces });
});

export default workspaceRoutes;
