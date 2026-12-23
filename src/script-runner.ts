import { ChildProcess, execFile, spawn } from 'child_process';
import path from 'path';

import { GROUPS_DIR } from './config.js';
import { logger } from './logger.js';
import { getSystemSettings } from './runtime-config.js';

interface ScriptRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

function killScriptProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => undefined);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already exited */
    }
  }
}

const MAX_BUFFER = 1024 * 1024; // 1MB

export async function runScript(
  command: string,
  groupFolder: string,
  options?: { signal?: AbortSignal },
): Promise<ScriptRunResult> {
  const { containerTimeout: taskTimeout } = getSystemSettings();
  const cwd = path.join(GROUPS_DIR, groupFolder);
  const startTime = Date.now();

  try {
    return await new Promise<ScriptRunResult>((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let finished = false;
      const child = spawn(command, {
        cwd,
        env: {
          PATH: process.env.PATH,
          LANG: process.env.LANG || 'en_US.UTF-8',
          TZ:
            process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
          GROUP_FOLDER: groupFolder,
          HOME: process.env.HOME || cwd,
        },
        shell: '/bin/sh',
        detached: process.platform !== 'win32',
      });
      const timeout = setTimeout(() => {
        timedOut = true;
        killScriptProcessTree(child);
      }, taskTimeout);
      timeout.unref?.();
      const onAbort = () => {
        aborted = true;
        killScriptProcessTree(child);
      };
      if (options?.signal?.aborted) onAbort();
      else options?.signal?.addEventListener('abort', onAbort, { once: true });
      // Decode across chunks, so a split multi-byte character stays whole.
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < MAX_BUFFER) stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < MAX_BUFFER) stderr += chunk;
      });
      const finish = (
        exitCode: number | null,
        spawnError?: Error,
        signal?: NodeJS.Signals | null,
      ) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        options?.signal?.removeEventListener('abort', onAbort);
        const durationMs = Date.now() - startTime;

        if (timedOut) {
          logger.warn(
            { command: command.slice(0, 100), groupFolder, durationMs },
            'Script timed out',
          );
        }

        resolve({
          stdout: stdout.slice(0, MAX_BUFFER),
          stderr: (spawnError?.message || stderr).slice(0, MAX_BUFFER),
          exitCode:
            timedOut || aborted || signal
              ? null
              : (exitCode ?? (spawnError ? 1 : 0)),
          signal,
          timedOut,
          aborted,
          durationMs,
        });
      };
      child.once('error', (err) => finish(1, err));
      child.once('close', (code, signal) => finish(code, undefined, signal));
    });
  } catch (err) {
    const durationMs = Date.now() - startTime;
    logger.error(
      { command: command.slice(0, 100), groupFolder, err },
      'Script exec() threw synchronously',
    );
    return {
      stdout: '',
      stderr: err instanceof Error ? err.message : String(err),
      exitCode: 1,
      timedOut: false,
      aborted: false,
      durationMs,
    };
  }
}
