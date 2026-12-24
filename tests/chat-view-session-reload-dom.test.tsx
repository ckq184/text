// @vitest-environment happy-dom
// ISSUE-55：进入会话标签时必须向服务端取最新一页，内存里有缓存也要取。

import { afterEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

import type { Message } from '../web/src/stores/chat';

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  draftKey: undefined as string | undefined,
}));

vi.mock('../web/src/api/client', () => ({
  api: { get: mocks.apiGet, post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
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
vi.mock('../web/src/utils/messageSnapshotCache', () => ({
  clearMessageSnapshotCache: vi.fn(),
  deleteAgentMessageSnapshot: vi.fn(),
  deleteGroupMessageSnapshots: vi.fn(),
  loadAgentMessageSnapshot: vi.fn(async () => null),
  saveAgentMessageSnapshot: vi.fn(),
}));
vi.mock('../web/src/components/chat/MessageList', () => ({
  MessageList: ({ messages }: { messages: Message[] }) => (
    <ul data-testid="messages">
      {messages.map((m) => (
        <li key={m.id}>{m.content}</li>
      ))}
    </ul>
  ),
}));
vi.mock('../web/src/components/chat/MessageInput', () => ({
  MessageInput: ({ draftKey }: { draftKey?: string }) => {
    mocks.draftKey = draftKey;
    return null;
  },
}));
vi.mock('../web/src/components/chat/FilePanel', () => ({
  FilePanel: () => null,
}));
vi.mock('../web/src/components/chat/ContainerEnvPanel', () => ({
  ContainerEnvPanel: () => null,
}));
vi.mock('../web/src/components/chat/ImBindingDialog', () => ({
  ImBindingDialog: () => null,
}));
vi.mock('../web/src/components/chat/SessionSidebar', () => ({
  SessionSidebar: () => null,
}));
vi.mock('../web/src/components/chat/WorkspaceInteractionModeDialog', () => ({
  WorkspaceInteractionModeDialog: () => null,
}));

const { useChatStore } = await import('../web/src/stores/chat');
const { ChatView } = await import('../web/src/components/chat/ChatView');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const jid = 'web:main';
const agentId = 'agent-1';
const message = (id: string, minute: number, isFromMe = false): Message => ({
  id,
  chat_jid: `${jid}#agent:${agentId}`,
  sender: isFromMe ? 'ckqclaw-agent' : 'user',
  sender_name: id,
  content: id,
  timestamp: `2026-01-02T10:${String(minute).padStart(2, '0')}:00.000Z`,
  is_from_me: isFromMe,
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function openSession(server: Message[]): Promise<string[]> {
  const agent = {
    id: agentId,
    name: '会话一',
    kind: 'conversation',
    status: 'idle',
    created_at: '2026-01-01T00:00:00.000Z',
  };
  mocks.apiGet.mockImplementation(async (path: string) => {
    if (path.includes('/messages?')) {
      return { messages: [...server].reverse(), hasMore: false };
    }
    if (path.endsWith('/agents')) return { agents: [agent] };
    return { accounts: [], groups: [] };
  });
  useChatStore.setState({
    groups: { [jid]: { name: 'main', folder: 'main' } } as never,
    agents: { [jid]: [agent] } as never,
    messages: { [jid]: [] },
  });
  const router = createMemoryRouter(
    [{ path: '/chat', element: <ChatView groupJid={jid} /> }],
    { initialEntries: [`/chat?agent=${agentId}`] },
  );
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => {
    root!.render(<RouterProvider router={router} />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return [...container.querySelectorAll('[data-testid="messages"] li')].map(
    (li) => li.textContent ?? '',
  );
}

describe('ISSUE-55 打开会话标签', () => {
  test('缓存过的会话：离开期间到的回答要显示', async () => {
    const question = message('提问', 0);
    useChatStore.setState({ agentMessages: { [agentId]: [question] } });

    expect(await openSession([question, message('回答', 1, true)])).toEqual([
      '提问',
      '回答',
    ]);
  });

  test('没打开过的会话先收到实时消息：打开后历史仍在', async () => {
    const live = message('实时消息', 2);
    useChatStore.setState({ agentMessages: {}, agentHasMore: {} });
    useChatStore.getState().handleWsNewMessage(jid, live, agentId);

    expect(await openSession([message('历史', 0), live])).toEqual([
      '历史',
      '实时消息',
    ]);
  });
});

describe('ISSUE-89 会话标签的输入框', () => {
  test('用自己的草稿，不和主对话共用', async () => {
    await openSession([]);
    expect(mocks.draftKey).toBe(`${jid}#agent:${agentId}`);
  });
});
