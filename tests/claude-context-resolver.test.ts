import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  buildClaudeContextPlan,
  syncHostClaudeContext,
} from '../src/claude-context-resolver.js';

function writeFile(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeSkill(root: string, name: string): void {
  writeFile(path.join(root, name, 'SKILL.md'), `# ${name}`);
}

function fakeGroup(folder: string, ownerId: string, isHome = false) {
  return {
    name: folder,
    folder,
    added_at: '2026-05-18T00:00:00.000Z',
    created_by: ownerId,
    is_home: isHome,
  };
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-context-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ClaudeContextResolver', () => {
  test('host sync links Skills only, from the effective external dir', () => {
    const external = path.join(tmp, 'external-claude');
    const dataDir = path.join(tmp, 'data');
    const projectRoot = path.join(tmp, 'project');
    const sessionDir = path.join(tmp, 'sessions', 'main', '.claude');

    writeFile(path.join(external, 'CLAUDE.md'), '# admin playbook');
    makeSkill(path.join(external, 'skills'), 'external-skill');
    makeSkill(path.join(dataDir, 'builtin-skills'), 'builtin-skill');
    makeSkill(path.join(projectRoot, 'container', 'skills'), 'project-skill');
    makeSkill(path.join(dataDir, 'skills'), 'user-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('main', 'admin', true) as any,
      externalClaudeDir: external,
      projectRoot,
      dataDir,
      groupSessionsDir: sessionDir,
      includeHostClaudeContext: true,
    });
    syncHostClaudeContext(plan, sessionDir);

    expect(plan.audit.skills.includedSkills).toBe(4);
    expect(plan.audit.skills.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'builtin', count: 1 }),
        expect.objectContaining({ name: 'external', count: 1 }),
        expect.objectContaining({ name: 'project', count: 1 }),
        expect.objectContaining({ name: 'managed', count: 1 }),
        expect.objectContaining({ name: 'workspace', count: 0 }),
      ]),
    );

    // ~/.claude 里的其他文件 Pi 读不到，不再投进会话目录。
    expect(fs.readdirSync(sessionDir)).toEqual(['skills']);
    expect(
      fs.readlinkSync(path.join(sessionDir, 'skills', 'builtin-skill')),
    ).toBe(path.join(dataDir, 'builtin-skills', 'builtin-skill'));
    expect(
      fs.readlinkSync(path.join(sessionDir, 'skills', 'external-skill')),
    ).toBe(path.join(external, 'skills', 'external-skill'));
    expect(
      fs.readlinkSync(path.join(sessionDir, 'skills', 'project-skill')),
    ).toBe(path.join(projectRoot, 'container', 'skills', 'project-skill'));
    expect(fs.readlinkSync(path.join(sessionDir, 'skills', 'user-skill'))).toBe(
      path.join(dataDir, 'skills', 'user-skill'),
    );
  });

  test('leftover links from older versions never reach the host files', () => {
    const external = path.join(tmp, 'external-claude');
    const sessionDir = path.join(tmp, 'sessions', 'main', '.claude');
    writeFile(path.join(external, 'CLAUDE.md'), '# external');
    writeFile(path.join(external, 'commands', 'private.md'), '# private');
    fs.mkdirSync(sessionDir, { recursive: true });
    for (const name of ['CLAUDE.md', 'commands']) {
      fs.symlinkSync(path.join(external, name), path.join(sessionDir, name));
    }

    syncHostClaudeContext(
      buildClaudeContextPlan({
        executionMode: 'host',
        group: fakeGroup('main', 'admin', true) as any,
        externalClaudeDir: external,
        projectRoot: path.join(tmp, 'project'),
        dataDir: path.join(tmp, 'data'),
        groupSessionsDir: sessionDir,
      }),
      sessionDir,
    );

    expect(fs.readFileSync(path.join(external, 'CLAUDE.md'), 'utf8')).toBe(
      '# external',
    );
    expect(fs.readdirSync(path.join(external, 'commands'))).toEqual([
      'private.md',
    ]);
  });

  test('container plan exposes host Skills only with the opt-in', () => {
    const external = path.join(tmp, 'external-claude');
    writeFile(path.join(external, 'CLAUDE.md'), '# admin');
    writeFile(path.join(external, 'rules', 'r.md'), '# rule');
    makeSkill(path.join(external, 'skills'), 'external-skill');

    const adminPlan = buildClaudeContextPlan({
      executionMode: 'container',
      group: fakeGroup('main', 'admin', true) as any,
      externalClaudeDir: external,
      projectRoot: path.join(tmp, 'project'),
      dataDir: path.join(tmp, 'data'),
      groupSessionsDir: path.join(tmp, 'sessions', 'main', '.claude'),
      includeHostClaudeContext: true,
    });
    expect(
      adminPlan.audit.skills.sources.some(
        (source) => source.name === 'external',
      ),
    ).toBe(true);

    const userPlan = buildClaudeContextPlan({
      executionMode: 'container',
      group: fakeGroup('alice-home', 'alice', true) as any,
      externalClaudeDir: external,
      projectRoot: path.join(tmp, 'project'),
      dataDir: path.join(tmp, 'data'),
      groupSessionsDir: path.join(tmp, 'sessions', 'alice-home', '.claude'),
    });
    expect(userPlan.audit.externalClaudeDir).toBeUndefined();
    expect(
      userPlan.audit.skills.sources.some(
        (source) => source.name === 'external',
      ),
    ).toBe(false);
  });

  test('host sync reports skill name conflict across sources', () => {
    const external = path.join(tmp, 'external-claude');
    const dataDir = path.join(tmp, 'data');
    const projectRoot = path.join(tmp, 'project');
    const sessionDir = path.join(tmp, 'sessions', 'main', '.claude');
    const selectedUserSkills = path.join(
      dataDir,
      'agent-profile-runtime',
      'custom-agent',
      'v2',
      'skills',
    );

    writeFile(path.join(external, 'CLAUDE.md'), '# admin');
    // builtin 与 external 都有同名 skill，合并时应记录冲突。
    makeSkill(path.join(dataDir, 'builtin-skills'), 'dup-skill');
    makeSkill(path.join(external, 'skills'), 'dup-skill');
    makeSkill(selectedUserSkills, 'dup-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('main', 'admin', true) as any,
      externalClaudeDir: external,
      projectRoot,
      dataDir,
      groupSessionsDir: sessionDir,
      includeHostClaudeContext: true,
      userSkillsDirOverride: selectedUserSkills,
    });
    const sync = syncHostClaudeContext(plan, sessionDir);

    expect(
      sync.warnings.some((w) => w.includes('skill name conflict: dup-skill')),
    ).toBe(true);
    // Host context is a base layer. The managed user Skill is linked later
    // and therefore remains authoritative for the Agent's selected add-ons.
    expect(fs.readlinkSync(path.join(sessionDir, 'skills', 'dup-skill'))).toBe(
      path.join(selectedUserSkills, 'dup-skill'),
    );
    expect(plan.audit.skills.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'builtin', count: 0 }),
        expect.objectContaining({ name: 'external', count: 0 }),
        expect.objectContaining({ name: 'managed', count: 1 }),
      ]),
    );
  });

  test('managed admin Agent does not inherit host context without explicit opt-in', () => {
    const external = path.join(tmp, 'external-claude');
    const dataDir = path.join(tmp, 'data');
    const projectRoot = path.join(tmp, 'project');
    writeFile(path.join(external, 'CLAUDE.md'), '# private admin context');
    writeFile(path.join(external, 'commands', 'private.md'), '# private');
    makeSkill(path.join(external, 'skills'), 'private-host-skill');
    makeSkill(path.join(dataDir, 'builtin-skills'), 'builtin-skill');
    makeSkill(path.join(projectRoot, 'container', 'skills'), 'project-skill');
    makeSkill(path.join(dataDir, 'skills'), 'user-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('main', 'admin', true) as any,
      externalClaudeDir: external,
      projectRoot,
      dataDir,
      groupSessionsDir: path.join(tmp, 'sessions', 'main', '.claude'),
    });

    expect(plan.externalSkillsDir).toBeUndefined();
    expect(plan.audit.skills.sources.map((source) => source.name)).toEqual([
      'builtin',
      'project',
      'managed',
      'workspace',
    ]);
  });

  test('managed context can select host Skills without linking host prompts or rules', () => {
    const external = path.join(tmp, 'external-claude');
    const sessionDir = path.join(tmp, 'sessions', 'selected-host', '.claude');
    writeFile(path.join(external, 'CLAUDE.md'), '# must stay isolated');
    writeFile(
      path.join(external, 'rules', 'global.md'),
      '# must stay isolated',
    );
    makeSkill(path.join(external, 'skills'), 'selected-host-skill');
    makeSkill(path.join(external, 'skills'), 'unselected-host-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('selected-host', 'admin') as any,
      externalClaudeDir: external,
      projectRoot: path.join(tmp, 'project'),
      dataDir: path.join(tmp, 'data'),
      groupSessionsDir: sessionDir,
      includeHostClaudeContext: false,
      hostSkillPolicy: {
        mode: 'custom',
        ids: ['selected-host-skill'],
      },
    });
    syncHostClaudeContext(plan, sessionDir);

    expect(plan.effectiveSkills.selected.map((skill) => skill.id)).toContain(
      'selected-host-skill',
    );
    expect(
      plan.effectiveSkills.selected.map((skill) => skill.id),
    ).not.toContain('unselected-host-skill');
    expect(fs.readdirSync(sessionDir)).toEqual(['skills']);
    expect(
      fs.readlinkSync(path.join(sessionDir, 'skills', 'selected-host-skill')),
    ).toBe(path.join(external, 'skills', 'selected-host-skill'));
  });

  test('host context opt-in works for an admin whose home folder is not main', () => {
    const external = path.join(tmp, 'external-claude');
    writeFile(path.join(external, 'CLAUDE.md'), '# second admin');
    makeSkill(path.join(external, 'skills'), 'second-admin-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'container',
      group: fakeGroup('home-admin-2', 'admin-2', true) as any,
      externalClaudeDir: external,
      projectRoot: path.join(tmp, 'project'),
      dataDir: path.join(tmp, 'data'),
      groupSessionsDir: path.join(tmp, 'sessions', 'home-admin-2', '.claude'),
      includeHostClaudeContext: true,
    });

    expect(plan.audit.externalClaudeDir).toBe(external);
    expect(
      plan.audit.skills.sources.some((source) => source.name === 'external'),
    ).toBe(true);
  });
});
