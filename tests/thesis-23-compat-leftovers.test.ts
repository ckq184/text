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
