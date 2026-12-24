/** ISSUE-85：终端辅助进程刚死时写入它的 stdin，不能让服务崩溃。 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, test, vi } from 'vitest';

const spawned: Array<EventEmitter & { stdin: PassThrough }> = [];
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
    spawned.push(proc);
    return proc;
  },
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

const { TerminalManager } = await import('../src/terminal-manager.js');

describe('terminal helper stdin', () => {
  test.each(['pty', 'pipe'])('%s mode survives a write error', (mode) => {
    const manager = new TerminalManager();
    if (mode === 'pipe') Object.assign(manager, { ptyDisabled: true });
    manager.start('web:x', 'c', 80, 24, vi.fn(), vi.fn());
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    // 没有监听器时 emit('error') 会抛出，对应线上的未捕获异常。
    expect(() => spawned.at(-1)!.stdin.emit('error', epipe)).not.toThrow();
    manager.stop('web:x');
  });
});
