/**
 * ISSUE-27：后端与 Vite 开发服务器默认只监听回环地址，WEB_HOST 显式放开。
 */
import fs from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadWebHost(value: string) {
  vi.stubEnv('WEB_HOST', value);
  vi.resetModules();
  return (await import('../src/config.js')).WEB_HOST;
}

describe('WEB_HOST', () => {
  test('defaults to loopback', async () => {
    expect(await loadWebHost('')).toBe('127.0.0.1');
  });

  test('can be widened explicitly', async () => {
    expect(await loadWebHost('0.0.0.0')).toBe('0.0.0.0');
  });

  test('the HTTP server and the Vite dev server both honour it', () => {
    const read = (p: string) => fs.readFileSync(p, 'utf8');
    expect(read('src/web.ts')).toMatch(/hostname: WEB_HOST/);
    expect(read('web/vite.config.ts')).toMatch(
      /host: process\.env\.WEB_HOST\?\.trim\(\) \|\| '127\.0\.0\.1'/,
    );
    expect(read('web/package.json')).not.toMatch(/--host/);
  });
});
