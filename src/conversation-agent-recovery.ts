/**
 * Startup-time conversation-agent recovery.
 *
 * Extracted from src/index.ts. Only owns the startup recovery pass and imports
 * config/db/delivery-cursor/host-state/logger/web directly. Everything tied to
 * the main service's runtime is injected via `deps`: `getCommittedCursor`,
 * `clearPersistedIpcDeliveriesForChats`, `rewindNextPullCursorToCommitted`,
 * `queue` and `processAgentConversation`.
 */
import { ASSISTANT_NAME, CONVERSATION_AGENT_ARCHIVE_DAYS } from './config.js';
import {
  archiveInactiveConversationAgents,
  getMessagesSince,
  listActiveConversationAgents,
  storeMessageDirect,
  updateAgentStatus,
} from './db.js';
import { EMPTY_CURSOR, isCursorAfter } from './delivery-cursor.js';
import { getLastAgentTimestamp } from './host-state.js';
import { logger } from './logger.js';
import type { MessageCursor } from './types.js';
import { broadcastAgentStatus, broadcastNewMessage } from './web.js';

/**
 * Minimal enqueue surface recovery needs. Callers must pass the queue object
 * itself (not a detached method) because `enqueueTask` relies on its `this`
 * binding.
 */
export interface ConversationRecoveryQueue {
  enqueueTask(
    chatJid: string,
    taskId: string,
    task: () => Promise<void | boolean>,
  ): boolean;
}

/**
 * Service-owned collaborators injected into each recovery pass. Lifetimes stay
 * with the caller: cursor stores and the queue outlive the pass, while
 * `processAgentConversation` runs later under the queue's own scheduling.
 */
export interface ConversationAgentRecoveryDeps {
  getCommittedCursor(jid: string): MessageCursor | undefined;
  clearPersistedIpcDeliveriesForChats(chatJids: Set<string>): number;
  rewindNextPullCursorToCommitted(jid: string): void;
  queue: ConversationRecoveryQueue;
  processAgentConversation(
    chatJid: string,
    agentId: string,
  ): Promise<void | boolean>;
}

/**
 * Startup recovery for conversation agents.
 * After restart, running conversation agents have dead processes.
 * Reset their status and re-trigger processing if they have pending messages.
 */
export function recoverConversationAgents(
  deps: ConversationAgentRecoveryDeps,
): void {
  // Archive long-inactive sessions first so restart recovery only walks the
  // genuinely live set; production grew this monotonically (51 → 73 in three
  // days) because conversation agents had no inactivity terminal state.
  const archived = archiveInactiveConversationAgents(
    new Date(
      Date.now() - CONVERSATION_AGENT_ARCHIVE_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString(),
  );
  if (archived > 0) {
    logger.info(
      { archived, retentionDays: CONVERSATION_AGENT_ARCHIVE_DAYS },
      'Recovery: archived inactive conversation agents',
    );
  }
  const agents = listActiveConversationAgents();
  if (agents.length === 0) return;

  logger.info(
    { count: agents.length },
    'Recovery: found active conversation agents from previous session',
  );

  for (const agent of agents) {
    try {
      const chatJid = agent.chat_jid;
      const agentId = agent.id;

      // Reset running → idle (process is dead)
      if (agent.status === 'running') {
        updateAgentStatus(agentId, 'idle');
        broadcastAgentStatus(
          chatJid,
          agentId,
          'idle',
          agent.name,
          agent.prompt,
          agent.result_summary ?? undefined,
          agent.kind,
        );
      }

      // Check for pending messages on the virtual JID
      const virtualChatJid = `${chatJid}#agent:${agentId}`;
      const committedCursor = deps.getCommittedCursor(virtualChatJid);
      const pullCursor = getLastAgentTimestamp()[virtualChatJid];
      const pullWasAhead =
        !!pullCursor &&
        (!committedCursor || isCursorAfter(pullCursor, committedCursor));
      if (pullWasAhead) {
        deps.clearPersistedIpcDeliveriesForChats(new Set([virtualChatJid]));
        deps.rewindNextPullCursorToCommitted(virtualChatJid);
        logger.warn(
          {
            virtualChatJid,
            pullCursor,
            committedCursor: committedCursor || EMPTY_CURSOR,
          },
          'Startup recovery rewound conversation-agent IPC delivery',
        );
      }
      const sinceCursor = committedCursor || EMPTY_CURSOR;
      const pending = getMessagesSince(virtualChatJid, sinceCursor);

      if (pending.length > 0) {
        logger.info(
          { agentId, agentName: agent.name, pendingCount: pending.length },
          'Recovery: re-triggering conversation agent with pending messages',
        );

        // Store a system notice so the user sees something in the chat
        const now = new Date().toISOString();
        const noticeId = `system-recover-${agentId}-${Date.now()}`;
        storeMessageDirect(
          noticeId,
          virtualChatJid,
          'system',
          ASSISTANT_NAME,
          '服务已重启，正在恢复上次未完成的任务...',
          now,
          true,
        );
        broadcastNewMessage(virtualChatJid, {
          id: noticeId,
          chat_jid: virtualChatJid,
          sender: 'system',
          sender_name: ASSISTANT_NAME,
          content: '服务已重启，正在恢复上次未完成的任务...',
          timestamp: now,
          is_from_me: true,
          source_jid: virtualChatJid,
        });

        // Enqueue the agent conversation for processing
        const taskId = `agent-recover:${agentId}:${Date.now()}`;
        deps.queue.enqueueTask(virtualChatJid, taskId, async () => {
          return deps.processAgentConversation(chatJid, agentId);
        });
      }
    } catch (err) {
      logger.error(
        { err, agentId: agent.id, groupFolder: agent.group_folder },
        'Recovery: failed to recover conversation agent, skipping',
      );
    }
  }
}
