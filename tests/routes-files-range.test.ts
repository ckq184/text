/**
 * GET /:jid/files/download|preview — 完整响应与 Range（206/416）的状态、响应头、内容。
 */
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
