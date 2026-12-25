export type RuntimePolicyMode = 'inherit' | 'custom' | 'disabled';

export interface SkillSourcePolicy {
  mode: RuntimePolicyMode;
  ids: string[];
}

export function skillSelectionError(
  label: string,
  policy: SkillSourcePolicy,
): string | null {
  if (policy.mode !== 'custom') return null;
  if (policy.ids.length === 0) return `请至少选择一个${label}。`;
  if (policy.ids.length > 100) return `${label}最多选择 100 个。`;
  return null;
}
