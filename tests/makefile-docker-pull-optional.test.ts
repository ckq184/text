import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, describe, expect, test } from 'vitest';

import { removeTmpDirRecursive } from './helpers/remove-tmp-dir.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'make-docker-pull-'));
afterAll(() => removeTmpDirRecursive(tmp));

// ISSUE-88: a failed image pull must not stop `make start` / `make dev`.
describe.skipIf(process.platform === 'win32')('docker image pull', () => {
  fs.writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
  const make = (target: string) =>
    promisify(execFile)('make', [target], {
      env: { ...process.env, PATH: `${tmp}:${process.env.PATH}` },
    });

  test('the step used by start and dev goes on with a warning', async () => {
    const { stdout } = await make('_ensure-docker-image');
    expect(stdout).toContain('镜像拉取失败，继续启动');
  });

  test('make docker-pull itself stays strict', async () => {
    await expect(make('docker-pull')).rejects.toThrow();
  });
});
