/**
 * ISSUE-30：登录、注册与文件上传有请求体上限。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-body-limit-'));
const MB = 1024 * 1024;

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  MAX_FILE_SIZE: 1024 * 1024,
  MAX_FILE_SIZE_MB: 1,
  GROUPS_DIR: path.join(root, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../src/db.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getRegisteredGroup: () => ({ folder: 'ws', name: 'ws' }),
}));

const authRoutes = (await import('../src/routes/auth.js')).default;
const fileRoutes = (await import('../src/routes/files.js')).default;

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe.each(['/setup', '/login'])('POST %s', (route) => {
  test('rejects a body over 64 KB', async () => {
    const res = await authRoutes.request(route, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(64 * 1024) }),
    });
    expect(res.status).toBe(413);
  });

  test('rejects an oversized body sent without content-length', async () => {
    const res = await authRoutes.request(route, {
      method: 'POST',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65 * 1024));
          controller.close();
        },
      }),
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
  });
});

function upload(count: number, size: number) {
  const form = new FormData();
  for (let i = 0; i < count; i += 1) {
    form.append('files', new File([new Uint8Array(size)], `f${i}.bin`));
  }
  return fileRoutes.request('/web%3Aws/files', { method: 'POST', body: form });
}

describe('file upload', () => {
  test('rejects a request far beyond the per-file limit', async () => {
    expect((await upload(12, MB)).status).toBe(413);
  });

  test('still accepts several full-size files at once', async () => {
    const res = await upload(3, MB);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { files: string[] }).files).toHaveLength(3);
  });
});
