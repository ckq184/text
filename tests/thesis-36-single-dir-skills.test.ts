import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thesis-36-single-dir-'));
const dataDir = path.join(root, 'data');
const groupsDir = path.join(dataDir, 'groups');
const storeDir = path.join(dataDir, 'db');
const projectRoot = path.join(root, 'project');
const externalClaudeDir = path.join(root, 'external-claude');
const userId = 'single-dir-user';

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: dataDir,
    GROUPS_DIR: groupsDir,
    STORE_DIR: storeDir,
    MOUNT_ALLOWLIST_PATH: path.join(root, 'mount-allowlist.json'),
    CONTAINER_IMAGE: 'ckqclaw-agent:test',
    TIMEZONE: 'UTC',
    MAIN_GROUP_FOLDER: 'main',
  };
});

vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: () => Promise<void>) => {
    c.set('user', { id: userId, role: 'admin' });
    return next();
  },
}));

const db = await import('../src/db.js');
const routes = (await import('../src/routes/skills.js')).default;
const { processIpcUninstallSkill } =
  await import('../src/ipc/skill-registry-ops.js');
const { buildClaudeContextPlan } =
  await import('../src/claude-context-resolver.js');
const { buildVolumeMounts } = await import('../src/container-runner.js');

function writeSkill(id: string, body = '---\nname: Review\n---\n'): void {
  const dir = path.join(dataDir, 'skills', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body);
}

function skillArchive(): File {
  const zip = new AdmZip();
  zip.addFile(
    'review/SKILL.md',
    Buffer.from('---\nname: Review\ndescription: Review code\n---\n'),
  );
  return new File([zip.toBuffer()], 'review.zip', { type: 'application/zip' });
}

beforeAll(() => {
  fs.mkdirSync(storeDir, { recursive: true });
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: userId,
    username: userId,
    password_hash: 'not-used',
    display_name: 'Single Dir',
    role: 'admin',
    status: 'active',
    must_change_password: false,
    created_at: now,
    updated_at: now,
  });
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('THESIS-36 managed Skills single directory', () => {
  test('ZIP import, list, toggle and delete all use data/skills without a user segment', async () => {
    const form = new FormData();
    form.append('archive', skillArchive());
    const imported = await routes.request('/import/archive', {
      method: 'POST',
      body: form,
    });
    expect(imported.status).toBe(200);
    expect(await imported.json()).toMatchObject({
      success: true,
      installed: ['review'],
    });

    expect(
      fs.existsSync(path.join(dataDir, 'skills', 'review', 'SKILL.md')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(dataDir, 'skills', '.skills-manifest.json')),
    ).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'skills', userId))).toBe(false);

    const list = await routes.request('/', { method: 'GET' });
    expect(list.status).toBe(200);
    expect((await list.json()).skills).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'review', source: 'user' }),
      ]),
    );

    const disabled = await routes.request('/review', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disabled.status).toBe(200);
    expect(
      fs.existsSync(
        path.join(dataDir, 'skills', 'review', 'SKILL.md.disabled'),
      ),
    ).toBe(true);

    const removed = await routes.request('/review', { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'skills', 'review'))).toBe(false);
  });

  test('plan mounts managed Skills from data/skills even without a workspace owner', () => {
    const plan = buildClaudeContextPlan({
      executionMode: 'container',
      group: {
        name: 'workspace',
        folder: 'workspace',
        added_at: '2026-11-27T00:00:00.000Z',
      } as any,
      externalClaudeDir,
      projectRoot,
      dataDir,
      groupSessionsDir: path.join(root, 'sessions', '.claude'),
    });

    expect(plan.userSkillsDir).toBe(path.join(dataDir, 'skills'));
  });

  test('Agent custom policy mounts selected Skills from the fixed dir and per-profile cache', () => {
    writeSkill('selected');
    const group = {
      name: 'workspace',
      folder: 'workspace',
      added_at: '2026-11-27T00:00:00.000Z',
      created_by: userId,
    };
    const profile = {
      id: 'profile-single-dir',
      version: 3,
      runtimePolicy: {
        context: { source: 'managed' },
        skills: { mode: 'custom', ids: ['selected'] },
        mcp: { mode: 'disabled', ids: [] },
      },
    };

    const mounts = buildVolumeMounts(
      group as any,
      false,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      profile as any,
    );

    expect(
      mounts.find(
        (mount) =>
          mount.containerPath === '/workspace/effective-skills/selected',
      )?.hostPath,
    ).toBe(fs.realpathSync(path.join(dataDir, 'skills', 'selected')));
    expect(
      mounts.find((mount) => mount.containerPath === '/home/node/.feishu-cli')
        ?.hostPath,
    ).toBe(path.join(dataDir, 'config', 'user-cli', 'feishu-cli'));

    const runtimeRoot = path.join(
      dataDir,
      'agent-profile-runtime',
      'profile-single-dir',
      'v3',
      'skills',
    );
    expect(fs.readlinkSync(path.join(runtimeRoot, 'selected'))).toBe(
      path.join(dataDir, 'skills', 'selected'),
    );
    expect(
      fs.existsSync(path.join(dataDir, 'agent-profile-runtime', userId)),
    ).toBe(false);
  });

  test('bulk delete removes managed Skills but leaves legacy account dirs', async () => {
    writeSkill('sweep-me');
    const legacySkill = path.join(
      dataDir,
      'skills',
      'legacy-account',
      'nested',
      'SKILL.md',
    );
    fs.mkdirSync(path.dirname(legacySkill), { recursive: true });
    fs.writeFileSync(legacySkill, '---\nname: Nested\n---\n');

    const response = await routes.request('/user-all', { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(fs.existsSync(path.join(dataDir, 'skills', 'sweep-me'))).toBe(false);
    expect(fs.existsSync(legacySkill)).toBe(true);
  });

  test('IPC uninstall no longer requires a group owner', async () => {
    writeSkill('ipc-skill');
    const resultFile = path.join(
      dataDir,
      'ipc',
      'ipc-group',
      'tasks',
      'uninstall_skill_result_req1.json',
    );

    await processIpcUninstallSkill({
      data: { skillId: 'ipc-skill', requestId: 'req1' },
      sourceGroup: 'ipc-group',
      isHome: false,
      getRegisteredGroups: () => ({
        'web:ipc': {
          name: 'ipc',
          folder: 'ipc-group',
          added_at: '2026-11-27T00:00:00.000Z',
        } as any,
      }),
      isAdminHostOnlyPolicyActive: () => false,
      registerGroup: () => undefined,
      SAFE_REQUEST_ID_RE: /^[A-Za-z0-9_-]+$/,
    });

    expect(fs.existsSync(path.join(dataDir, 'skills', 'ipc-skill'))).toBe(
      false,
    );
    expect(JSON.parse(fs.readFileSync(resultFile, 'utf8'))).toMatchObject({
      success: true,
    });
  });
});
