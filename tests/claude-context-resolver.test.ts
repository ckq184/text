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
  test('host sync links Skills only', () => {
    const dataDir = path.join(tmp, 'data');
    const projectRoot = path.join(tmp, 'project');
    const sessionDir = path.join(tmp, 'sessions', 'main', '.claude');

    makeSkill(path.join(dataDir, 'builtin-skills'), 'builtin-skill');
    makeSkill(path.join(projectRoot, 'container', 'skills'), 'project-skill');
    makeSkill(path.join(dataDir, 'skills'), 'user-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('main', 'admin', true) as any,
      projectRoot,
      dataDir,
      groupSessionsDir: sessionDir,
    });
    syncHostClaudeContext(plan, sessionDir);

    expect(plan.audit.skills.includedSkills).toBe(3);
    expect(plan.audit.skills.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'builtin', count: 1 }),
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

  test('host sync reports skill name conflict across sources', () => {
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

    // builtin 与 managed 都有同名 skill，合并时应记录冲突。
    makeSkill(path.join(dataDir, 'builtin-skills'), 'dup-skill');
    makeSkill(selectedUserSkills, 'dup-skill');

    const plan = buildClaudeContextPlan({
      executionMode: 'host',
      group: fakeGroup('main', 'admin', true) as any,
      projectRoot,
      dataDir,
      groupSessionsDir: sessionDir,
      userSkillsDirOverride: selectedUserSkills,
    });
    const sync = syncHostClaudeContext(plan, sessionDir);

    expect(
      sync.warnings.some((w) => w.includes('skill name conflict: dup-skill')),
    ).toBe(true);
    // The managed user Skill is linked later and therefore remains
    // authoritative for the Agent's selected add-ons.
    expect(fs.readlinkSync(path.join(sessionDir, 'skills', 'dup-skill'))).toBe(
      path.join(selectedUserSkills, 'dup-skill'),
    );
    expect(plan.audit.skills.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'builtin', count: 0 }),
        expect.objectContaining({ name: 'managed', count: 1 }),
      ]),
    );
  });
});
