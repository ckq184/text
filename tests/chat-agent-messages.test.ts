import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '../web/src/stores/chat';

const {
  apiGetMock,
  apiPostMock,
  apiPatchMock,
  apiDeleteMock,
  deleteAgentMessageSnapshotMock,
  deleteGroupMessageSnapshotsMock,
  loadAgentMessageSnapshotMock,
  saveAgentMessageSnapshotMock,
  notifyIfHiddenMock,
  showNotificationPromptToastMock,
} = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
  apiPatchMock: vi.fn(),
  apiDeleteMock: vi.fn(),
  deleteAgentMessageSnapshotMock: vi.fn(),
  deleteGroupMessageSnapshotsMock: vi.fn(),
  loadAgentMessageSnapshotMock: vi.fn(),
  saveAgentMessageSnapshotMock: vi.fn(),
  notifyIfHiddenMock: vi.fn(),
  showNotificationPromptToastMock: vi.fn(),
}));

vi.mock('../web/src/api/client', () => ({
  api: {
    get: apiGetMock,
    post: apiPostMock,
    patch: apiPatchMock,
    delete: apiDeleteMock,
  },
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

vi.mock('../web/src/stores/files', () => ({
  useFileStore: {
    getState: () => ({
      loadFiles: vi.fn(),
    }),
  },
}));

vi.mock('../web/src/stores/auth', () => ({
  useAuthStore: {
    getState: () => ({
      user: null,
    }),
  },
}));

vi.mock('../web/src/utils/toast', () => ({
  showToast: vi.fn(),
  notifyIfHidden: notifyIfHiddenMock,
  showNotificationPromptToast: showNotificationPromptToastMock,
}));

vi.mock('../web/src/utils/messageSnapshotCache', () => ({
  deleteAgentMessageSnapshot: deleteAgentMessageSnapshotMock,
  deleteGroupMessageSnapshots: deleteGroupMessageSnapshotsMock,
  loadAgentMessageSnapshot: loadAgentMessageSnapshotMock,
  saveAgentMessageSnapshot: saveAgentMessageSnapshotMock,
}));

const { shouldRecoverStaleWaiting, useChatStore } =
  await import('../web/src/stores/chat');
const initialState = useChatStore.getState();

function message(id: string, timestamp: string): Message {
  return {
    id,
    chat_jid: 'web:main#agent:agent-1',
    sender: 'user',
    sender_name: 'User',
    content: id,
    timestamp,
    is_from_me: false,
  };
}

function resetChatStore(): void {
  useChatStore.setState(
    {
      ...initialState,
      groups: {},
      currentGroup: null,
      messages: {},
      waiting: {},
      activeRuns: {},
      hasMore: {},
      loading: false,
      error: null,
      streaming: {},
      thinkingCache: {},
      thinkingDurationCache: {},
      pendingThinking: {},
      pendingThinkingDuration: {},
      clearing: {},
      agents: {},
      agentStreaming: {},
      activeAgentTab: {},
      sdkTasks: {},
      sdkTaskAliases: {},
      agentMessages: {},
      agentWaiting: {},
      agentHasMore: {},
      drafts: {},
      unreadReplies: {},
    },
    true,
  );
}

describe('deleteMessage', () => {
  it('ISSUE-47: removes a sub-session message from the list on screen', async () => {
    resetChatStore();
    const kept = message('kept', '2026-01-02T10:00:00.000Z');
    const gone = message('gone', '2026-01-02T11:00:00.000Z');
    useChatStore.setState({ agentMessages: { 'agent-1': [kept, gone] } });
    apiDeleteMock.mockResolvedValueOnce({ success: true });

    expect(
      await useChatStore.getState().deleteMessage(gone.chat_jid, gone.id),
    ).toBe(true);
    expect(useChatStore.getState().agentMessages['agent-1']).toEqual([kept]);
    expect(useChatStore.getState().messages).toEqual({});
  });
});

describe('loadAgentMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiGetMock.mockReset();
    saveAgentMessageSnapshotMock.mockResolvedValue(undefined);
    deleteAgentMessageSnapshotMock.mockResolvedValue(undefined);
    loadAgentMessageSnapshotMock.mockResolvedValue(null);
    resetChatStore();
  });

  it('replaces hydrated agent messages with the server latest page on first-page calibration', async () => {
    const jid = 'web:main';
    const agentId = 'agent-1';
    const staleHydrated = message('stale-snapshot', '2026-01-02T09:30:00.000Z');
    const serverOlder = message('server-older', '2026-01-02T10:00:00.000Z');
    const serverLatest = message('server-latest', '2026-01-02T11:00:00.000Z');

    useChatStore.setState({
      agentMessages: { [agentId]: [staleHydrated] },
      agentHasMore: { [agentId]: true },
    });
    apiGetMock.mockResolvedValueOnce({
      messages: [serverLatest, serverOlder],
      hasMore: false,
    });

    await useChatStore.getState().loadAgentMessages(jid, agentId);

    expect(useChatStore.getState().agentMessages[agentId]).toEqual([
      serverOlder,
      serverLatest,
    ]);
    expect(saveAgentMessageSnapshotMock).toHaveBeenCalledWith(
      jid,
      agentId,
      [serverOlder, serverLatest],
      false,
    );
    expect(deleteAgentMessageSnapshotMock).not.toHaveBeenCalled();
  });

  it('merges older pages only when loading more', async () => {
    const jid = 'web:main';
    const agentId = 'agent-1';
    const currentOlder = message('current-older', '2026-01-02T10:00:00.000Z');
    const currentLatest = message('current-latest', '2026-01-02T11:00:00.000Z');
    const oldOldest = message('old-oldest', '2026-01-02T08:00:00.000Z');
    const oldNewest = message('old-newest', '2026-01-02T09:00:00.000Z');

    useChatStore.setState({
      agentMessages: { [agentId]: [currentOlder, currentLatest] },
      agentHasMore: { [agentId]: true },
    });
    apiGetMock.mockResolvedValueOnce({
      messages: [oldNewest, oldOldest],
      hasMore: false,
    });

    await useChatStore.getState().loadAgentMessages(jid, agentId, true);

    expect(useChatStore.getState().agentMessages[agentId]).toEqual([
      oldOldest,
      oldNewest,
      currentOlder,
      currentLatest,
    ]);
    const calledPath = apiGetMock.mock.calls[0]?.[0] as string;
    const calledUrl = new URL(calledPath, 'http://localhost');
    expect(calledUrl.searchParams.get('before')).toBe(currentOlder.timestamp);
    expect(calledUrl.searchParams.get('beforeId')).toBe(currentOlder.id);
    expect(calledUrl.searchParams.get('beforeChatJid')).toBe(
      currentOlder.chat_jid,
    );
    expect(calledUrl.searchParams.get('agentId')).toBe(agentId);
    expect(saveAgentMessageSnapshotMock).toHaveBeenCalledWith(
      jid,
      agentId,
      [oldOldest, oldNewest, currentOlder, currentLatest],
      false,
    );
  });

  it('clears hydrated messages and deletes the snapshot when the server latest page is empty', async () => {
    const jid = 'web:main';
    const agentId = 'agent-1';
    const staleHydrated = message(
      'deleted-stale-snapshot',
      '2026-01-02T09:30:00.000Z',
    );

    useChatStore.setState({
      agentMessages: { [agentId]: [staleHydrated] },
      agentHasMore: { [agentId]: true },
    });
    apiGetMock.mockResolvedValueOnce({
      messages: [],
      hasMore: false,
    });

    await useChatStore.getState().loadAgentMessages(jid, agentId);

    expect(useChatStore.getState().agentMessages[agentId]).toEqual([]);
    expect(useChatStore.getState().agentHasMore[agentId]).toBe(false);
    expect(saveAgentMessageSnapshotMock).not.toHaveBeenCalled();
    expect(deleteAgentMessageSnapshotMock).toHaveBeenCalledWith(jid, agentId);
  });
});

describe('ISSUE-55 重新取最新一页', () => {
  const jid = 'web:main';
  const agentId = 'agent-1';
  const at = (id: string, hour: number) =>
    message(id, `2026-01-02T${String(hour).padStart(2, '0')}:00:00.000Z`);
  const ids = () =>
    useChatStore.getState().agentMessages[agentId].map((m) => m.id);

  beforeEach(() => {
    vi.clearAllMocks();
    apiGetMock.mockReset();
    saveAgentMessageSnapshotMock.mockResolvedValue(undefined);
    resetChatStore();
  });

  it('保留已经翻出的旧消息和它的 hasMore', async () => {
    useChatStore.setState({
      agentMessages: { [agentId]: [at('older', 8), at('question', 10)] },
      agentHasMore: { [agentId]: false },
    });
    apiGetMock.mockResolvedValueOnce({
      messages: [at('answer', 11), at('question', 10)],
      hasMore: true,
    });

    await useChatStore.getState().loadAgentMessages(jid, agentId);

    expect(ids()).toEqual(['older', 'question', 'answer']);
    expect(useChatStore.getState().agentHasMore[agentId]).toBe(false);
  });

  it('保留请求途中经 WebSocket 到达的消息', async () => {
    useChatStore.setState({
      agentMessages: { [agentId]: [at('question', 10)] },
    });
    apiGetMock.mockImplementationOnce(async () => {
      useChatStore
        .getState()
        .handleWsNewMessage(jid, at('arrived', 12), agentId);
      return { messages: [at('question', 10)], hasMore: false };
    });

    await useChatStore.getState().loadAgentMessages(jid, agentId);

    expect(ids()).toEqual(['question', 'arrived']);
  });
});

describe('message cursors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiGetMock.mockReset();
    saveAgentMessageSnapshotMock.mockResolvedValue(undefined);
    resetChatStore();
  });

  const jid = 'web:main';
  const ts = '2026-01-02T10:00:00.000Z';
  const rows = (chatJid: string) =>
    ['B', 'a'].map((id) => ({ ...message(id, ts), chat_jid: chatJid }));
  const sentParams = () =>
    new URL(apiGetMock.mock.calls[0][0] as string, 'http://localhost')
      .searchParams;

  it('sends the server-order oldest message when loading more', async () => {
    // 服务端按二进制序（'B' < 'a'），前端排序必须一致，否则游标取错行。
    useChatStore.setState({ messages: { [jid]: rows(jid).reverse() } });
    apiGetMock.mockResolvedValue({ messages: rows(jid), hasMore: false });
    await useChatStore.getState().loadMessages(jid);
    apiGetMock.mockClear();

    await useChatStore.getState().loadMessages(jid, true);

    expect(sentParams().get('before')).toBe(ts);
    expect(sentParams().get('beforeId')).toBe('B');
    expect(sentParams().get('beforeChatJid')).toBe(jid);
  });

  it('sends afterId when polling the main conversation', async () => {
    useChatStore.setState({ messages: { [jid]: rows(jid) } });
    apiGetMock.mockResolvedValue({ messages: [] });

    await useChatStore.getState().refreshMessages(jid);

    expect(sentParams().get('after')).toBe(ts);
    expect(sentParams().get('afterId')).toBe('a');
    expect(sentParams().get('afterChatJid')).toBe(jid);
  });

  it('sends afterId when polling an agent conversation', async () => {
    const virtualJid = `${jid}#agent:agent-1`;
    useChatStore.setState({
      agentMessages: { 'agent-1': rows(virtualJid) },
    });
    apiGetMock.mockResolvedValue({ messages: [] });

    await useChatStore.getState().refreshAgentMessages(jid, 'agent-1');

    expect(sentParams().get('after')).toBe(ts);
    expect(sentParams().get('afterId')).toBe('a');
    expect(sentParams().get('afterChatJid')).toBe(virtualJid);
  });
});

describe('conversation Agent usage events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveAgentMessageSnapshotMock.mockResolvedValue(undefined);
    resetChatStore();
  });

  it('patches the completed Agent reply even after streaming was cleared', async () => {
    const jid = 'web:main';
    const agentId = 'agent-1';
    const turnId = 'turn-workflow-1';
    const finalReply: Message = {
      id: 'reply-workflow-1',
      chat_jid: `${jid}#agent:${agentId}`,
      sender: 'ckqclaw-agent',
      sender_name: 'CKQClaw',
      content: '13×17=221，19×23=437。',
      timestamp: '2026-07-21T15:22:58.000Z',
      is_from_me: true,
      turn_id: turnId,
      source_kind: 'sdk_final',
    };

    useChatStore.setState({
      agentMessages: { [agentId]: [finalReply] },
      agentHasMore: { [agentId]: false },
      agentStreaming: {},
      agentWaiting: { [agentId]: false },
      activeRuns: {
        [`${jid}#agent:${agentId}`]: {
          chatJid: `${jid}#agent:${agentId}`,
          runId: 'run-workflow-1',
          startedAt: '2026-07-21T15:22:00.000Z',
          phase: 'running',
        },
      },
    });

    useChatStore.getState().handleStreamEvent(
      jid,
      {
        eventType: 'usage',
        turnId,
        usage: {
          inputTokens: 74_924,
          outputTokens: 583,
          cacheReadInputTokens: 147_008,
          cacheCreationInputTokens: 0,
          reasoningTokens: 0,
          costUSD: 0,
          durationMs: 72_776,
          numTurns: 3,
        },
      },
      agentId,
      'run-workflow-1',
    );

    const updated = useChatStore.getState().agentMessages[agentId][0];
    expect(JSON.parse(updated.token_usage ?? '{}')).toEqual({
      durationMs: 72_776,
      numTurns: 3,
    });
    await Promise.resolve();
    expect(saveAgentMessageSnapshotMock).toHaveBeenCalledWith(
      jid,
      agentId,
      [expect.objectContaining({ id: finalReply.id })],
      false,
    );
  });

  it('main conversation writes only duration and turns to token_usage', () => {
    const jid = 'web:main';
    const turnId = 'turn-main-1';
    const finalReply: Message = {
      id: 'reply-main-1',
      chat_jid: jid,
      sender: 'ckqclaw-agent',
      sender_name: 'CKQClaw',
      content: 'done',
      timestamp: '2026-07-21T15:22:58.000Z',
      is_from_me: true,
      turn_id: turnId,
      source_kind: 'sdk_final',
    };

    useChatStore.setState({
      messages: { [jid]: [finalReply] },
      activeRuns: {
        [jid]: {
          chatJid: jid,
          runId: 'run-main-1',
          startedAt: '2026-07-21T15:22:00.000Z',
          phase: 'running',
        },
      },
      streaming: {},
      waiting: { [jid]: false },
    });

    useChatStore.getState().handleStreamEvent(
      jid,
      {
        eventType: 'usage',
        turnId,
        usage: {
          inputTokens: 74_924,
          outputTokens: 583,
          cacheReadInputTokens: 147_008,
          cacheCreationInputTokens: 0,
          reasoningTokens: 0,
          costUSD: 0,
          durationMs: 72_776,
          numTurns: 3,
        },
      },
      undefined,
      'run-main-1',
    );

    const updated = useChatStore.getState().messages[jid][0];
    expect(JSON.parse(updated.token_usage ?? '{}')).toEqual({
      durationMs: 72_776,
      numTurns: 3,
    });
  });
});

describe('exact Web run state sequences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetChatStore();
  });

  it('replaces A streaming with B snapshot after reconnect', () => {
    const jid = 'web:reconnect';
    useChatStore.setState({
      activeRuns: {
        [jid]: {
          chatJid: jid,
          runId: 'run-a',
          startedAt: '2026-07-25T00:00:00.000Z',
          phase: 'running',
        },
      },
      waiting: { [jid]: true },
      streaming: {
        [jid]: {
          partialText: 'A stale partial',
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          activeHook: null,
          systemStatus: null,
          recentEvents: [],
          traceEvents: [],
          taskStates: {},
        },
      },
    });

    useChatStore.getState().handleActiveRunSnapshot([
      {
        chatJid: jid,
        runId: 'run-b',
        startedAt: '2026-07-25T00:01:00.000Z',
        phase: 'running',
      },
    ]);
    expect(useChatStore.getState().streaming[jid]).toBeUndefined();
    expect(useChatStore.getState().activeRuns[jid]?.runId).toBe('run-b');

    useChatStore.getState().handleStreamSnapshot(
      jid,
      {
        partialText: 'B canonical partial',
        activeTools: [],
        recentEvents: [],
        systemStatus: null,
      },
      undefined,
      'run-b',
    );

    expect(useChatStore.getState().streaming[jid]?.partialText).toBe(
      'B canonical partial',
    );
  });

  it('does not restore waiting for proactive sdk_send_message on a warm idle runner', async () => {
    const jid = 'web:proactive-idle';
    const proactiveUtterance: Message = {
      id: 'utterance-1',
      chat_jid: jid,
      sender: 'ckqclaw-agent',
      sender_name: 'CKQClaw',
      content: '我先告诉你当前进度。',
      timestamp: '2026-07-25T00:00:00.000Z',
      is_from_me: true,
      source_kind: 'sdk_send_message',
    };
    useChatStore.setState({
      messages: { [jid]: [proactiveUtterance] },
      waiting: { [jid]: true },
      streaming: {
        [jid]: {
          partialText: 'stale',
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          activeHook: null,
          systemStatus: null,
          recentEvents: [],
          traceEvents: [],
          taskStates: {},
        },
      },
    });
    apiGetMock.mockImplementation(async (path: string) => {
      if (path === '/api/status') {
        return {
          groups: [
            {
              jid,
              active: true,
              pendingMessages: false,
              queryInFlight: false,
              queryId: null,
            },
          ],
        };
      }
      return { messages: [] };
    });

    await useChatStore.getState().restoreActiveState();

    expect(useChatStore.getState().waiting[jid]).toBeUndefined();
    expect(useChatStore.getState().streaming[jid]).toBeUndefined();
  });

  it('never stale-recovers an exact active run', () => {
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 10 * 60_000,
        hasStreamData: false,
        hasActiveRun: true,
      }),
    ).toBe(false);
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 10 * 60_000,
        hasStreamData: true,
        hasActiveRun: true,
      }),
    ).toBe(false);
  });

  it('stale-recovers only an orphaned waiting state after its grace period', () => {
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 60_000,
        hasStreamData: false,
        hasActiveRun: false,
      }),
    ).toBe(false);
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 60_001,
        hasStreamData: false,
        hasActiveRun: false,
      }),
    ).toBe(true);
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 180_000,
        hasStreamData: true,
        hasActiveRun: false,
      }),
    ).toBe(false);
    expect(
      shouldRecoverStaleWaiting({
        elapsedMs: 180_001,
        hasStreamData: true,
        hasActiveRun: false,
      }),
    ).toBe(true);
  });

  it('treats each proactive utterance as unread without finalizing its active run', () => {
    const jid = 'web:proactive-live';
    const runId = 'run-proactive-live';
    const utterance = {
      id: 'utterance-live-1',
      chat_jid: jid,
      sender: 'ckqclaw-agent',
      sender_name: 'CKQClaw',
      content: '官方资料已经查完，我还在核对第三方实测。',
      timestamp: '2026-07-25T00:00:30.000Z',
      is_from_me: true,
      source_kind: 'sdk_send_message',
    };
    useChatStore.setState({
      currentGroup: 'web:other',
      groups: {
        [jid]: {
          name: '主动调研',
          folder: 'proactive-live',
          added_at: '2026-07-25T00:00:00.000Z',
          interaction_mode: 'proactive',
        },
      },
      activeRuns: {
        [jid]: {
          chatJid: jid,
          runId,
          startedAt: '2026-07-25T00:00:00.000Z',
          phase: 'running',
        },
      },
      waiting: { [jid]: true },
      streaming: {
        [jid]: {
          partialText: '',
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          activeHook: null,
          systemStatus: 'requesting',
          recentEvents: [],
          traceEvents: [],
          taskStates: {},
        },
      },
    });

    useChatStore.getState().handleWsNewMessage(jid, utterance);

    let state = useChatStore.getState();
    expect(state.messages[jid]).toEqual([
      expect.objectContaining({ id: utterance.id }),
    ]);
    expect(state.unreadReplies[jid]).toBe(1);
    expect(state.waiting[jid]).toBe(true);
    expect(state.streaming[jid]?.systemStatus).toBe('requesting');
    expect(notifyIfHiddenMock).toHaveBeenCalledWith(
      '主动调研',
      utterance.content,
    );
    expect(showNotificationPromptToastMock).not.toHaveBeenCalled();

    // A duplicate WebSocket frame must not create another unread/notification.
    useChatStore.getState().handleWsNewMessage(jid, utterance);
    state = useChatStore.getState();
    expect(state.unreadReplies[jid]).toBe(1);
    expect(notifyIfHiddenMock).toHaveBeenCalledTimes(1);

    useChatStore.getState().handleRunFinished(jid, runId);
    state = useChatStore.getState();
    expect(state.waiting[jid]).toBe(false);
    expect(state.streaming[jid]).toBeUndefined();
  });

  it('marks a proactive conversation message unread outside its active tab', () => {
    const jid = 'web:main';
    const agentId = 'agent-proactive';
    useChatStore.setState({
      currentGroup: jid,
      activeAgentTab: { [jid]: null },
      agentWaiting: { [agentId]: true },
      agents: {
        [jid]: [
          {
            id: agentId,
            name: '主动调研',
            prompt: '',
            status: 'running',
            kind: 'conversation',
            created_at: '2026-07-25T00:00:00.000Z',
            latest_message: null,
          },
        ],
      },
    });

    useChatStore.getState().handleWsNewMessage(
      jid,
      {
        id: 'agent-utterance-1',
        chat_jid: `${jid}#agent:${agentId}`,
        sender: 'ckqclaw-agent',
        sender_name: 'CKQClaw',
        content: '我先给你一个阶段结论。',
        timestamp: '2026-07-25T00:00:30.000Z',
        is_from_me: true,
        source_kind: 'sdk_send_message',
      },
      agentId,
    );

    let state = useChatStore.getState();
    expect(state.unreadReplies[jid]).toBe(1);
    expect(state.agentWaiting[agentId]).toBe(true);
    expect(state.agents[jid][0]).toMatchObject({
      last_active_at: '2026-07-25T00:00:30.000Z',
      latest_message: {
        content: '我先给你一个阶段结论。',
        timestamp: '2026-07-25T00:00:30.000Z',
      },
    });
    expect(notifyIfHiddenMock).toHaveBeenCalledTimes(1);
    expect(showNotificationPromptToastMock).not.toHaveBeenCalled();

    // unreadReplies is Workspace-scoped today, so entering this Agent
    // conversation marks the current Workspace as read.
    useChatStore.getState().setActiveAgentTab(jid, agentId);
    state = useChatStore.getState();
    expect(state.activeAgentTab[jid]).toBe(agentId);
    expect(state.unreadReplies[jid]).toBeUndefined();

    useChatStore.setState({ unreadReplies: { [jid]: 1 } });
    useChatStore.getState().setActiveAgentTab(jid, null);
    state = useChatStore.getState();
    expect(state.activeAgentTab[jid]).toBeNull();
    expect(state.unreadReplies[jid]).toBeUndefined();
  });

  it('does not clear unread when mirroring a background workspace tab', () => {
    const visibleJid = 'web:visible';
    const backgroundJid = 'web:background';
    useChatStore.setState({
      currentGroup: visibleJid,
      unreadReplies: { [backgroundJid]: 2 },
    });

    useChatStore
      .getState()
      .setActiveAgentTab(backgroundJid, 'agent-background');

    const state = useChatStore.getState();
    expect(state.activeAgentTab[backgroundJid]).toBe('agent-background');
    expect(state.unreadReplies[backgroundJid]).toBe(2);
  });
});
