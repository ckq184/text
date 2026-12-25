import { createHash } from 'node:crypto';

const MAX_SNAPSHOTS = 500;

/** 单个技能来源的审计快照。 */
interface ClaudeContextSkillsSourceAudit {
  /** 来源类别：builtin=内置，external=外部，project=项目，managed=托管，
   *  workspace=工作区，user=用户，unknown=未知。 */
  name:
    | 'builtin'
    | 'external'
    | 'project'
    | 'managed'
    | 'workspace'
    | 'user'
    | 'unknown';
  /** 源头路径（宿主/仓库侧）。 */
  sourcePath?: string;
  /** 运行时实际生效路径。 */
  runtimePath?: string;
  /** 该来源的技能数量。 */
  count?: number;
  /** 该来源的 token 占用估算。 */
  tokens?: number;
}

/** 技能装配的整体审计。 */
interface ClaudeContextSkillsAudit {
  /** 发现的技能总数。 */
  totalSkills?: number;
  /** 实际纳入上下文的技能数。 */
  includedSkills?: number;
  /** 技能占用的 token 估算。 */
  tokens?: number;
  /** 技能清单哈希。 */
  manifestHash?: string;
  /** 本轮实际选中的技能 ID。 */
  selectedSkillIds?: string[];
  /** 各来源明细。 */
  sources: ClaudeContextSkillsSourceAudit[];
}

/** 一次运行的 Claude 上下文装配总审计（宿主构造后经
 * `recordRunContextSnapshot` 直记快照，供预览接口读取）。 */
export interface ClaudeContextAudit {
  /** 执行环境：宿主或容器。 */
  executionMode: 'host' | 'container';
  /** 命中的智能体档案及其身份/运行时策略哈希。 */
  agentProfile?: {
    id: string;
    version: number;
    identityHash: string;
    runtimePolicyHash?: string;
  };
  /** 工作目录。 */
  cwd?: string;
  /** CKQClaw repository root used to distinguish platform memory from workspace memory. */
  projectRoot?: string;
  /** Claude 配置目录（CLAUDE_CONFIG_DIR）。 */
  claudeConfigDir?: string;
  /** 外部 Claude 数据目录。 */
  externalClaudeDir?: string;
  /** 技能装配审计。 */
  skills: ClaudeContextSkillsAudit;
  /** MCP 清单哈希与本轮启用的服务 ID。 */
  mcp?: { manifestHash: string; serverIds: string[] };
  /** 装配警告列表。 */
  warnings: string[];
}

export interface RunContextSnapshot {
  chatJid: string;
  agentId: string | null;
  turnId: string | null;
  sessionId: string | null;
  capturedAt: string;
  executionMode: ClaudeContextAudit['executionMode'];
  agentProfile: {
    id: string;
    version: number;
    identityHash: string;
    runtimePolicyHash: string | null;
  } | null;
  skills: {
    manifestHash: string | null;
    selectedSkillIds: string[];
    total: number | null;
    included: number | null;
    tokens: number | null;
    sources: Array<{
      name: string;
      count: number | null;
      tokens: number | null;
    }>;
  };
  mcp: { manifestHash: string | null; serverIds: string[] };
  warnings: string[];
}

export type RunContextStatus =
  | 'none'
  | 'current'
  | 'stale_profile'
  | 'stale_config';

const snapshots = new Map<string, RunContextSnapshot>();

function snapshotKey(chatJid: string, agentId?: string): string {
  return `${chatJid}\0${agentId ?? 'main'}`;
}

function nullableNumber(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function hashRuntimePolicy(policy: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(policy ?? null), 'utf8')
    .digest('hex');
}

/**
 * Retain the latest real run context without retaining prompt text,
 * MCP configuration, or filesystem paths. The sanitized shape is safe to use
 * in authenticated explainability APIs and remains useful after the stream has
 * completed.
 */
export function recordRunContextSnapshot(input: {
  chatJid: string;
  agentId?: string;
  turnId?: string;
  sessionId?: string;
  audit: ClaudeContextAudit;
  capturedAt?: Date;
}): RunContextSnapshot {
  const { audit } = input;
  const snapshot: RunContextSnapshot = {
    chatJid: input.chatJid,
    agentId: input.agentId ?? null,
    turnId: input.turnId ?? null,
    sessionId: input.sessionId ?? null,
    capturedAt: (input.capturedAt ?? new Date()).toISOString(),
    executionMode: audit.executionMode,
    agentProfile: audit.agentProfile
      ? {
          id: audit.agentProfile.id,
          version: audit.agentProfile.version,
          identityHash: audit.agentProfile.identityHash,
          runtimePolicyHash: audit.agentProfile.runtimePolicyHash ?? null,
        }
      : null,
    skills: {
      manifestHash: audit.skills.manifestHash ?? null,
      selectedSkillIds: [...(audit.skills.selectedSkillIds ?? [])],
      total: nullableNumber(audit.skills.totalSkills),
      included: nullableNumber(audit.skills.includedSkills),
      tokens: nullableNumber(audit.skills.tokens),
      sources: audit.skills.sources.map((source) => ({
        name: source.name,
        count: nullableNumber(source.count),
        tokens: nullableNumber(source.tokens),
      })),
    },
    mcp: {
      manifestHash: audit.mcp?.manifestHash ?? null,
      serverIds: [...(audit.mcp?.serverIds ?? [])],
    },
    warnings: [...audit.warnings],
  };

  const key = snapshotKey(input.chatJid, input.agentId);
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  while (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value as string | undefined;
    if (!oldest) break;
    snapshots.delete(oldest);
  }
  return snapshot;
}

export function getRunContextSnapshot(
  chatJid: string,
  agentId?: string,
): RunContextSnapshot | null {
  return snapshots.get(snapshotKey(chatJid, agentId)) ?? null;
}

/**
 * Attribute a real run only when both the persisted Agent identity and the
 * effective Skill manifest match the configuration currently being previewed.
 */
export function classifyRunContextSnapshot(
  snapshot: RunContextSnapshot | null,
  expected: {
    agentProfile: {
      id: string;
      version: number;
      identityHash: string;
      runtimePolicyHash: string;
    };
    skillManifestHash: string;
    mcpManifestHash: string;
  },
): RunContextStatus {
  if (!snapshot) return 'none';
  const actualProfile = snapshot.agentProfile;
  if (
    !actualProfile ||
    actualProfile.id !== expected.agentProfile.id ||
    actualProfile.version !== expected.agentProfile.version ||
    actualProfile.identityHash !== expected.agentProfile.identityHash
  ) {
    return 'stale_profile';
  }
  if (snapshot.skills.manifestHash !== expected.skillManifestHash) {
    return 'stale_config';
  }
  if (
    actualProfile.runtimePolicyHash !== expected.agentProfile.runtimePolicyHash
  ) {
    return 'stale_config';
  }
  if (snapshot.mcp.manifestHash !== expected.mcpManifestHash) {
    return 'stale_config';
  }
  return 'current';
}

export function clearRunContextSnapshots(): void {
  snapshots.clear();
}
