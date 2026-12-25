import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from './config.js';
import { loadMcpServers, resolveMcpPolicy } from './mcp-utils.js';
import { validateSkillId } from './skill-utils.js';
import type { AgentProfileRuntimePolicy } from './types.js';

export function validateRuntimePolicyReferences(
  policy: AgentProfileRuntimePolicy,
): {
  skills: string[];
  mcp: string[];
} {
  const invalid = {
    skills: [] as string[],
    mcp: [] as string[],
  };

  if (policy.skills.mode === 'custom') {
    const root = path.join(DATA_DIR, 'skills');
    for (const id of policy.skills.ids) {
      if (
        !validateSkillId(id) ||
        !fs.existsSync(path.join(root, id, 'SKILL.md'))
      ) {
        invalid.skills.push(id);
      }
    }
  }

  if (policy.mcp.mode === 'custom') {
    invalid.mcp.push(...resolveMcpPolicy(loadMcpServers(), policy.mcp).missing);
  }
  return invalid;
}

export function hasInvalidRuntimePolicyReferences(
  invalid: ReturnType<typeof validateRuntimePolicyReferences>,
): boolean {
  return invalid.skills.length + invalid.mcp.length > 0;
}
