import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'script-signal-'));
const groups = path.join(root, 'groups');
fs.mkdirSync(path.join(groups, 'workspace'), { recursive: true });

vi.mock('../src/config.js', () => ({ GROUPS_DIR: groups }));
vi.mock('../src/runtime-config.js', () => ({
  getSystemSettings: () => ({ containerTimeout: 30_000 }),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterAll(() => removeTmpDirRecursive(root));

describe.skipIf(process.platform === 'win32')('ISSUE-32: signal kill', () => {
  test('is not reported as exit 0 and carries the signal name', async () => {
    const { runScript } = await import('../src/script-runner.js');
    const result = await runScript('echo partial; kill -TERM $$', 'workspace');
    expect(result).toMatchObject({ exitCode: null, signal: 'SIGTERM' });
  });
});
