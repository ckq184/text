import path from 'node:path';
import { DATA_DIR, GROUPS_DIR } from './config.js';
import { buildEffectiveMcpManifest } from './effective-mcp-manifest.js';
import { loadMcpServers, resolveMcpPolicy } from './mcp-utils.js';
import {
  loadClaudeContextMcpServers,
  mergeMcpServerLayers,
  readMcpServersFile,
} from './mcp-context.js';
import { resolveEffectiveSkills } from './effective-skill-resolver.js';
import type { AgentProfile, RegisteredGroup } from './types.js';

export type CapabilityLayerSource =
  | 'builtin'
  | 'project'
  | 'workspace'
  | 'managed';

export interface EffectiveCapabilityEntry {
  id: string;
  source: CapabilityLayerSource;
  overrides: CapabilityLayerSource[];
  available: boolean;
}

export interface AgentCapabilityPreview {
  workspace: { jid: string; name: string; folder: string } | null;
  skills: {
    mode: AgentProfile['runtime_policy']['skills']['mode'];
    manifestHash: string;
    entries: EffectiveCapabilityEntry[];
    conflicts: string[];
  };
  mcp: {
    mode: AgentProfile['runtime_policy']['mcp']['mode'];
    manifestHash: string;
    entries: EffectiveCapabilityEntry[];
    conflicts: string[];
  };
  notes: string[];
}

function mergeLayers(
  layers: Array<{
    source: CapabilityLayerSource;
    ids: string[];
  }>,
): { entries: EffectiveCapabilityEntry[]; conflicts: string[] } {
  const entries = new Map<string, EffectiveCapabilityEntry>();
  const conflicts = new Set<string>();
  for (const layer of layers) {
    for (const id of new Set(layer.ids)) {
      const previous = entries.get(id);
      if (previous) conflicts.add(id);
      entries.set(id, {
        id,
        source: layer.source,
        overrides: previous
          ? [...previous.overrides, previous.source].filter(
              (source, index, all) => all.indexOf(source) === index,
            )
          : [],
        available: true,
      });
    }
  }
  return {
    entries: [...entries.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    ),
    conflicts: [...conflicts].sort(),
  };
}

function mcpIds(filePath: string): string[] {
  return Object.keys(readMcpServersFile(filePath));
}

export function buildAgentCapabilityPreview(options: {
  profile: AgentProfile;
  workspace?: { jid: string; group: RegisteredGroup };
}): AgentCapabilityPreview {
  const { profile, workspace } = options;
  const policy = profile.runtime_policy;
  const workspaceDir = workspace
    ? path.join(GROUPS_DIR, workspace.group.folder)
    : undefined;

  const skillManifest = resolveEffectiveSkills({
    layers: [
      { source: 'builtin', root: path.join(DATA_DIR, 'builtin-skills') },
      {
        source: 'project',
        root: path.resolve(process.cwd(), 'container', 'skills'),
      },
      {
        source: 'managed',
        root: path.join(DATA_DIR, 'skills'),
      },
      ...(workspaceDir
        ? [
            {
              source: 'workspace' as const,
              root: path.join(workspaceDir, '.claude', 'skills'),
            },
          ]
        : []),
    ],
    managedPolicy: policy.skills,
  });
  const skills = {
    entries: skillManifest.selected.map((skill) => ({
      id: skill.id,
      source: skill.source as CapabilityLayerSource,
      overrides: skill.overrides as CapabilityLayerSource[],
      available: true,
    })),
    conflicts: skillManifest.conflicts,
  };

  const managedMcpServers = loadMcpServers();
  const selectedManagedMcpIds =
    policy.mcp.mode === 'inherit'
      ? Object.keys(managedMcpServers)
      : policy.mcp.mode === 'custom'
        ? policy.mcp.ids.filter((id) =>
            Object.prototype.hasOwnProperty.call(managedMcpServers, id),
          )
        : [];
  const mcpLayers: Array<{
    source: CapabilityLayerSource;
    ids: string[];
  }> = [];
  if (workspaceDir) {
    mcpLayers.push({
      source: 'workspace',
      ids: [
        ...mcpIds(path.join(workspaceDir, '.mcp.json')),
        ...mcpIds(path.join(workspaceDir, '.claude', 'settings.json')),
        ...mcpIds(path.join(workspaceDir, '.claude', 'settings.local.json')),
      ],
    });
  }
  mcpLayers.push({ source: 'managed', ids: selectedManagedMcpIds });
  const mcp = mergeLayers(mcpLayers);
  const runtimeManagedServers = resolveMcpPolicy(
    managedMcpServers,
    policy.mcp,
  ).servers;
  const contextMcpServers = workspaceDir
    ? loadClaudeContextMcpServers({ workspaceDir })
    : {};
  const mcpManifest = buildEffectiveMcpManifest(
    mergeMcpServerLayers(contextMcpServers, runtimeManagedServers),
  );

  const notes = ['系统附加能力与项目上下文是叠加关系。'];
  if (!workspace)
    notes.push('选择一个工作区后可检查该工作区的项目级 Skills 与 MCP。');
  if (skills.conflicts.length > 0) {
    notes.push(
      '同名 Skill 按内置 → CKQClaw 项目 → 系统附加 → 工作区项目的顺序解析。',
    );
  }
  notes.push(
    '只有 CKQClaw 用户 Skills 可以筛选；内置、项目和工作区 Skills 按来源优先级解析。',
  );
  if (mcp.conflicts.length > 0)
    notes.push('同名 MCP 按工作区 → CKQClaw 附加的稳定顺序覆盖。');

  return {
    workspace: workspace
      ? {
          jid: workspace.jid,
          name: workspace.group.name,
          folder: workspace.group.folder,
        }
      : null,
    skills: {
      mode: policy.skills.mode,
      manifestHash: skillManifest.hash,
      ...skills,
    },
    mcp: { mode: policy.mcp.mode, manifestHash: mcpManifest.hash, ...mcp },
    notes,
  };
}
