import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-single-scope-'));
const externalDir = path.join(root, 'configured-claude');
const customProfiles = vi.hoisted(() => [] as any[]);

vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  return { ...real, DATA_DIR: root };
});
vi.mock('../src/runtime-config.js', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../src/runtime-config.js')>();
  return { ...real, getEffectiveExternalDir: () => externalDir };
});
vi.mock('../src/db.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/db.js')>();
  return { ...real, listAgentProfiles: () => customProfiles };
});
vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: c.req.header('x-test-user') || 'single-admin',
      username: 'test',
      role: c.req.header('x-test-role') || 'member',
      status: 'active',
      must_change_password: false,
    });
    return next();
  },
}));

const routes = (await import('../src/routes/mcp-servers.js')).default;
const mcpUtils = await import('../src/mcp-utils.js');
const profilePolicy = await import('../src/agent-profile-policy.js');
const agentBuilder = await import('../src/agent-builder.js');
const app = new Hono().route('/api/mcp-servers', routes);

const fixedDir = path.join(root, 'mcp-servers');

function writeStore(
  definitions: Record<string, Record<string, unknown>>,
  secrets: Record<string, Record<string, unknown>> = {},
): void {
  fs.mkdirSync(fixedDir, { recursive: true });
  fs.writeFileSync(
    path.join(fixedDir, 'servers.json'),
    JSON.stringify({ servers: definitions }),
  );
  fs.writeFileSync(
    path.join(fixedDir, 'secrets.json'),
    JSON.stringify({ servers: secrets }),
  );
}

function readStoredDefinitions(): Record<string, Record<string, unknown>> {
  return JSON.parse(
    fs.readFileSync(path.join(fixedDir, 'servers.json'), 'utf8'),
  ).servers;
}

beforeEach(() => {
  customProfiles.length = 0;
  fs.rmSync(fixedDir, { recursive: true, force: true });
  fs.rmSync(externalDir, { recursive: true, force: true });
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('THESIS-37 MCP single scope storage', () => {
  test('reads only the fixed store and ignores legacy per-user and system directories', () => {
    writeStore(
      { fixed: { enabled: true, command: 'fixed-mcp' } },
      { fixed: { env: { TOKEN: 'fixed-secret' } } },
    );
    for (const legacy of ['legacy-user', 'system']) {
      const dir = path.join(fixedDir, legacy);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'servers.json'),
        JSON.stringify({
          servers: { [`from-${legacy}`]: { enabled: true, command: legacy } },
        }),
      );
    }

    expect(mcpUtils.loadMcpServers()).toEqual({
      fixed: { command: 'fixed-mcp', env: { TOKEN: 'fixed-secret' } },
    });
    expect(
      mcpUtils.resolveMcpPolicy(mcpUtils.loadMcpServers(), {
        mode: 'inherit',
        ids: [],
      }),
    ).toEqual({
      servers: {
        fixed: { command: 'fixed-mcp', env: { TOKEN: 'fixed-secret' } },
      },
      missing: [],
    });
  });

  test('drops removed memberAccess fields instead of echoing them back', async () => {
    writeStore({
      legacy: { enabled: true, command: 'legacy', memberAccess: 'shared' },
    });

    expect(mcpUtils.loadMcpServers()).toEqual({
      legacy: { command: 'legacy' },
    });
    expect(readStoredDefinitions().legacy).not.toHaveProperty('memberAccess');

    const list = await app.request('/api/mcp-servers');
    const listBody = await list.json();
    expect(listBody).toEqual({
      servers: [expect.objectContaining({ id: 'legacy', command: 'legacy' })],
    });
    expect(JSON.stringify(listBody)).not.toContain('memberAccess');
  });

  test('stored definitions cannot override the map key or inject removed fields', async () => {
    writeStore({
      real: {
        id: 'shadow',
        enabled: true,
        command: 'node',
        source: 'system',
        sourceKey: 'system:real',
        readonly: true,
        runtimeAvailable: false,
        memberAccess: 'shared',
      },
    });

    const list = await app.request('/api/mcp-servers');
    const listed = (await list.json()).servers[0];
    expect(listed).toMatchObject({ id: 'real', command: 'node' });
    for (const removed of [
      'source',
      'sourceKey',
      'readonly',
      'memberAccess',
      'runtimeAvailable',
    ]) {
      expect(listed).not.toHaveProperty(removed);
    }

    const detail = await app.request('/api/mcp-servers/real');
    expect(detail.status).toBe(200);
    expect((await detail.json()).server).toMatchObject({
      id: 'real',
      command: 'node',
    });
  });

  test('resolves bare custom ids and reports legacy prefixed ids as missing', () => {
    writeStore({
      fixed: { enabled: true, command: 'fixed-mcp' },
      other: { enabled: true, command: 'other-mcp' },
    });
    const servers = mcpUtils.loadMcpServers();

    expect(
      mcpUtils.resolveMcpPolicy(servers, {
        mode: 'custom',
        ids: ['fixed', 'system:fixed', 'user:other', 'absent'],
      }),
    ).toEqual({
      servers: { fixed: { command: 'fixed-mcp' } },
      missing: ['system:fixed', 'user:other', 'absent'],
    });
  });

  test('profile validation accepts bare ids and fails legacy prefixed references', () => {
    writeStore({ github: { enabled: true, command: 'github-mcp' } });
    const basePolicy = {
      skills: { mode: 'disabled' as const, ids: [] },
      mcp: { mode: 'custom' as const, ids: ['github'] },
    };
    expect(
      profilePolicy.validateRuntimePolicyReferences(basePolicy).mcp,
    ).toEqual([]);

    const legacy = profilePolicy.validateRuntimePolicyReferences({
      ...basePolicy,
      mcp: { mode: 'custom', ids: ['system:github', 'user:github'] },
    });
    expect(legacy).toEqual({
      skills: [],
      host_skills: [],
      mcp: ['system:github', 'user:github'],
    });
    expect(legacy).not.toHaveProperty('restricted_system_mcp');
  });

  test('builder capability catalog exposes bare references without scope', () => {
    writeStore({ github: { enabled: true, command: 'github-mcp' } });
    const catalog = agentBuilder.getAgentCapabilityCatalogForBuilder({
      user: { id: 'owner', role: 'admin', status: 'active' },
      sourceGroup: 'home',
      sourceChatJid: 'web:home',
    });
    expect(catalog.mcp).toEqual([{ reference: 'github' }]);
    expect(JSON.stringify(catalog.mcp)).not.toContain('system:');
    expect(JSON.stringify(catalog.mcp)).not.toContain('user:');
  });
});

describe('THESIS-37 MCP single scope routes', () => {
  const jsonHeaders = { 'content-type': 'application/json' };

  test('creates, lists, reads, edits and deletes from one scope-less list', async () => {
    const create = await app.request('/api/mcp-servers', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        id: 'single',
        command: 'single-mcp',
        args: ['--flag'],
        env: { SINGLE_TOKEN: 'single-secret' },
      }),
    });
    expect(create.status).toBe(200);
    const created = (await create.json()).server;
    expect(created).toMatchObject({
      id: 'single',
      command: 'single-mcp',
      envKeys: ['SINGLE_TOKEN'],
      hasEnvSecrets: true,
    });
    for (const removed of [
      'source',
      'sourceKey',
      'readonly',
      'memberAccess',
      'runtimeAvailable',
      'unavailableReason',
    ]) {
      expect(created).not.toHaveProperty(removed);
    }
    expect(JSON.stringify(created)).not.toContain('single-secret');
    expect(readStoredDefinitions().single).toMatchObject({
      command: 'single-mcp',
    });
    const createdSecrets = JSON.parse(
      fs.readFileSync(path.join(fixedDir, 'secrets.json'), 'utf8'),
    ).servers;
    expect(createdSecrets.single).toEqual({
      env: { SINGLE_TOKEN: 'single-secret' },
    });

    const duplicate = await app.request('/api/mcp-servers', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ id: 'single', command: 'other' }),
    });
    expect(duplicate.status).toBe(409);

    const list = await app.request('/api/mcp-servers');
    expect(list.status).toBe(200);
    const listBody = await list.json();
    expect(listBody.servers).toHaveLength(1);
    expect(listBody.servers[0]).toMatchObject({ id: 'single' });
    for (const removed of [
      'source',
      'sourceKey',
      'readonly',
      'memberAccess',
      'runtimeAvailable',
      'unavailableReason',
    ]) {
      expect(listBody.servers[0]).not.toHaveProperty(removed);
    }
    expect(JSON.stringify(listBody)).not.toContain('single-secret');

    const detail = await app.request('/api/mcp-servers/single?source=system');
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      server: { id: 'single', command: 'single-mcp' },
    });

    const patch = await app.request('/api/mcp-servers/single', {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ description: 'edited' }),
    });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({
      server: { id: 'single', description: 'edited' },
    });

    const remove = await app.request('/api/mcp-servers/single', {
      method: 'DELETE',
    });
    expect(remove.status).toBe(200);
    expect(readStoredDefinitions()).toEqual({});
    expect(
      JSON.parse(fs.readFileSync(path.join(fixedDir, 'secrets.json'), 'utf8'))
        .servers,
    ).toEqual({});
  });

  test('returns 404 for unknown ids on detail, update and delete', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      const response = await app.request('/api/mcp-servers/absent', {
        method,
        ...(method === 'GET'
          ? {}
          : {
              headers: jsonHeaders,
              body: JSON.stringify({ description: 'x' }),
            }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Server not found' });
    }
  });

  test('deleting one server keeps other servers and their secrets intact', async () => {
    writeStore(
      {
        first: { enabled: true, command: 'first-mcp' },
        second: { enabled: true, command: 'second-mcp' },
      },
      {
        first: { env: { FIRST_TOKEN: 'first-secret' } },
        second: { env: { SECOND_TOKEN: 'second-secret' } },
      },
    );

    const remove = await app.request('/api/mcp-servers/first', {
      method: 'DELETE',
    });
    expect(remove.status).toBe(200);
    expect(readStoredDefinitions()).toEqual({
      second: expect.objectContaining({ command: 'second-mcp' }),
    });
    const secrets = JSON.parse(
      fs.readFileSync(path.join(fixedDir, 'secrets.json'), 'utf8'),
    ).servers;
    expect(secrets).toEqual({
      second: { env: { SECOND_TOKEN: 'second-secret' } },
    });
  });

  test('rejects removed scope and memberAccess request fields instead of silently rewriting', async () => {
    for (const body of [
      { id: 'scoped', scope: 'system', command: 'node' },
      { id: 'scoped', memberAccess: 'shared', command: 'node' },
    ]) {
      const response = await app.request('/api/mcp-servers', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }

    writeStore({ existing: { enabled: true, command: 'node' } });
    for (const body of [
      { scope: 'user', description: 'x' },
      { memberAccess: 'shared' },
    ]) {
      const response = await app.request('/api/mcp-servers/existing', {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
  });

  test('fails closed when disabling or deleting an MCP selected by a custom Agent', async () => {
    writeStore({ guarded: { enabled: true, command: 'node' } });
    customProfiles.push({
      name: 'Guarded Agent',
      runtime_policy: { mcp: { mode: 'custom', ids: ['guarded'] } },
    });

    const disable = await app.request('/api/mcp-servers/guarded', {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(disable.status).toBe(409);
    expect(await disable.json()).toMatchObject({
      referencedByProfiles: ['Guarded Agent'],
    });

    const remove = await app.request('/api/mcp-servers/guarded', {
      method: 'DELETE',
    });
    expect(remove.status).toBe(409);

    // A legacy prefixed reference no longer identifies this server, so it
    // cannot block deletion: validation reports it as missing instead.
    customProfiles[0].runtime_policy.mcp.ids = ['system:guarded'];
    const legacyRemove = await app.request('/api/mcp-servers/guarded', {
      method: 'DELETE',
    });
    expect(legacyRemove.status).toBe(200);
  });

  test('imports host copies into the fixed store without overwriting existing entries', async () => {
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(
      path.join(externalDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          native: {
            command: 'native-v1',
            env: { NATIVE_TOKEN: 'host-secret' },
          },
        },
      }),
    );
    const headers = { 'x-test-role': 'admin' };
    const first = await app.request('/api/mcp-servers/sync-host', {
      method: 'POST',
      headers,
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ added: 1, skipped: 0 });
    expect(readStoredDefinitions().native).toMatchObject({
      command: 'native-v1',
      importedFromHost: true,
    });
    const secrets = JSON.parse(
      fs.readFileSync(path.join(fixedDir, 'secrets.json'), 'utf8'),
    ).servers;
    expect(secrets.native).toEqual({ env: { NATIVE_TOKEN: 'host-secret' } });

    fs.writeFileSync(
      path.join(externalDir, 'settings.json'),
      JSON.stringify({ mcpServers: { native: { command: 'native-v2' } } }),
    );
    const second = await app.request('/api/mcp-servers/sync-host', {
      method: 'POST',
      headers,
    });
    expect(await second.json()).toMatchObject({ added: 0, skipped: 1 });
    expect(readStoredDefinitions().native).toMatchObject({
      command: 'native-v1',
    });
  });
});
