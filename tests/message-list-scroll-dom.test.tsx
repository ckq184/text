// @vitest-environment happy-dom
// ISSUE-56：读历史时不能被拉回底部。happy-dom 不排版，滚动尺寸在这里手动给。

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import type { Message } from '../web/src/stores/chat';

vi.mock(
  '../web/node_modules/@tanstack/react-virtual/dist/esm/index.js',
  () => ({
    useVirtualizer: () => ({
      getTotalSize: () => 0,
      getVirtualItems: () => [],
      scrollToIndex: vi.fn(),
      measureElement: vi.fn(),
    }),
  }),
);
vi.mock('../web/src/components/chat/StreamingDisplay', () => ({
  StreamingDisplay: () => null,
}));
vi.mock('../web/src/components/chat/MessageBubble', () => ({
  MessageBubble: () => null,
}));

const { MessageList } = await import('../web/src/components/chat/MessageList');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const VIEWPORT = 500;
let height = 0;
let root: Root;
let scroller: HTMLElement;
const onLoadMore = vi.fn();

const message = (n: number): Message => ({
  id: `m${n}`,
  chat_jid: 'web:main',
  sender: 'user',
  sender_name: 'User',
  content: `m${n}`,
  timestamp: new Date(Date.UTC(2026, 0, 2, 10, n)).toISOString(),
  is_from_me: false,
});
const page = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => message(from + i));

/** 每条消息高 100px。 */
function render(messages: Message[]) {
  height = messages.length * 100;
  act(() => {
    root.render(
      <MessageList
        messages={messages}
        loading={false}
        hasMore
        onLoadMore={onLoadMore}
        groupJid="web:main"
      />,
    );
  });
}
function userScrollsTo(top: number) {
  act(() => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll'));
  });
}
const settle = () => act(() => void vi.advanceTimersByTime(1000));

beforeEach(() => {
  vi.useFakeTimers();
  onLoadMore.mockClear();
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  act(() => {
    root.render(
      <MessageList
        messages={[]}
        loading={false}
        hasMore
        onLoadMore={onLoadMore}
        groupJid="web:main"
      />,
    );
  });
  scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    clientHeight: { get: () => VIEWPORT },
  });
  // 首次打开：消息在挂载后到达
  render(page(51, 100));
  settle();
  userScrollsTo(height - VIEWPORT);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('ISSUE-56 消息列表滚动', () => {
  test('首次打开停在底部，停在底部时继续跟随新消息', () => {
    render(page(51, 101));
    settle();

    expect(scroller.scrollTop).toBe(height);
  });

  test('带着缓存消息打开也停在底部', () => {
    act(() => root.unmount());
    document.body.innerHTML = '';
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    render(page(51, 100));
    scroller = container.querySelector('.overflow-y-auto') as HTMLElement;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => height },
      clientHeight: { get: () => VIEWPORT },
    });
    settle();

    expect(scroller.scrollTop).toBe(height);
  });

  test('停在底部时内容变高、视图只向下微调，不算离开底部', () => {
    height += 300;
    userScrollsTo(scroller.scrollTop + 7);
    render(page(51, 104));
    settle();

    expect(scroller.scrollTop).toBe(height);
  });

  test('往上翻之后来了新消息，位置不动', () => {
    userScrollsTo(2000);

    render(page(51, 101));
    settle();

    expect(scroller.scrollTop).toBe(2000);
  });

  test('加载旧消息后保持原位置，途中先到一条新消息也一样', () => {
    userScrollsTo(40);
    expect(onLoadMore).toHaveBeenCalledTimes(1);

    render(page(51, 101));
    settle();
    render(page(1, 101));
    settle();

    expect(scroller.scrollTop).toBe(40 + 50 * 100);
  });

  test('等旧消息时用户又往下翻了，按最新位置还原', () => {
    userScrollsTo(40);
    userScrollsTo(900);

    render(page(1, 100));
    settle();

    expect(scroller.scrollTop).toBe(900 + 50 * 100);
  });

  test('加载失败后，之后的列表变化不套用旧的位置差', () => {
    userScrollsTo(40);
    userScrollsTo(2000);

    render(page(51, 101));
    render(page(52, 101));
    settle();

    expect(scroller.scrollTop).toBe(2000);
  });
});
