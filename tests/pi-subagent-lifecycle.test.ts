/**
 * 会话每轮结束就释放，脱离本轮的子代理没法回传：模型要求后台运行时也必须
 * 在本轮内跑完；点「停止」要连子代理一起中止；释放后不留定时器。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';

import { PiRuntimeAdapter } from '../container/agent-runner/src/runtime/pi/pi-runtime.js';
import { runPiQueryAttempt } from '../container/agent-runner/src/runtime/pi/pi-runner.js';
import { IpcTurnDeliveryTracker } from '../container/agent-runner/src/ipc-delivery.js';
import type { ContainerInput } from '../container/agent-runner/src/types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test.each(['completes', 'stopped'])(
  'background subagent request: %s',
  async (mode) => {
    let stop = false;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckqclaw-pi-subagent-'));
    const marker = path.join(dir, 'child-was-here');
    const seen: string[] = [];

    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        const body = JSON.parse(raw);
        const all = JSON.stringify(body.messages);
        const isChild = JSON.stringify(body.messages[0]).includes('CHILD_TASK');
        const hasToolResult = all.includes('"tool_result"');
        seen.push(isChild ? 'child' : 'parent');
        let block: { tool?: [string, object]; text?: string };
        if (isChild && !hasToolResult) {
          if (mode === 'stopped') stop = true;
          await sleep(1000);
          block = { tool: ['bash', { command: `echo ok > '${marker}'` }] };
        } else if (isChild) {
          block = { text: 'CHILD_RESULT' };
        } else if (!hasToolResult) {
          block = {
            tool: [
              'Agent',
              {
                subagent_type: 'general-purpose',
                description: 'slow job',
                prompt: 'CHILD_TASK',
                run_in_background: true,
              },
            ],
          };
        } else {
          block = { text: 'DONE' };
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, data: object) =>
          res.write(
            `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
          );
        send('message_start', {
          message: {
            id: `m${seen.length}`,
            type: 'message',
            role: 'assistant',
            content: [],
            model: body.model,
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        send('content_block_start', {
          index: 0,
          content_block: block.tool
            ? {
                type: 'tool_use',
                id: `t${seen.length}`,
                name: block.tool[0],
                input: {},
              }
            : { type: 'text', text: '' },
        });
        send('content_block_delta', {
          index: 0,
          delta: block.tool
            ? {
                type: 'input_json_delta',
                partial_json: JSON.stringify(block.tool[1]),
              }
            : { type: 'text_delta', text: block.text },
        });
        send('content_block_stop', { index: 0 });
        send('message_delta', {
          delta: { stop_reason: block.tool ? 'tool_use' : 'end_turn' },
          usage: { output_tokens: 1 },
        });
        send('message_stop', {});
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;

    const intervals = new Set<unknown>();
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const handle = realSet(fn, ms);
      if (ms === 60_000) intervals.add(handle);
      return handle;
    }) as typeof setInterval);
    vi.spyOn(globalThis, 'clearInterval').mockImplementation(((
      h: NodeJS.Timeout,
    ) => {
      intervals.delete(h);
      realClear(h);
    }) as typeof clearInterval);

    let progress = 0;
    try {
      await runPiQueryAttempt({
        runtime: new PiRuntimeAdapter(),
        sessionOptions: {
          cwd: dir,
          sessionDir: path.join(dir, 'pi', 'sessions'),
          model: 'test-model',
          allowedTools: ['Bash', 'Task', 'TaskOutput', 'TaskStop'],
          provider: {
            endpointKind: 'custom',
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: 'test-only-not-a-real-key',
          },
        },
        prompt: 'start a background job',
        containerInput: {
          prompt: 'x',
          groupFolder: 'test',
          chatJid: 'test:chat',
        } as ContainerInput,
        tracker: new IpcTurnDeliveryTracker(),
        emit: (o) => {
          // 长时间的子代理要持续有输出，宿主才不会当成卡死。
          if (o.streamEvent?.eventType === 'tool_progress') progress += 1;
        },
        log: () => {},
        drainInput: () => [],
        shouldClose: () => false,
        shouldInterrupt: () => stop,
        acceptIpcMessagesDuringQuery: false,
        onSessionId: () => {},
        onTurnActivated: () => {},
        onTurnCompleted: () => {},
      });
      const doneAtReturn = fs.existsSync(marker);
      await sleep(2000);
      expect(intervals.size).toBe(0);
      if (mode === 'completes') {
        expect(doneAtReturn).toBe(true);
        expect(seen).toEqual(['parent', 'child', 'child', 'parent']);
        expect(progress).toBeGreaterThan(1);
      } else {
        expect(fs.existsSync(marker)).toBe(false);
        expect(seen).toEqual(['parent', 'child']);
      }
    } finally {
      vi.restoreAllMocks();
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  40_000,
);
