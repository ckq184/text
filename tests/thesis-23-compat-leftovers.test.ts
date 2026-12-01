import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, test, vi } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const read = (relativePath: string) =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');

const TEST_HMAC_MATERIAL = 'thesis-23-hmac-material';

// config.ts 在缺少 WEB_SESSION_SECRET 时会读取/创建 data/ 下的密钥文件；
// 这里统一用环境变量提供，保证用例不触碰运行时数据。
function stubBaselineEnv() {
  vi.stubEnv('WEB_SESSION_SECRET', TEST_HMAC_MATERIAL);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('legacy unsigned session cookie', () => {
  test('accepts an HMAC-signed cookie and returns the raw token', async () => {
    stubBaselineEnv();
    vi.resetModules();
    const auth = await import('../src/auth.js');

    const token = auth.generateSessionToken();
    const signature = crypto
      .createHmac('sha256', TEST_HMAC_MATERIAL)
      .update(token)
      .digest('hex');

    expect(auth.verifySessionToken(`${token}.${signature}`)).toBe(token);
  });

  test('rejects an unsigned 64-char token even when the retired upgrade switch is set', async () => {
    stubBaselineEnv();
    vi.stubEnv('ALLOW_LEGACY_UNSIGNED_COOKIE', 'true');
    vi.resetModules();
    const auth = await import('../src/auth.js');

    expect(auth.verifySessionToken('a'.repeat(64))).toBeNull();
  });
});

describe('environment variable aliases', () => {
  test('ignores the retired ASSISTANT_NAME alias', async () => {
    stubBaselineEnv();
    vi.stubEnv('ASSISTANT_NAME', 'Legacy Name');
    vi.stubEnv('CKQCLAW_ASSISTANT_NAME', '');
    vi.resetModules();

    const config = await import('../src/config.js');
    expect(config.ASSISTANT_NAME).toBe('CKQClaw');
  });

  test('reads CKQCLAW_ASSISTANT_NAME', async () => {
    stubBaselineEnv();
    vi.stubEnv('ASSISTANT_NAME', 'Legacy Name');
    vi.stubEnv('CKQCLAW_ASSISTANT_NAME', 'Brand Name');
    vi.resetModules();

    const config = await import('../src/config.js');
    expect(config.ASSISTANT_NAME).toBe('Brand Name');
  });

  test('ignores the retired CKQCLAW_CONTAINER_IMAGE alias', async () => {
    stubBaselineEnv();
    vi.stubEnv('CKQCLAW_CONTAINER_IMAGE', 'legacy:image');
    vi.stubEnv('CONTAINER_IMAGE', '');
    vi.resetModules();

    const config = await import('../src/config.js');
    expect(config.CONTAINER_IMAGE).toBe('ckq184/ckqclaw-agent:latest');
  });

  test('reads CONTAINER_IMAGE', async () => {
    stubBaselineEnv();
    vi.stubEnv('CKQCLAW_CONTAINER_IMAGE', 'legacy:image');
    vi.stubEnv('CONTAINER_IMAGE', 'current:image');
    vi.resetModules();

    const config = await import('../src/config.js');
    expect(config.CONTAINER_IMAGE).toBe('current:image');
  });
});

describe('retired compatibility surfaces stay removed', () => {
  test('cookie and environment compatibility code is gone', () => {
    const auth = read('src/auth.ts');
    const config = read('src/config.ts');
    const index = read('src/index.ts');

    expect(auth).not.toContain('ALLOW_LEGACY_UNSIGNED_COOKIE');
    expect(config).not.toContain('LEGACY_SESSION_COOKIE_NAME');
    expect(config).not.toContain('envWithLegacyAlias');
    expect(index).not.toContain('PUBLIC_BASE_URL');
    expect(index).not.toContain('WEB_BASE_URL');
    // NEW-05：CKQCLAW_WEB_URL 随渠道卡片 trace 链接功能一并下线。
    expect(index).not.toContain('CKQCLAW_WEB_URL');
  });

  test('retired settings keys and placeholder routes are gone', () => {
    const schemas = read('src/schemas.ts');
    const configRoutes = read('src/routes/config.ts');

    for (const key of [
      'maxConcurrentHostProcesses',
      'maxConcurrentScripts',
      'scriptTimeout',
      'taskBackfillGraceMs',
      'maxRepliesPerTurn',
      'maxTasksPerUser',
    ]) {
      expect(schemas).not.toContain(key);
      expect(configRoutes).not.toContain(key);
    }

    expect(read('src/routes/memory.ts')).not.toContain('legacyMemoryGone');
    expect(read('src/routes/groups.ts')).not.toContain('MCP_LEGACY_ROUTE_GONE');
    expect(read('src/routes/monitor.ts')).not.toContain(
      "'/status/groups/:folder/switch-provider'",
    );
  });

  test('frontend legacy redirects are gone', () => {
    const settings = read('web/src/pages/SettingsPage.tsx');
    const app = read('web/src/App.tsx');

    expect(settings).not.toContain('LEGACY_TAB_ROUTES');
    expect(settings).not.toContain("'automation'");
    expect(app).not.toMatch(/path="\/(groups|skills|mcp-servers)"/);
  });

  test('pre-V5 provider config migration code is gone', () => {
    const runtime = read('src/runtime-config.ts');

    for (const symbol of [
      'migrateV3toV4',
      'readLegacyConfig',
      'StoredClaudeProviderConfigV4',
      'StoredClaudeProviderConfigV3',
      'provider-pool.json',
    ]) {
      expect(runtime).not.toContain(symbol);
    }
    expect(runtime).toContain('parsed.version !== 5');
    expect(runtime).toContain('Unsupported Claude model configuration version');
  });
});
