import fs from 'fs';
import path from 'path';

import type { ClaudeContextAudit } from './stream-event.types.js';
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
  externalClaudeDir: string;
  projectRoot: string;
  dataDir: string;
  groupSessionsDir?: string;
  /**
   * Explicit Agent policy opt-in for the administrator's ~/.claude. Here it
   * only sets the default host Skill policy; host MCP is resolved elsewhere.
   */
  includeHostClaudeContext?: boolean;
  /** Host ~/.claude/skills policy. */
  hostSkillPolicy?: ManagedSkillPolicy;
  mountUserSkills?: boolean;
  userSkillsDirOverride?: string;
  managedSkillPolicy?: ManagedSkillPolicy;
  workspaceSkillsDirOverride?: string;
}

interface ClaudeContextPlan {
  executionMode: 'host' | 'container';
  externalClaudeDir: string;
  externalSkillsDir?: string;
  builtinSkillsDir: string;
  projectSkillsDir: string;
  userSkillsDir?: string;
  workspaceSkillsDir: string;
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

function exists(p: string | undefined): p is string {
  return !!p && fs.existsSync(p);
}

export function buildClaudeContextPlan(
  args: ClaudeContextPlanArgs,
): ClaudeContextPlan {
  // `host_claude` is authorized when the Agent policy is written: only an
  // admin can persist it, and workspaces can only bind an Agent owned by the
  // same user. Do not infer the role from folder === "main" here: additional
  // admins have owner-specific home folders and must receive the same policy.
  const includeHostClaudeContext = args.includeHostClaudeContext === true;
  const hostSkillPolicy =
    args.hostSkillPolicy ??
    (includeHostClaudeContext
      ? { mode: 'inherit' as const, ids: [] }
      : { mode: 'disabled' as const, ids: [] });
  const includeHostSkills = hostSkillPolicy.mode !== 'disabled';
  const externalSkillsDir = includeHostSkills
    ? path.join(args.externalClaudeDir, 'skills')
    : undefined;
  const builtinSkillsDir = path.join(args.dataDir, 'builtin-skills');
  const projectSkillsDir = path.join(args.projectRoot, 'container', 'skills');
  const userSkillsDir =
    args.mountUserSkills !== false
      ? (args.userSkillsDirOverride ?? path.join(args.dataDir, 'skills'))
      : undefined;
  const workspaceSkillsDir =
    args.workspaceSkillsDirOverride ??
    path.join(args.dataDir, 'groups', args.group.folder, '.claude', 'skills');
  const hostSkillsRuntime = args.groupSessionsDir
    ? path.join(args.groupSessionsDir, 'skills')
    : undefined;
  const effectiveSkills = resolveEffectiveSkills({
    layers: [
      { source: 'builtin', root: builtinSkillsDir },
      ...(externalSkillsDir
        ? [{ source: 'host' as const, root: externalSkillsDir }]
        : []),
      { source: 'project', root: projectSkillsDir },
      ...(userSkillsDir
        ? [{ source: 'managed' as const, root: userSkillsDir }]
        : []),
      { source: 'workspace', root: workspaceSkillsDir },
    ],
    managedPolicy: args.managedSkillPolicy,
    hostPolicy: hostSkillPolicy,
  });
  const skillAuditNames = {
    builtin: 'builtin',
    host: 'external',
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
    ...(externalSkillsDir ? { host: [externalSkillsDir] } : {}),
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

  const warnings: string[] = [];
  if (includeHostSkills && !exists(externalSkillsDir))
    warnings.push('external skills missing');

  const audit: ClaudeContextAudit = {
    executionMode: args.executionMode,
    projectRoot: args.projectRoot,
    externalClaudeDir:
      includeHostClaudeContext || includeHostSkills
        ? args.externalClaudeDir
        : undefined,
    skills: {
      totalSkills: effectiveSkills.candidates.length,
      includedSkills: effectiveSkills.selected.length,
      manifestHash: effectiveSkills.hash,
      selectedSkillIds: effectiveSkills.selected.map((skill) => skill.id),
      sources: skillAuditSources,
    },
    ckqclawPrompt: { totalBytes: 0, files: [] },
    warnings,
  };

  return {
    executionMode: args.executionMode,
    externalClaudeDir: args.externalClaudeDir,
    externalSkillsDir,
    builtinSkillsDir,
    projectSkillsDir,
    userSkillsDir,
    workspaceSkillsDir,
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
