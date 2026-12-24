/**
 * GET /:jid/files/download|preview — 完整响应与 Range（206/416）的状态、响应头、内容。
 */
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-files-range-'));
const BODY = '0123456789';

vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock('../src/db.js', () => ({
  getRegisteredGroup: () => ({ name: 'g', folder: 'g', added_at: '' }),
}));
vi.mock('../src/file-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/file-manager.js')>()),
  validateAndResolvePath: (_folder: string, relative: string) =>
    path.join(tmpDir, relative),
}));
vi.mock('../src/file-route-paths.js', () => ({
  decodeBase64UrlPath: (value: string) =>
    Buffer.from(value, 'base64url').toString('utf-8'),
  getFileRootOverride: () => undefined,
  resolveFilePath: (_group: unknown, relative: string) =>
    path.join(tmpDir, relative),
}));

const { default: fileRoutes } = await import('../src/routes/files.js');

const BASE = {
  'content-security-policy': "default-src 'none'; sandbox",
  'x-content-type-options': 'nosniff',
};
const DOWNLOAD = {
  ...BASE,
  'accept-ranges': 'bytes',
  'content-disposition': `attachment; filename="a.mp4"; filename*=UTF-8''a.mp4`,
  'content-type': 'application/octet-stream',
};
const VIDEO = {
  ...BASE,
  'content-disposition': 'inline',
  'content-type': 'video/mp4',
};
const RANGES = { 'accept-ranges': 'bytes' };
const FULL = { 'content-length': '10' };

async function get(kind: string, file: string, range?: string) {
  const res = await fileRoutes.request(
    `/g/files/${kind}/${Buffer.from(file).toString('base64url')}`,
    range === undefined ? {} : { headers: { range } },
  );
  return [res.status, Object.fromEntries(res.headers), await res.text()];
}

beforeAll(() => {
  for (const name of ['a.mp4', 'a.txt']) {
    fs.writeFileSync(path.join(tmpDir, name), BODY);
  }
});
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

describe('file responses', () => {
  test.each([
    ['download', undefined],
    ['download', 'bytes=0-1,3-4'],
    ['download', 'items=0-1'],
    ['preview', undefined],
    ['preview', 'bytes=0-1,3-4'],
  ])('%s with range %s returns the whole file', async (kind, range) => {
    const base = kind === 'download' ? DOWNLOAD : { ...VIDEO, ...RANGES };
    expect(await get(kind, 'a.mp4', range)).toEqual([
      200,
      { ...base, ...FULL },
      BODY,
    ]);
  });

  test.each(['download', 'preview'])('%s serves one range', async (kind) => {
    const base = kind === 'download' ? DOWNLOAD : { ...VIDEO, ...RANGES };
    for (const [range, start, end] of [
      ['bytes=2-4', 2, 4],
      ['bytes=-3', 7, 9],
      ['bytes=8-99', 8, 9],
    ] as const) {
      expect(await get(kind, 'a.mp4', range)).toEqual([
        206,
        {
          ...base,
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/10`,
        },
        BODY.slice(start, end + 1),
      ]);
    }
  });

  test('unsatisfiable range is 416; preview omits accept-ranges', async () => {
    const extra = { 'content-range': 'bytes */10' };
    expect(await get('download', 'a.mp4', 'bytes=10-')).toEqual([
      416,
      { ...DOWNLOAD, ...extra },
      '',
    ]);
    expect(await get('preview', 'a.mp4', 'bytes=10-')).toEqual([
      416,
      { ...VIDEO, ...extra },
      '',
    ]);
  });

  test('preview ignores range for non-media files', async () => {
    expect(await get('preview', 'a.txt', 'bytes=2-4')).toEqual([
      200,
      { ...VIDEO, ...FULL, 'content-type': 'text/plain' },
      BODY,
    ]);
  });
});

describe.skipIf(process.platform === 'win32')('ISSUE-79: named pipe', () => {
  const pipe = path.join(tmpDir, 'pipe.md');
  beforeAll(() => execFileSync('mkfifo', [pipe]));

  // 另一端稍后才出现：没有修复时请求会等到它并返回 200，而不是挂死测试。
  async function withPeer<T>(script: string, run: () => Promise<T>) {
    const peer = spawn('sh', ['-c', `sleep 0.5; ${script}`, 'sh', pipe], {
      detached: true,
    });
    try {
      return await run();
    } finally {
      try {
        process.kill(-peer.pid!, 'SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }

  test.each(['content', 'download', 'preview'])(
    '%s rejects it',
    async (kind) => {
      const [status] = await withPeer('echo x > "$1"', () =>
        get(kind, 'pipe.md'),
      );
      expect(status).toBe(400);
    },
  );

  test('uploading over it fails at once', async () => {
    const form = new FormData();
    form.set('files', new File(['x'], 'pipe.md'));
    const res = await withPeer('cat "$1"', async () =>
      fileRoutes.request('/g/files', { method: 'POST', body: form }),
    );
    expect(res.status).toBe(500);
  });
});
