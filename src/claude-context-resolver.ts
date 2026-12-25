import path from 'path';

import type { ClaudeContextAudit } from './run-context-snapshot.js';
import type { RegisteredGroup } from './types.js';
import {
  reconcileSessionSkills,
  resolveEffectiveSkills,
  type EffectiveSkillManifest,
  type ManagedSkillPolicy,
} from './effective-skill-resolver.js';

interface ClaudeContextPlanArgs {
  executionMode: 'host' | 'container';
  group: RegisteredGroup;
  projectRoot: string;
  dataDir: string;
  groupSessionsDir?: string;
  mountUserSkills?: boolean;
  userSkillsDirOverride?: string;
  managedSkillPolicy?: ManagedSkillPolicy;
}

interface ClaudeContextPlan {
  executionMode: 'host' | 'container';
  userSkillsDir?: string;
  effectiveSkills: EffectiveSkillManifest;
  audit: ClaudeContextAudit;
}

interface HostClaudeContextSyncResult {
  warnings: string[];
}

interface SyncHostClaudeContextOptions {
  /**
   * Host mode materializes Skill symlinks. Container mode only clears stale
   * session links because Docker supplies per-Skill read-only mounts.
   */
  materializeLinks?: boolean;
}

export function buildClaudeContextPlan(
  args: ClaudeContextPlanArgs,
): ClaudeContextPlan {
  const builtinSkillsDir = path.join(args.dataDir, 'builtin-skills');
  const projectSkillsDir = path.join(args.projectRoot, 'container', 'skills');
  const userSkillsDir =
    args.mountUserSkills !== false
      ? (args.userSkillsDirOverride ?? path.join(args.dataDir, 'skills'))
      : undefined;
  const workspaceSkillsDir = path.join(
    args.dataDir,
    'groups',
    args.group.folder,
    '.claude',
    'skills',
  );
  const hostSkillsRuntime = args.groupSessionsDir
    ? path.join(args.groupSessionsDir, 'skills')
    : undefined;
  const effectiveSkills = resolveEffectiveSkills({
    layers: [
      { source: 'builtin', root: builtinSkillsDir },
      { source: 'project', root: projectSkillsDir },
      ...(userSkillsDir
        ? [{ source: 'managed' as const, root: userSkillsDir }]
        : []),
      { source: 'workspace', root: workspaceSkillsDir },
    ],
    managedPolicy: args.managedSkillPolicy,
  });
  const skillAuditNames = {
    builtin: 'builtin',
    project: 'project',
    managed: 'managed',
    workspace: 'workspace',
  } as const;
  const skillSourceRoots = new Map<keyof typeof skillAuditNames, Set<string>>();
  for (const candidate of effectiveSkills.candidates) {
    const roots = skillSourceRoots.get(candidate.source) ?? new Set<string>();
    roots.add(path.dirname(candidate.path));
    skillSourceRoots.set(candidate.source, roots);
  }
  const configuredSkillRoots: Partial<
    Record<keyof typeof skillAuditNames, string[]>
  > = {
    builtin: [builtinSkillsDir],
    project: [projectSkillsDir],
    ...(userSkillsDir ? { managed: [userSkillsDir] } : {}),
    workspace: [workspaceSkillsDir],
  };
  const skillAuditSources = (
    Object.keys(configuredSkillRoots) as Array<keyof typeof skillAuditNames>
  ).map((source) => {
    const roots = [
      ...(skillSourceRoots.get(source) ?? []),
      ...(configuredSkillRoots[source] ?? []),
    ].filter((root, index, all) => all.indexOf(root) === index);
    return {
      name: skillAuditNames[source],
      ...(roots.length === 1 ? { sourcePath: roots[0] } : {}),
      runtimePath:
        args.executionMode === 'container'
          ? '/workspace/effective-skills'
          : hostSkillsRuntime,
      count: effectiveSkills.selected.filter((skill) => skill.source === source)
        .length,
    };
  });

  const audit: ClaudeContextAudit = {
    executionMode: args.executionMode,
    projectRoot: args.projectRoot,
    skills: {
      totalSkills: effectiveSkills.candidates.length,
      includedSkills: effectiveSkills.selected.length,
      manifestHash: effectiveSkills.hash,
      selectedSkillIds: effectiveSkills.selected.map((skill) => skill.id),
      sources: skillAuditSources,
    },
    warnings: [],
  };

  return {
    executionMode: args.executionMode,
    userSkillsDir,
    effectiveSkills,
    audit,
  };
}

export function syncHostClaudeContext(
  plan: ClaudeContextPlan,
  groupSessionsDir: string,
  options: SyncHostClaudeContextOptions = {},
): HostClaudeContextSyncResult {
  const materializeLinks = options.materializeLinks !== false;
  const warnings = [...plan.audit.warnings];
  const skillSync = reconcileSessionSkills(
    groupSessionsDir,
    plan.effectiveSkills,
    { materializeLinks },
  );
  for (const name of plan.effectiveSkills.conflicts) {
    warnings.push(`skill name conflict: ${name}（后序来源覆盖前序）`);
  }
  if (skillSync.quarantined.length > 0) {
    warnings.push(
      `quarantined unmanaged session skills: ${skillSync.quarantined.join(', ')}`,
    );
  }

  return { warnings };
}
