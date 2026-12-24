// @vitest-environment happy-dom
// ISSUE-91：输入法确认的中文要发到终端；真实的 xterm 处理组合输入。

import { expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

const mocks = vi.hoisted(() => ({
  send: vi.fn(() => true),
  handlers: new Map<string, (data: unknown) => void>(),
}));
vi.mock('../web/src/api/ws', () => ({
  wsManager: {
    send: mocks.send,
    on: vi.fn((type: string, handler: (data: unknown) => void) => {
      mocks.handlers.set(type, handler);
      return vi.fn();
    }),
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn(() => true),
  },
}));

const { TerminalPanel } =
  await import('../web/src/components/chat/TerminalPanel');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

test('连续两次中文组合输入都发到终端', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => {
    root.render(<TerminalPanel groupJid="web:a" visible />);
    await wait();
  });
  act(() => mocks.handlers.get('terminal_started')!({ chatJid: 'web:a' }));
  const textarea = container.querySelector('textarea')!;

  for (const word of ['你好', '世界']) {
    const fire = (type: string) =>
      textarea.dispatchEvent(new CompositionEvent(type, { data: word }));
    fire('compositionstart');
    textarea.value += word;
    fire('compositionupdate');
    await wait();
    fire('compositionend');
    await wait();
  }

  const sent = mocks.send.mock.calls
    .map(([message]) => message as unknown as { type: string; data?: string })
    .filter((message) => message.type === 'terminal_input')
    .map((message) => message.data)
    .join('');
  expect(sent).toBe('你好世界');
  act(() => root.unmount());
});
