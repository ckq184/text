import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'thesis-23-provider-pre-v5-'),
);

vi.mock('../src/config.js', () => ({
  ASSISTANT_NAME: 'CKQClaw',
  DATA_DIR: root,
  STORE_DIR: path.join(root, 'db'),
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const runtimeConfig = await import('../src/runtime-config.js');
const { logger } = await import('../src/logger.js');

const configDir = path.join(root, 'config');
const configFile = path.join(configDir, 'claude-provider.json');

function writeConfig(payload: unknown): string {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configFile, `${JSON.stringify(payload, null, 2)}\n`);
  return fs.readFileSync(configFile, 'utf8');
}

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const PRE_V5_CASES: Array<[string, unknown]> = [
  [
    'version 4',
    {
      version: 4,
      providers: [],
      balancing: {
        strategy: 'round-robin',
        unhealthyThreshold: 3,
        recoveryIntervalMs: 300000,
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  [
    'version 3',
    {
      version: 3,
      activeProfileId: 'default',
      profiles: [],
      official: {
        updatedAt: '2026-01-01T00:00:00.000Z',
        secrets: { iv: 'x', tag: 'y', data: 'z' },
      },
    },
  ],
  [
    'version 2',
    {
      version: 2,
      anthropicBaseUrl: 'https://legacy.example.test',
      updatedAt: '2026-01-01T00:00:00.000Z',
      secrets: { iv: 'x', tag: 'y', data: 'z' },
    },
  ],
  [
    'unversioned legacy shape',
    {
      anthropicBaseUrl: 'https://legacy.example.test',
      anthropicAuthToken: 'legacy-token',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
];

describe('pre-V5 provider configuration is treated as unconfigured', () => {
  test.each(PRE_V5_CASES)('%s', (_label, payload) => {
    const before = writeConfig(payload);
    vi.mocked(logger.error).mockClear();

    expect(runtimeConfig.getProviders()).toEqual([]);
    expect(runtimeConfig.getDefaultProviderId()).toBeNull();

    // 不迁移、不改写磁盘：旧版本文件保持原样，交由用户重新配置。
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        file: configFile,
        version: (payload as { version?: unknown } | null)?.version ?? null,
      }),
      expect.stringMatching(/Unsupported.*treating as unconfigured/),
    );
  });
});
