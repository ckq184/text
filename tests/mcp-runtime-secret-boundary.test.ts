import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const TEST_ROOT =
  process.env.CKQCLAW_MCP_RUNTIME_TEST_ROOT ??
  (() => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'ckqclaw-mcp-runtime-boundary-'),
    );
    process.env.CKQCLAW_MCP_RUNTIME_TEST_ROOT = root;
    return root;
  })();

vi.mock('../src/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/config.js')>();
  const root = process.env.CKQCLAW_MCP_RUNTIME_TEST_ROOT!;
  return {
    ...real,
    DATA_DIR: root,
    GROUPS_DIR: path.join(root, 'groups'),
    STORE_DIR: path.join(root, 'db'),
    CONTAINER_IMAGE: 'ckqclaw-agent:test',
    TIMEZONE: 'UTC',
    MAIN_GROUP_FOLDER: 'main',
  };
});

vi.mock('../src/logger.js', () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  },
}));

const {
  buildVolumeMounts,
  cleanupContainerTaskRuntimeEnvDirs,
  getContainerRuntimeEnvDir,
} = await import('../src/container-runner.js');

function writeMcpStore(
  root: string,
  servers: Record<string, Record<string, unknown>>,
  secrets: Record<string, Record<string, unknown>> = {},
): void {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'servers.json'),
    JSON.stringify({ servers }),
  );
  fs.writeFileSync(
    path.join(root, 'secrets.json'),
    JSON.stringify({ servers: secrets }),
  );
}

function group(folder: string, ownerId: string) {
  return {
    name: folder,
    folder,
    added_at: '2026-07-16T00:00:00.000Z',
    created_by: ownerId,
    is_home: true,
  };
}

function settingsPath(folder: string): string {
  return path.join(TEST_ROOT, 'sessions', folder, '.claude', 'settings.json');
}

function seedStore(): void {
  writeMcpStore(
    path.join(TEST_ROOT, 'mcp-servers'),
    {
      singleStdio: {
        enabled: true,
        command: 'single-stdio-mcp',
        args: ['--token', 'stdio-args-secret'],
        addedAt: '2026-07-16T00:00:00.000Z',
      },
      singleHttp: {
        enabled: true,
        type: 'http',
        url: 'https://single.example/mcp?token=url-secret',
        addedAt: '2026-07-16T00:00:00.000Z',
      },
      singleSecret: {
        enabled: true,
        command: 'single-secret-mcp',
        addedAt: '2026-07-16T00:00:00.000Z',
      },
      disabled: {
        enabled: false,
        command: 'disabled-mcp',
        addedAt: '2026-07-16T00:00:00.000Z',
      },
    },
    {
      singleStdio: { env: { STDIO_TOKEN: 'stdio-env-secret' } },
      singleHttp: {
        headers: { Authorization: 'Bearer header-secret' },
      },
      singleSecret: { env: { SECRET_TOKEN: 'single-env-secret' } },
    },
  );
  // Legacy per-user/system stores must never be read again.
  for (const legacy of ['legacy-owner', 'system', 'other-tenant']) {
    writeMcpStore(
      path.join(TEST_ROOT, 'mcp-servers', legacy),
      {
        [`legacy-${legacy}`]: {
          enabled: true,
          command: `legacy-${legacy}-mcp`,
          addedAt: '2026-07-16T00:00:00.000Z',
        },
      },
      { [`legacy-${legacy}`]: { env: { LEGACY_TOKEN: 'legacy-secret' } } },
    );
  }
}

beforeEach(() => {
  for (const entry of fs.readdirSync(TEST_ROOT)) {
    fs.rmSync(path.join(TEST_ROOT, entry), { recursive: true, force: true });
  }
});

afterAll(() => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  delete process.env.CKQCLAW_MCP_RUNTIME_TEST_ROOT;
});

describe('managed MCP runtime secret boundary', () => {
  test('image and entrypoint do not recreate legacy filesystem memory roots', () => {
    const dockerfile = fs.readFileSync('container/Dockerfile', 'utf8');
    const entrypoint = fs.readFileSync('container/entrypoint.sh', 'utf8');

    for (const legacyRoot of ['/workspace/global', '/workspace/memory']) {
      expect(dockerfile).not.toContain(legacyRoot);
      expect(entrypoint).not.toContain(legacyRoot);
    }
  });

  test('isolates generated env paths by Bot identity and runtime', () => {
    const botAAgent = getContainerRuntimeEnvDir(
      'workspace',
      'agent-a',
      undefined,
      'account-a',
    );
    const botBAgent = getContainerRuntimeEnvDir(
      'workspace',
      'agent-a',
      undefined,
      'account-b',
    );
    const botAMain = getContainerRuntimeEnvDir(
      'workspace',
      undefined,
      undefined,
      'account-a',
    );
    const botATask = getContainerRuntimeEnvDir(
      'workspace',
      undefined,
      'task-a',
      'account-a',
    );

    expect(new Set([botAAgent, botBAgent, botAMain, botATask]).size).toBe(4);
    expect(botAAgent).toContain(
      path.join('channel-accounts', 'account-a', 'agents', 'agent-a'),
    );
    expect(() =>
      getContainerRuntimeEnvDir(
        'workspace',
        '../escape',
        undefined,
        'account-a',
      ),
    ).toThrow(/Invalid agent id/);
  });

  test('cleans a task env snapshot under every Bot identity', () => {
    const taskRunId = 'task-run-a';
    const taskDirs = [
      getContainerRuntimeEnvDir('workspace', undefined, taskRunId, 'account-a'),
      getContainerRuntimeEnvDir('workspace', undefined, taskRunId, 'account-b'),
      getContainerRuntimeEnvDir('workspace', undefined, taskRunId),
    ];
    for (const taskDir of taskDirs) {
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(path.join(taskDir, 'env'), 'SECRET=value');
    }

    cleanupContainerTaskRuntimeEnvDirs('workspace', taskRunId);

    expect(taskDirs.every((taskDir) => !fs.existsSync(taskDir))).toBe(true);
  });

  test('cleans task env snapshots for a valid dotted workspace folder', () => {
    const folder = 'workspace.with-dot';
    const taskRunId = 'task-run-dot';
    const taskDirs = [
      getContainerRuntimeEnvDir(folder, undefined, taskRunId, 'account-a'),
      getContainerRuntimeEnvDir(folder, undefined, taskRunId),
    ];
    for (const taskDir of taskDirs) {
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(path.join(taskDir, 'env'), 'SECRET=value');
    }

    cleanupContainerTaskRuntimeEnvDirs(folder, taskRunId);

    expect(taskDirs.every((taskDir) => !fs.existsSync(taskDir))).toBe(true);
  });

  test('rejects unsafe workspace folders before building env paths', () => {
    expect(() =>
      getContainerRuntimeEnvDir(
        '../workspace',
        undefined,
        'task-run-a',
        'account-a',
      ),
    ).toThrow(/Invalid group folder/);
  });

  test('runtime receives every enabled server from the single store, regardless of workspace owner', () => {
    seedStore();

    const target = settingsPath('member-workspace');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      JSON.stringify({
        env: { KEEP_ME: 'yes' },
        mcpServers: {
          staleSystem: { env: { TOKEN: 'stale-system-secret' } },
        },
      }),
    );

    const mounts = buildVolumeMounts(
      group('member-workspace', 'member-owner') as any,
      false,
    );
    expect(mounts.map((mount) => mount.containerPath)).not.toContain(
      '/workspace/global',
    );
    expect(mounts.map((mount) => mount.containerPath)).not.toContain(
      '/workspace/memory',
    );

    const raw = fs.readFileSync(target, 'utf8');
    const settings = JSON.parse(raw) as {
      env: Record<string, string>;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(settings.env.KEEP_ME).toBe('yes');
    expect(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(settings.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD).toBe('0');
    expect(settings.mcpServers).toMatchObject({
      singleStdio: {
        command: 'single-stdio-mcp',
        args: ['--token', 'stdio-args-secret'],
        env: { STDIO_TOKEN: 'stdio-env-secret' },
      },
      singleHttp: {
        url: 'https://single.example/mcp?token=url-secret',
        headers: { Authorization: 'Bearer header-secret' },
      },
      singleSecret: {
        command: 'single-secret-mcp',
        env: { SECRET_TOKEN: 'single-env-secret' },
      },
    });
    expect(settings.mcpServers).not.toHaveProperty('disabled');
    expect(settings.mcpServers).not.toHaveProperty('staleSystem');
    for (const legacy of ['legacy-owner', 'system', 'other-tenant']) {
      expect(settings.mcpServers).not.toHaveProperty(`legacy-${legacy}`);
      expect(raw).not.toContain(`legacy-${legacy}-mcp`);
    }
    expect(raw).not.toContain('legacy-secret');
  });

  test('loads the single store for a workspace without created_by', () => {
    seedStore();

    buildVolumeMounts(
      {
        name: 'no-owner',
        folder: 'no-owner',
        added_at: '2026-07-16T00:00:00.000Z',
        is_home: true,
      } as any,
      false,
    );

    const settings = JSON.parse(
      fs.readFileSync(settingsPath('no-owner'), 'utf8'),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(settings.mcpServers.singleStdio).toMatchObject({
      command: 'single-stdio-mcp',
    });
  });

  test('custom policy loads only the selected bare id', () => {
    seedStore();

    buildVolumeMounts(
      group('custom-workspace', 'member-owner') as any,
      false,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        id: 'custom-profile',
        name: 'Custom Profile',
        version: 1,
        identityHash: 'hash',
        identityPrompt: '',
        runtimePolicy: {
          skills: { mode: 'inherit', ids: [] },
          mcp: { mode: 'custom', ids: ['singleStdio'] },
        },
      },
    );

    const settings = JSON.parse(
      fs.readFileSync(settingsPath('custom-workspace'), 'utf8'),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(Object.keys(settings.mcpServers)).toEqual(['singleStdio']);
    expect(settings.mcpServers.singleStdio).toMatchObject({
      command: 'single-stdio-mcp',
      env: { STDIO_TOKEN: 'stdio-env-secret' },
    });
  });

  test('custom policy fails explicitly for legacy prefixed references', () => {
    seedStore();

    expect(() =>
      buildVolumeMounts(
        group('legacy-prefix-workspace', 'member-owner') as any,
        false,
        true,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          id: 'restricted-system-profile',
          name: 'Restricted System Profile',
          version: 1,
          identityHash: 'hash',
          identityPrompt: '',
          runtimePolicy: {
            skills: { mode: 'inherit', ids: [] },
            mcp: { mode: 'custom', ids: ['system:singleStdio'] },
          },
        },
      ),
    ).toThrow(
      'AgentProfile restricted-system-profile requires unavailable MCP server(s): system:singleStdio',
    );
  });
});
