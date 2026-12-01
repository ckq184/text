/**
 * BUG-03 (smoke 2026-11-30): the monitor page showed the container Pi Runtime
 * as "未构建" even with the image ready, and the host as "未知". Both probes
 * required '@earendil-works/pi-coding-agent/package.json', which Pi's exports
 * map forbids; the container probe also ran from WORKDIR /workspace/group.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  containerPiRuntimeVersionArgs,
  readHostPiRuntimeVersion,
} from '../src/routes/monitor.js';

const runnerRoot = path.join(process.cwd(), 'container', 'agent-runner');

describe('Pi Runtime version probes', () => {
  test('host version is read from the host runner install', () => {
    expect(readHostPiRuntimeVersion()).toMatch(
      /^@earendil-works\/pi-coding-agent \d+\.\d+\.\d+/,
    );
  });

  test('host version is null when the runner is not installed', () => {
    expect(readHostPiRuntimeVersion('/nonexistent-root')).toBeNull();
  });

  test('the container probe resolves despite the exports map', () => {
    const args = containerPiRuntimeVersionArgs('img:tag');
    expect(args.slice(0, 5)).toEqual([
      'run',
      '--rm',
      '--entrypoint',
      'node',
      'img:tag',
    ]);
    // Same expression, with the image's /app mapped onto the local runner.
    const expression = args[6].replace('/app/', `${runnerRoot}/`);
    const version = execFileSync(process.execPath, ['-p', expression], {
      cwd: '/',
      encoding: 'utf8',
    }).trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('a bare package.json subpath is blocked by the exports map', () => {
    expect(() =>
      execFileSync(
        process.execPath,
        [
          '-p',
          "require('@earendil-works/pi-coding-agent/package.json').version",
        ],
        { cwd: runnerRoot, stdio: 'pipe' },
      ),
    ).toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED/);
  });
});
