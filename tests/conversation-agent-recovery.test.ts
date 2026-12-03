import { beforeEach, describe, expect, test, vi } from 'vitest';

import { CONVERSATION_AGENT_ARCHIVE_DAYS } from '../src/config.js';
import { EMPTY_CURSOR } from '../src/delivery-cursor.js';
import type { MessageCursor, NewMessage, SubAgent } from '../src/types.js';

vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const state = vi.hoisted(() => ({
  lastAgentTimestamp: {} as Record<string, { timestamp: string; id: string }>,
}));

vi.mock('../src/host-state.js', () => ({
  getLastAgentTimestamp: () => state.lastAgentTimestamp,
}));

vi.mock('../src/db.js', () => ({
  archiveInactiveConversationAgents: vi.fn(),
  getMessagesSince: vi.fn(),
  listActiveConversationAgents: vi.fn(),
  storeMessageDirect: vi.fn(),
  updateAgentStatus: vi.fn(),
}));

vi.mock('../src/web.js', () => ({
  broadcastAgentStatus: vi.fn(),
  broadcastNewMessage: vi.fn(),
}));

const db = await import('../src/db.js');
const web = await import('../src/web.js');
const { logger } = await import('../src/logger.js');
const { recoverConversationAgents } =
  await import('../src/conversation-agent-recovery.js');

const COMMITTED: MessageCursor = {
  timestamp: '2026-01-01T00:00:00.000Z',
  id: 'm0',
};

function conversationAgent(
  overrides: Partial<SubAgent> & Pick<SubAgent, 'id' | 'chat_jid'>,
): SubAgent {
  return {
    group_folder: `folder-${overrides.chat_jid}`,
    name: 'Recovered agent',
    prompt: 'prompt',
    status: 'running',
    kind: 'conversation',
    created_by: null,
    created_at: '2026-01-01T00:00:00.000Z',
    completed_at: null,
    result_summary: null,
    last_im_jid: null,
    spawned_from_jid: null,
    ...overrides,
  };
}

function fakeDeps() {
  return {
    getCommittedCursor: vi.fn(
      (_jid: string): MessageCursor | undefined => undefined,
    ),
    clearPersistedIpcDeliveriesForChats: vi.fn((_chatJids: Set<string>) => 0),
    rewindNextPullCursorToCommitted: vi.fn((_jid: string) => {}),
    queue: {
      enqueueTask: vi.fn(
        (
          _chatJid: string,
          _taskId: string,
          _task: () => Promise<void | boolean>,
        ) => true,
      ),
    },
    processAgentConversation: vi.fn(
      async (_chatJid: string, _agentId: string) => {},
    ),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.lastAgentTimestamp = {};
});

describe('conversation agent startup recovery', () => {
  test('running agent with pull-ahead cursor clears IPC, rewinds and re-enqueues', async () => {
    const agent = conversationAgent({ id: 'agent-1', chat_jid: 'web:main' });
    const virtualChatJid = 'web:main#agent:agent-1';
    const pullCursor: MessageCursor = {
      timestamp: '2026-01-01T00:00:10.000Z',
      id: 'm9',
    };
    state.lastAgentTimestamp[virtualChatJid] = pullCursor;

    const deps = fakeDeps();
    deps.getCommittedCursor.mockReturnValue(COMMITTED);
    vi.mocked(db.archiveInactiveConversationAgents).mockReturnValue(0);
    vi.mocked(db.listActiveConversationAgents).mockReturnValue([agent]);
    vi.mocked(db.getMessagesSince).mockReturnValue([
      { id: 'm1' } as NewMessage,
    ]);

    recoverConversationAgents(deps);

    expect(db.updateAgentStatus).toHaveBeenCalledWith('agent-1', 'idle');
    expect(web.broadcastAgentStatus).toHaveBeenCalledWith(
      'web:main',
      'agent-1',
      'idle',
      'Recovered agent',
      'prompt',
      undefined,
      'conversation',
    );
    expect(deps.clearPersistedIpcDeliveriesForChats).toHaveBeenCalledWith(
      new Set([virtualChatJid]),
    );
    expect(deps.rewindNextPullCursorToCommitted).toHaveBeenCalledWith(
      virtualChatJid,
    );
    expect(db.getMessagesSince).toHaveBeenCalledWith(virtualChatJid, COMMITTED);

    expect(db.storeMessageDirect).toHaveBeenCalledWith(
      expect.stringMatching(/^system-recover-agent-1-/),
      virtualChatJid,
      'system',
      expect.any(String),
      expect.any(String),
      expect.any(String),
      true,
    );
    expect(web.broadcastNewMessage).toHaveBeenCalledWith(
      virtualChatJid,
      expect.objectContaining({
        chat_jid: virtualChatJid,
        sender: 'system',
        is_from_me: true,
      }),
    );
    expect(deps.queue.enqueueTask).toHaveBeenCalledWith(
      virtualChatJid,
      expect.stringMatching(/^agent-recover:agent-1:/),
      expect.any(Function),
    );

    const task = deps.queue.enqueueTask.mock.calls[0][2];
    await task();
    expect(deps.processAgentConversation).toHaveBeenCalledWith(
      'web:main',
      'agent-1',
    );
  });

  test('with no active agents only the archive log is emitted', () => {
    const deps = fakeDeps();
    vi.mocked(db.archiveInactiveConversationAgents).mockReturnValue(2);
    vi.mocked(db.listActiveConversationAgents).mockReturnValue([]);

    recoverConversationAgents(deps);

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      {
        archived: 2,
        retentionDays: CONVERSATION_AGENT_ARCHIVE_DAYS,
      },
      'Recovery: archived inactive conversation agents',
    );
    expect(db.updateAgentStatus).not.toHaveBeenCalled();
    expect(web.broadcastAgentStatus).not.toHaveBeenCalled();
    expect(db.storeMessageDirect).not.toHaveBeenCalled();
    expect(web.broadcastNewMessage).not.toHaveBeenCalled();
    expect(deps.queue.enqueueTask).not.toHaveBeenCalled();
    expect(db.getMessagesSince).not.toHaveBeenCalled();
  });

  test('a failing agent is logged and skipped without stopping later agents', () => {
    const failing = conversationAgent({ id: 'bad', chat_jid: 'web:bad' });
    const healthy = conversationAgent({
      id: 'good',
      chat_jid: 'web:good',
      status: 'idle',
    });
    const deps = fakeDeps();
    vi.mocked(db.archiveInactiveConversationAgents).mockReturnValue(0);
    vi.mocked(db.listActiveConversationAgents).mockReturnValue([
      failing,
      healthy,
    ]);
    vi.mocked(db.getMessagesSince).mockImplementation((chatJid) => {
      if (chatJid.startsWith('web:bad')) throw new Error('db read failed');
      return [];
    });

    recoverConversationAgents(deps);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'bad',
        groupFolder: 'folder-web:bad',
      }),
      'Recovery: failed to recover conversation agent, skipping',
    );
    expect(db.getMessagesSince).toHaveBeenCalledWith(
      'web:good#agent:good',
      EMPTY_CURSOR,
    );
  });
});
