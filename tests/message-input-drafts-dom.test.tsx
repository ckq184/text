// @vitest-environment happy-dom
// ISSUE-89：发送中输入的字不能被清掉；主对话和会话标签的输入框内容要分开。

import { afterEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../web/src/api/client', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));
vi.mock('../web/src/api/ws', () => ({
  wsManager: {
    send: vi.fn(() => true),
    on: vi.fn(() => vi.fn()),
    connect: vi.fn(),
    disconnect: vi.fn(),
    isConnected: vi.fn(() => true),
  },
}));

import type { QueuedFollowUp } from '../web/src/stores/chat';

const { useChatStore } = await import('../web/src/stores/chat');
const { MessageInput } =
  await import('../web/src/components/chat/MessageInput');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const main = 'web:main';
const session = 'web:main#agent:a1';
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  useChatStore.setState({ drafts: {} });
});

function mount() {
  let finish!: (ok: boolean) => void;
  const onSend = vi.fn(
    () => new Promise<boolean>((resolve) => (finish = resolve)),
  );
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  const show = (draftKey: string, queued: QueuedFollowUp[] = []) =>
    act(() => {
      root!.render(
        <MessageInput
          groupJid={main}
          draftKey={draftKey}
          onSend={onSend}
          queuedFollowUps={queued}
          onFollowUpAction={() => true}
        />,
      );
    });
  show(main);
  const box = () => container.querySelector('textarea')!;
  const type = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(box(), text);
      box().dispatchEvent(new Event('input', { bubbles: true }));
    });
  const send = () =>
    act(() => {
      box().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
  const done = (ok: boolean) => act(async () => finish(ok));
  return { show, box, type, send, done, onSend };
}

describe('ISSUE-89 输入框', () => {
  test('发送中接着输入：成功后只去掉已发出的部分', async () => {
    const ui = mount();
    ui.type('first ');
    ui.send();
    ui.type('first next words');
    await ui.done(true);
    expect(ui.onSend.mock.calls[0]).toContain('first');
    expect(ui.box().value).toBe('next words');
    expect(useChatStore.getState().drafts[main]).toBe('next words');
  });

  test('发送中切到会话标签：那边输入的字保留，原对话草稿清掉', async () => {
    const ui = mount();
    ui.type('main message');
    ui.send();
    ui.show(session);
    expect(ui.box().value).toBe('');
    ui.type('session text');
    await ui.done(true);
    expect(ui.box().value).toBe('session text');
    expect(useChatStore.getState().drafts[main]).toBeUndefined();
  });

  test('主对话没发出的字不出现在会话标签里，切回来还在', () => {
    const ui = mount();
    ui.type('MAIN ONLY');
    ui.show(session);
    expect(ui.box().value).toBe('');
    ui.show(main);
    expect(ui.box().value).toBe('MAIN ONLY');
  });

  test('改到一半的排队消息跟着原对话走', () => {
    const ui = mount();
    ui.show(main, [
      { id: 'q1', content: '排队', delivery_mode: 'queue' } as QueuedFollowUp,
    ]);
    ui.type('草稿');
    act(() => {
      document
        .querySelector<HTMLButtonElement>('[aria-label="编辑：排队"]')!
        .click();
    });
    const edit = document.querySelector<HTMLTextAreaElement>(
      '[aria-label="编辑排队消息"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(edit, '排队改过');
      edit.dispatchEvent(new Event('input', { bubbles: true }));
    });
    ui.show(session);
    expect(ui.box().value).toBe('');
    expect(useChatStore.getState().drafts[main]).toBe('草稿\n\n排队改过');
  });

  test.each([false, true])('发送失败保留文字（中途切换=%s）', async (away) => {
    const ui = mount();
    ui.type('keep');
    ui.send();
    ui.type('keep and more');
    if (away) ui.show(session);
    await ui.done(false);
    if (away) ui.show(main);
    expect(ui.box().value).toBe('keep and more');
    expect(useChatStore.getState().drafts[main]).toBe('keep and more');
  });
});
