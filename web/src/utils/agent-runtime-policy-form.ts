import type { ApiError } from '../api/client';
import type { AgentEffortLevel, AgentProfileRuntimePolicy } from '../types';

// AgentProfilesPage 的运行时策略纯函数与常量。

export const DEFAULT_RUNTIME_POLICY: AgentProfileRuntimePolicy = {
  reasoning: { effort: 'inherit' },
  context: {
    auto_compact_window: 0,
    auto_compact_percentage: 0,
  },
  skills: {
    mode: 'inherit',
    ids: [],
  },
  mcp: { mode: 'inherit', ids: [] },
};

export const AGENT_EFFORT_OPTIONS: Array<{
  value: AgentEffortLevel;
  label: string;
}> = [
  { value: 'inherit', label: '跟随模型配置' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
];

export const AGENT_EFFORT_VALUES = new Set<AgentEffortLevel>(
  AGENT_EFFORT_OPTIONS.map((option) => option.value),
);

export function normalizeRuntimePolicy(
  policy?: Partial<AgentProfileRuntimePolicy> | null,
): AgentProfileRuntimePolicy {
  return {
    reasoning: {
      effort: AGENT_EFFORT_VALUES.has(
        policy?.reasoning?.effort as AgentEffortLevel,
      )
        ? (policy?.reasoning?.effort as AgentEffortLevel)
        : 'inherit',
    },
    context: {
      auto_compact_window:
        typeof policy?.context?.auto_compact_window === 'number'
          ? policy.context.auto_compact_window
          : 0,
      auto_compact_percentage:
        typeof policy?.context?.auto_compact_percentage === 'number'
          ? policy.context.auto_compact_percentage
          : 0,
    },
    skills: {
      mode: policy?.skills?.mode ?? 'inherit',
      ids: policy?.skills?.ids ?? [],
    },
    mcp: {
      mode: policy?.mcp?.mode ?? 'inherit',
      ids: policy?.mcp?.ids ?? [],
    },
  };
}

export function sameRuntimePolicy(
  a?: Partial<AgentProfileRuntimePolicy> | null,
  b?: Partial<AgentProfileRuntimePolicy> | null,
): boolean {
  return (
    JSON.stringify(normalizeRuntimePolicy(a)) ===
    JSON.stringify(normalizeRuntimePolicy(b))
  );
}

export function asApiError(error: unknown): ApiError | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null;
  const candidate = error as Partial<ApiError>;
  return typeof candidate.status === 'number' &&
    typeof candidate.message === 'string'
    ? (candidate as ApiError)
    : null;
}
