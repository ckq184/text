import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, GROUPS_DIR } from './config.js';
import { buildEffectiveMcpManifest } from './effective-mcp-manifest.js';
import { getEffectiveExternalDir } from './runtime-config.js';
import { loadMcpServers, resolveMcpPolicy } from './mcp-utils.js';
import {
  getHostClaudeMcpSourcePaths,
  loadClaudeContextMcpServers,
  loadHostClaudeMcpServers,
  mergeMcpServerLayers,
  readMcpServersFile,
} from './mcp-context.js';
import { resolveEffectiveSkills } from './effective-skill-resolver.js';
import { resolveHostSkillPolicy } from './agent-profile-policy.js';
import type { AgentProfile, RegisteredGroup } from './types.js';

export type CapabilityLayerSource =
  | 'builtin'
  | 'host'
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
  context: {
    source: 'managed' | 'host_claude';
  };
  skills: {
    mode: AgentProfile['runtime_policy']['skills']['mode'];
    host: NonNullable<AgentProfile['runtime_policy']['skills']['host']>;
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
  const externalClaudeDir = getEffectiveExternalDir();
  const workspaceDir = workspace
    ? path.join(GROUPS_DIR, workspace.group.folder)
    : undefined;
  const hostContext = policy.context.source === 'host_claude';
  const hostSkillPolicy = resolveHostSkillPolicy(policy);

  const skillManifest = resolveEffectiveSkills({
    layers: [
      { source: 'builtin', root: path.join(DATA_DIR, 'builtin-skills') },
      ...(hostSkillPolicy.mode !== 'disabled'
        ? [
            {
              source: 'host' as const,
              root: path.join(externalClaudeDir, 'skills'),
            },
          ]
        : []),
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
    hostPolicy: hostSkillPolicy,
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
  if (hostContext) {
    mcpLayers.push({
      source: 'host',
      ids: getHostClaudeMcpSourcePaths(externalClaudeDir).flatMap(mcpIds),
    });
  }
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
    ? loadClaudeContextMcpServers({
        workspaceDir,
        externalClaudeDir,
        includeHostClaudeContext: hostContext,
      })
    : hostContext
      ? loadHostClaudeMcpServers(externalClaudeDir)
      : {};
  const mcpManifest = buildEffectiveMcpManifest(
    mergeMcpServerLayers(contextMcpServers, runtimeManagedServers),
  );

  const notes = [
    '系统附加能力与宿主机、项目上下文是叠加关系，不会因继承宿主机配置而被替换。',
  ];
  if (!workspace)
    notes.push('选择一个工作区后可检查该工作区的项目级 Skills 与 MCP。');
  if (skills.conflicts.length > 0) {
    notes.push(
      '同名 Skill 按内置 → 宿主机 → CKQClaw 项目 → 系统附加 → 工作区项目的顺序解析。',
    );
  }
  notes.push(
    'CKQClaw 用户 Skills 与宿主机 Skills 独立筛选；内置、项目和工作区 Skills 仍按来源优先级解析。',
  );
  if (hostContext) {
    notes.push(
      '宿主机 ~/.claude 只提供 MCP 与 Skills；其中的 CLAUDE.md、Rules、Agents、Commands、Hooks 和设置不会传给智能体。',
    );
  }
  if (mcp.conflicts.length > 0)
    notes.push('同名 MCP 按宿主机 → 工作区 → CKQClaw 附加的稳定顺序覆盖。');

  return {
    workspace: workspace
      ? {
          jid: workspace.jid,
          name: workspace.group.name,
          folder: workspace.group.folder,
        }
      : null,
    context: { source: policy.context.source },
    skills: {
      mode: policy.skills.mode,
      host: hostSkillPolicy,
      manifestHash: skillManifest.hash,
      ...skills,
    },
    mcp: { mode: policy.mcp.mode, manifestHash: mcpManifest.hash, ...mcp },
    notes,
  };
}
