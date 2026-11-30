import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, test } from 'vitest';

// THESIS-38：personal-slim 收尾。THESIS-19 至 37 交付后剩下的归属判断、
// 角色死分支、零引用导出与文档漂移不得回流。

const root = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

describe('no ownership checks remain in runtime resolution', () => {
  test('resolveEffectiveAgentProfile gates host resources on the active account', () => {
    const source = read('src/agent-profile-runtime.ts');
    expect(source).not.toMatch(/getUserById\s*\(\s*profile\.owner_user_id/);
    expect(source).toContain('canExecuteOnHost(getActiveAccount())');
  });

  test('feishu-cli binding no longer compares channel account owners', () => {
    expect(read('src/feishu-cli-runtime.ts')).not.toContain('ownerUserId');
    expect(read('src/feishu-cli-runtime.ts')).not.toContain(
      'does not belong to the workspace owner',
    );
    expect(read('src/container-runner.ts')).not.toMatch(/group\.created_by\b/);
    expect(read('src/routes/agent-profiles.ts')).not.toContain(
      'current owner status',
    );
  });
});

describe('role-era dead branches are gone from the web client', () => {
  test('host Skills editor has no hostAvailable switch', () => {
    for (const file of [
      'web/src/components/agents/AgentSkillsPolicyEditor.tsx',
      'web/src/components/agents/AgentCapabilitiesSection.tsx',
      'web/src/components/settings/MainAgentCapabilitiesSection.tsx',
    ]) {
      expect(read(file), file).not.toContain('hostAvailable');
    }
    expect(
      read('web/src/components/agents/AgentSkillsPolicyEditor.tsx'),
    ).not.toContain('当前无法查看和授权宿主机 Skills');
  });

  test('monitor page no longer mentions a role guard', () => {
    expect(read('web/src/pages/MonitorPage.tsx')).not.toMatch(/角色守卫/);
  });

  test('e2e fixtures use the single admin account and current UserPublic fields', () => {
    for (const file of [
      'web/tests/e2e/mobile-chat-harness.tsx',
      'web/tests/e2e/mobile-chat.spec.ts',
    ]) {
      const source = read(file);
      expect(source, file).not.toMatch(/['"]member['"]/);
      expect(source, file).not.toMatch(
        /\b(disable_reason|deleted_at|notes|ai_name|ai_avatar_\w+):/,
      );
    }
  });
});

describe('zero-reference prompt exports', () => {
  test('legacy prompt mapper is removed', () => {
    expect(read('src/agent-profile-prompts.ts')).not.toContain(
      'agentProfilePromptsFromLegacy',
    );
  });

  test('prompt schema uses the shared section length constant', () => {
    const schemas = read('src/schemas.ts');
    expect(schemas).toContain('AGENT_PROMPT_SECTION_MAX_LENGTH');
    expect(schemas).not.toMatch(
      /AgentPromptTextSchema\s*=\s*z\.string\(\)\.max\(20_?000\)/,
    );
  });
});

describe('docs describe the delivered single-account storage', () => {
  test('CLAUDE.md and ACL-MATRIX no longer defer per-user storage to a later package', () => {
    for (const file of ['CLAUDE.md', 'docs/ACL-MATRIX.md']) {
      const source = read(file);
      expect(source, file).not.toMatch(/后续(的)?存储(收口)?包/);
      expect(source, file).not.toMatch(/按用户存储（Skills/);
      expect(source, file).not.toContain('对应账号的状态');
    }
  });

  test('personal-slim plan header no longer says the packages are not started', () => {
    const plan = read('docs/issues4/task-personal-slim-plan.md');
    const headerEnd = plan.indexOf('## 1.');
    expect(headerEnd).toBeGreaterThan(0);
    const header = plan.slice(0, headerEnd);
    expect(header).not.toContain('尚未立项');
  });

  test('THESIS-23 decision cell is marked as decided', () => {
    const issue = read('docs/issues4/THESIS-23-compat-leftovers.md');
    const row = issue
      .split('\n')
      .find((line) => line.startsWith('| 需用户决策'));
    expect(row).toBeDefined();
    expect(row).not.toContain('**是**');
  });
});
