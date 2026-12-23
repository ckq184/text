import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-save-'));
const workspace = path.join(root, 'ws');
fs.mkdirSync(workspace, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  GROUPS_DIR: root,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock('../src/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/db.js')>()),
  getRegisteredGroup: () => ({ name: 'ws', folder: 'ws', added_at: '' }),
}));

const fileRoutes = (await import('../src/routes/files.js')).default;

afterAll(() => removeTmpDirRecursive(root));

function save(name: string, content: string) {
  const encoded = Buffer.from(name).toString('base64url');
  return fileRoutes.request(`/web%3Aws/files/content/${encoded}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  });
}

describe.skipIf(process.platform === 'win32')('ISSUE-33: web file save', () => {
  test('keeps a user file named <name>.tmp and leaves no temp behind', async () => {
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'old');
    fs.writeFileSync(path.join(workspace, 'a.txt.tmp'), 'mine');

    expect((await save('a.txt', 'new')).status).toBe(200);

    expect(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(workspace, 'a.txt.tmp'), 'utf8')).toBe(
      'mine',
    );
    expect(fs.readdirSync(workspace).sort()).toEqual(['a.txt', 'a.txt.tmp']);
  });

  test('keeps the permission bits regardless of umask', async () => {
    const file = path.join(workspace, 'run.sh');
    fs.writeFileSync(file, 'echo old');
    fs.chmodSync(file, 0o775);

    expect((await save('run.sh', 'echo new')).status).toBe(200);

    expect(fs.statSync(file).mode & 0o777).toBe(0o775);
  });
});
