import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-preview-'));
const dataDir = path.join(root, 'data');
const groupsDir = path.join(dataDir, 'groups');

vi.mock('../src/config.js', () => ({
  DATA_DIR: dataDir,
  GROUPS_DIR: groupsDir,
}));

const { buildAgentCapabilityPreview } =
  await import('../src/agent-capability-preview.js');

function writeSkill(dir: string, id: string): void {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'SKILL.md'), `---\nname: ${id}\n---\n`);
}

function writeDisabledSkill(dir: string, id: string): void {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(
    path.join(dir, id, 'SKILL.md.disabled'),
    `---\nname: ${id}\n---\n`,
  );
}

beforeAll(() => {
  writeSkill(path.join(dataDir, 'skills'), 'shared');
  writeSkill(path.join(dataDir, 'skills'), 'managed-only');
  writeDisabledSkill(path.join(dataDir, 'skills'), 'disabled-collision');
  writeSkill(path.join(groupsDir, 'workspace', '.claude', 'skills'), 'shared');
  fs.mkdirSync(path.join(groupsDir, 'workspace', '.claude'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(groupsDir, 'workspace', '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        shared: { command: 'project' },
        project: { command: 'project' },
      },
    }),
  );
  fs.mkdirSync(path.join(dataDir, 'mcp-servers'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'mcp-servers', 'servers.json'),
    JSON.stringify({
      servers: {
        shared: { enabled: true, command: 'managed' },
        managed: { enabled: true, command: 'managed' },
      },
    }),
  );
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('buildAgentCapabilityPreview', () => {
  test('shows additive layers and overrides', () => {
    const preview = buildAgentCapabilityPreview({
      profile: {
        id: 'profile',
        owner_user_id: 'owner',
        name: 'Agent',
        identity_prompt: '',
        include_claude_preset: true,
        avatar_emoji: null,
        avatar_color: null,
        avatar_url: null,
        identity_hash: 'hash',
        version: 1,
        is_default: false,
        status: 'active',
        created_at: '',
        updated_at: '',
        runtime_policy: {
          context: {
            auto_compact_window: 0,
            auto_compact_percentage: 0,
          },
          skills: { mode: 'inherit', ids: [] },
          mcp: { mode: 'inherit', ids: [] },
        },
      },
      workspace: {
        jid: 'web:workspace',
        group: {
          name: 'Workspace',
          folder: 'workspace',
          added_at: '',
          created_by: 'owner',
        },
      },
    });

    expect(preview.skills.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'managed-only', source: 'managed' }),
        expect.objectContaining({
          id: 'shared',
          source: 'workspace',
          overrides: ['managed'],
        }),
      ]),
    );
    expect(
      preview.skills.entries.some((entry) => entry.id === 'disabled-collision'),
    ).toBe(false);
    expect(preview.skills.conflicts).toContain('shared');
    expect(preview.mcp.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'shared',
          source: 'managed',
          overrides: ['workspace'],
          available: true,
        }),
        expect.objectContaining({
          id: 'project',
          source: 'workspace',
          available: true,
        }),
      ]),
    );
    for (const entry of preview.mcp.entries) {
      expect(['workspace', 'managed']).toContain(entry.source);
    }
  });

  test('marks managed MCP available without an owner role', () => {
    const preview = buildAgentCapabilityPreview({
      profile: {
        id: 'managed-mcp-profile',
        owner_user_id: 'owner',
        name: 'Managed MCP Agent',
        identity_prompt: '',
        include_claude_preset: true,
        avatar_emoji: null,
        avatar_color: null,
        avatar_url: null,
        identity_hash: 'hash',
        version: 1,
        is_default: false,
        status: 'active' as const,
        created_at: '',
        updated_at: '',
        runtime_policy: {
          context: {
            auto_compact_window: 0,
            auto_compact_percentage: 0,
          },
          skills: { mode: 'inherit' as const, ids: [] },
          mcp: { mode: 'inherit' as const, ids: [] },
        },
      },
    });
    expect(preview.mcp.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'managed',
          source: 'managed',
          available: true,
        }),
      ]),
    );
  });
});
