import { useMemo, useRef, useState } from 'react';
import { buildMcpPolicyOptions } from '../utils/mcp-servers';
import type { AgentEffortLevel, AgentProfileRuntimePolicy } from '../types';
import {
  skillSelectionError,
  type RuntimePolicyMode,
} from '../utils/agent-runtime-policy';
import { normalizeRuntimePolicy } from '../utils/agent-runtime-policy-form';
import { useSkillsStore } from '../stores/skills';
import { useMcpServersStore } from '../stores/mcp-servers';

// AgentProfilesPage 的运行时策略状态、选项与错误。ISSUE-04 的存量透传 state
// 刻意保留，不得当死代码清理。

/** 可选的用户 Skill / MCP；已选但不可用的 id 保留并标记。 */
export function useCapabilityOptions(skillIds: string[], mcpIds: string[]) {
  const skills = useSkillsStore((state) => state.skills);
  const mcpServers = useMcpServersStore((state) => state.servers);

  const skillOptions = useMemo(() => {
    const available = skills
      .filter((skill) => skill.source === 'user' && skill.enabled)
      .map((skill) => ({
        id: skill.id,
        name: skill.name || skill.id,
        description: skill.description,
      }));
    const known = new Set(available.map((option) => option.id));
    return [
      ...available,
      ...skillIds
        .filter((id) => !known.has(id))
        .map((id) => ({ id, name: id, unavailable: true })),
    ];
  }, [skillIds, skills]);

  const mcpOptions = useMemo(() => {
    const available = buildMcpPolicyOptions(mcpServers);
    const known = new Set(available.map((option) => option.id));
    return [
      ...available,
      ...mcpIds
        .filter((id) => !known.has(id))
        .map((id) => ({ id, name: id, unavailable: true })),
    ];
  }, [mcpIds, mcpServers]);

  return { skillOptions, mcpOptions };
}

export function useAgentRuntimePolicy() {
  const [effort, setEffort] = useState<AgentEffortLevel>('inherit');
  // ISSUE-04 ⑤：自动压缩百分比/固定阈值旋钮已下线（Pi 运行时自主决定压缩
  // 时机）。存量策略值仅透传保存，不再提供编辑控件。
  const [storedAutoCompactWindow, setStoredAutoCompactWindow] = useState(0);
  const [storedAutoCompactPercentage, setStoredAutoCompactPercentage] =
    useState(0);
  const [skillsMode, setSkillsMode] = useState<RuntimePolicyMode>('inherit');
  const [skillIds, setSkillIds] = useState<string[]>([]);
  const [runtimeCleanupRepairing, setRuntimeCleanupRepairing] = useState(false);
  const selectedIdRef = useRef<string | null>(null);
  const [mcpMode, setMcpMode] = useState<RuntimePolicyMode>('inherit');
  const [mcpIds, setMcpIds] = useState<string[]>([]);

  const applyRuntimePolicyToForm = (
    policy?: AgentProfileRuntimePolicy | null,
  ) => {
    const normalized = normalizeRuntimePolicy(policy);
    setEffort(normalized.reasoning.effort);
    setSkillsMode(normalized.skills.mode);
    setSkillIds(normalized.skills.ids);
    setMcpMode(normalized.mcp.mode);
    setMcpIds(normalized.mcp.ids);
    setStoredAutoCompactWindow(normalized.context?.auto_compact_window ?? 0);
    setStoredAutoCompactPercentage(
      normalized.context?.auto_compact_percentage ?? 0,
    );
  };

  const capabilityError = useMemo(
    () =>
      skillSelectionError(' CKQClaw Skill', {
        mode: skillsMode,
        ids: skillIds,
      }),
    [skillIds, skillsMode],
  );

  const currentRuntimePolicy = useMemo(
    () =>
      normalizeRuntimePolicy({
        reasoning: { effort },
        context: {
          auto_compact_window: storedAutoCompactWindow,
          auto_compact_percentage: storedAutoCompactPercentage,
        },
        skills: { mode: skillsMode, ids: skillIds },
        mcp: { mode: mcpMode, ids: mcpIds },
      }),
    [
      effort,
      mcpIds,
      mcpMode,
      skillIds,
      skillsMode,
      storedAutoCompactPercentage,
      storedAutoCompactWindow,
    ],
  );

  const { skillOptions, mcpOptions } = useCapabilityOptions(skillIds, mcpIds);

  return {
    effort,
    setEffort,
    storedAutoCompactWindow,
    setStoredAutoCompactWindow,
    storedAutoCompactPercentage,
    setStoredAutoCompactPercentage,
    skillsMode,
    setSkillsMode,
    skillIds,
    setSkillIds,
    runtimeCleanupRepairing,
    setRuntimeCleanupRepairing,
    selectedIdRef,
    mcpMode,
    setMcpMode,
    mcpIds,
    setMcpIds,
    applyRuntimePolicyToForm,
    capabilityError,
    currentRuntimePolicy,
    skillOptions,
    mcpOptions,
  };
}
