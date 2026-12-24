/**
 * 从 chat.ts 外移的会话/子 Agent 动作。
 * 无模块级可变状态；对 ./chat 仅允许 type-only import。
 */
import { api } from '../api/client';
import {
  deleteAgentMessageSnapshot,
  loadAgentMessageSnapshot,
  saveAgentMessageSnapshot,
} from '../utils/messageSnapshotCache';
import { showToast } from '../utils/toast';
import type { AgentInfo } from '../types';
import type { ChatState, Message } from './chat';

/** 翻页/轮询游标：时间戳 + 消息主键 (id, chat_jid)。 */
export function cursorParams(
  name: 'before' | 'after',
  message: Message | undefined,
): Record<string, string> {
  return message
    ? {
        [name]: message.timestamp,
        [`${name}Id`]: message.id,
        [`${name}ChatJid`]: message.chat_jid,
      }
    : {};
}

type ChatSet = (
  partial: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>),
) => void;
type ChatGet = () => ChatState;

export interface ChatAgentActionDeps {
  mergeMessages: (existing: Message[], incoming: Message[]) => Message[];
  clearSdkTaskCleanupTimer: (taskId: string) => void;
  clearSdkTaskStaleTimer: (taskId: string) => void;
  removeSdkTaskAliases: (
    aliases: Record<string, string>,
    taskId: string,
  ) => Record<string, string>;
}

/**
 * Sort items by a given ID order. Items not in the order list are appended at the end.
 */
function sortByIdOrder(items: AgentInfo[], orderedIds: string[]): AgentInfo[] {
  const idIndex = new Map(orderedIds.map((id, i) => [id, i]));
  return [...items].sort((a, b) => {
    const ia = idIndex.get(a.id) ?? Infinity;
    const ib = idIndex.get(b.id) ?? Infinity;
    return ia - ib;
  });
}

export function createChatAgentActions(
  set: ChatSet,
  get: ChatGet,
  deps: ChatAgentActionDeps,
): Pick<
  ChatState,
  | 'loadAgents'
  | 'deleteAgentAction'
  | 'setActiveAgentTab'
  | 'reorderConversations'
  | 'createConversation'
  | 'renameConversation'
  | 'loadAgentMessages'
  | 'hydrateAgentMessages'
  | 'sendAgentMessage'
  | 'refreshAgentMessages'
> {
  return {
    // 加载子 Agent 列表
    loadAgents: async (jid, opts) => {
      // Skip network call if agents are already cached.  WebSocket events
      // (agent_status, agent created/deleted) keep the cache fresh after the
      // first load.  Pass { force: true } to bypass (e.g. WS reconnect).
      if (!opts?.force && get().agents[jid]) {
        return;
      }
      try {
        const data = await api.get<{ agents: AgentInfo[] }>(
          `/api/groups/${encodeURIComponent(jid)}/agents`,
        );
        set((s) => {
          const visibleAgents = data.agents.filter(
            (a) =>
              a.kind === 'conversation' ||
              (a.kind === 'spawn' && a.status !== 'completed') ||
              a.status === 'running',
          );
          const runningTasks = data.agents.filter(
            (a) => a.kind === 'task' && a.status === 'running',
          );
          const runningTaskIds = new Set(runningTasks.map((a) => a.id));
          const runningTaskMap = new Map(runningTasks.map((a) => [a.id, a]));

          const nextSdkTasks: ChatState['sdkTasks'] = {};
          for (const [id, task] of Object.entries(s.sdkTasks)) {
            if (task.chatJid !== jid) {
              nextSdkTasks[id] = task;
              continue;
            }
            if (runningTaskIds.has(id)) {
              const agent = runningTaskMap.get(id)!;
              nextSdkTasks[id] = {
                ...task,
                chatJid: jid,
                description: agent.prompt || agent.name,
                status: 'running',
              };
            } else {
              deps.clearSdkTaskCleanupTimer(id);
              deps.clearSdkTaskStaleTimer(id);
            }
          }

          for (const agent of runningTasks) {
            if (!nextSdkTasks[agent.id]) {
              nextSdkTasks[agent.id] = {
                chatJid: jid,
                description: agent.prompt || agent.name,
                status: 'running',
              };
            }
          }

          const nextAgentStreaming = { ...s.agentStreaming };
          for (const [id, task] of Object.entries(s.sdkTasks)) {
            if (task.chatJid === jid && !runningTaskIds.has(id)) {
              delete nextAgentStreaming[id];
            }
          }

          const nextActiveTab = { ...s.activeAgentTab };
          if (nextActiveTab[jid] && !runningTaskIds.has(nextActiveTab[jid]!)) {
            const stillExists = visibleAgents.some(
              (a) => a.id === nextActiveTab[jid],
            );
            if (!stillExists) nextActiveTab[jid] = null;
          }

          const nextSdkTaskAliases: Record<string, string> = {};
          for (const [alias, target] of Object.entries(s.sdkTaskAliases)) {
            const task = nextSdkTasks[target];
            if (!task) continue;
            if (task.chatJid === jid && task.status !== 'running') continue;
            if (alias === target && task.status !== 'running') continue;
            nextSdkTaskAliases[alias] = target;
          }

          // Apply saved conversation order from localStorage (only to conversations)
          let orderedAgents = visibleAgents;
          try {
            const savedOrder = localStorage.getItem(
              `ckqclaw-agent-order-${jid}`,
            );
            if (savedOrder) {
              const ids: string[] = JSON.parse(savedOrder);
              const conversations = visibleAgents.filter(
                (a) => a.kind === 'conversation',
              );
              const others = visibleAgents.filter(
                (a) => a.kind !== 'conversation',
              );
              orderedAgents = [...sortByIdOrder(conversations, ids), ...others];
            }
          } catch {
            /* ignore */
          }

          return {
            agents: { ...s.agents, [jid]: orderedAgents },
            sdkTasks: nextSdkTasks,
            sdkTaskAliases: nextSdkTaskAliases,
            agentStreaming: nextAgentStreaming,
            activeAgentTab: nextActiveTab,
          };
        });
      } catch {
        // Silent fail
      }
    },

    // 删除子 Agent
    deleteAgentAction: async (jid, agentId) => {
      try {
        await api.delete(
          `/api/groups/${encodeURIComponent(jid)}/sessions/${agentId}`,
        );
        void deleteAgentMessageSnapshot(jid, agentId);
        deps.clearSdkTaskCleanupTimer(agentId);
        deps.clearSdkTaskStaleTimer(agentId);
        set((s) => {
          const updated = (s.agents[jid] || []).filter((a) => a.id !== agentId);
          const nextAgentMessages = { ...s.agentMessages };
          delete nextAgentMessages[agentId];
          const nextAgentStreaming = { ...s.agentStreaming };
          delete nextAgentStreaming[agentId];
          const nextAgentWaiting = { ...s.agentWaiting };
          delete nextAgentWaiting[agentId];
          const nextAgentHasMore = { ...s.agentHasMore };
          delete nextAgentHasMore[agentId];
          const nextActiveTab = { ...s.activeAgentTab };
          if (nextActiveTab[jid] === agentId) nextActiveTab[jid] = null;
          const nextSdkTasks = { ...s.sdkTasks };
          delete nextSdkTasks[agentId];
          const nextSdkTaskAliases = deps.removeSdkTaskAliases(
            s.sdkTaskAliases,
            agentId,
          );
          return {
            agents: { ...s.agents, [jid]: updated },
            agentMessages: nextAgentMessages,
            agentStreaming: nextAgentStreaming,
            agentWaiting: nextAgentWaiting,
            agentHasMore: nextAgentHasMore,
            activeAgentTab: nextActiveTab,
            sdkTasks: nextSdkTasks,
            sdkTaskAliases: nextSdkTaskAliases,
          };
        });
        return true;
      } catch (err) {
        set({ error: err instanceof Error ? err.message : '删除会话失败' });
        return false;
      }
    },

    // 切换子 Agent 标签页（在内存中 mirror，URL 是真正的真相源）。
    // 未读目前按 Workspace 聚合；在当前 Workspace 内进入主会话或任一
    // Agent 会话，都视为已经查看该 Workspace。后台 Workspace 的 URL/tab
    // 同步不得清除其未读。
    setActiveAgentTab: (jid, agentId) => {
      set((s) => {
        let nextUnreadReplies = s.unreadReplies;
        if (s.currentGroup === jid && s.unreadReplies[jid]) {
          nextUnreadReplies = { ...s.unreadReplies };
          delete nextUnreadReplies[jid];
        }
        return {
          activeAgentTab: { ...s.activeAgentTab, [jid]: agentId },
          unreadReplies: nextUnreadReplies,
        };
      });
    },

    // -- Conversation agent actions --

    reorderConversations: (jid, orderedIds) => {
      set((s) => {
        const current = s.agents[jid] || [];
        const conversations = current.filter((a) => a.kind === 'conversation');
        const others = current.filter((a) => a.kind !== 'conversation');
        const sorted = [...sortByIdOrder(conversations, orderedIds), ...others];
        return { agents: { ...s.agents, [jid]: sorted } };
      });
      // Persist to localStorage
      try {
        localStorage.setItem(
          `ckqclaw-agent-order-${jid}`,
          JSON.stringify(orderedIds),
        );
      } catch {
        /* ignore */
      }
    },

    createConversation: async (jid, name, description?) => {
      try {
        const data = await api.post<{ session?: AgentInfo; agent?: AgentInfo }>(
          `/api/groups/${encodeURIComponent(jid)}/sessions`,
          { name, description },
        );
        const created = data.session ?? data.agent;
        if (!created) throw new Error('创建会话失败');
        set((s) => {
          const existing = s.agents[jid] || [];
          // WS agent_status broadcast may have already added it
          if (existing.some((a) => a.id === created.id)) return s;
          return { agents: { ...s.agents, [jid]: [...existing, created] } };
        });
        return created;
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    renameConversation: async (jid, agentId, name) => {
      try {
        await api.patch(
          `/api/groups/${encodeURIComponent(jid)}/sessions/${agentId}`,
          { name },
        );
        set((s) => {
          const agents = (s.agents[jid] || []).map((a) =>
            a.id === agentId ? { ...a, name } : a,
          );
          return { agents: { ...s.agents, [jid]: agents } };
        });
        return true;
      } catch {
        return false;
      }
    },

    loadAgentMessages: async (jid, agentId, loadMore = false) => {
      const existing = get().agentMessages[agentId] || [];
      try {
        const params = new URLSearchParams({
          limit: '50',
          agentId,
          ...cursorParams('before', loadMore ? existing[0] : undefined),
        });
        const data = await api.get<{ messages: Message[]; hasMore: boolean }>(
          `/api/groups/${encodeURIComponent(jid)}/messages?${params}`,
        );
        const sorted = [...data.messages].reverse();
        let snapshotMessages = sorted;
        let hasMore = data.hasMore;
        set((s) => {
          const current = s.agentMessages[agentId] || [];
          let nextMessages: Message[];
          if (loadMore) {
            nextMessages = deps.mergeMessages(current, sorted);
          } else {
            // 最新页之外只保留两类：已翻出的更早页（与最新页接得上时），
            // 和请求途中经 WebSocket 到达的消息。其余以服务端为准。
            const start = current.findIndex((m) => m.id === sorted[0]?.id);
            const older = current.slice(0, Math.max(start, 0));
            const arrived = current.filter((m) => !existing.includes(m));
            nextMessages = deps.mergeMessages([...older, ...arrived], sorted);
            if (older.length > 0) {
              hasMore = s.agentHasMore[agentId] ?? data.hasMore;
            }
          }
          snapshotMessages = nextMessages;
          return {
            agentMessages: { ...s.agentMessages, [agentId]: nextMessages },
            agentHasMore: { ...s.agentHasMore, [agentId]: hasMore },
          };
        });
        if (!loadMore && snapshotMessages.length === 0) {
          void deleteAgentMessageSnapshot(jid, agentId);
        } else {
          void saveAgentMessageSnapshot(
            jid,
            agentId,
            snapshotMessages,
            hasMore,
          );
        }
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    },

    hydrateAgentMessages: async (jid, agentId) => {
      // Honor clearHistory's in-flight lock — same contract as loadMessages /
      // refreshMessages / handleWsNewMessage. Without this, snapshot hydrate can
      // race with clearHistory and resurrect just-deleted messages into the
      // agentMessages map.
      if (get().clearing[jid]) return;
      const snapshot = await loadAgentMessageSnapshot(jid, agentId);
      if (!snapshot || snapshot.messages.length === 0) return;
      // Re-check after the async IDB read: clearHistory may have started while
      // we were awaiting.
      if (get().clearing[jid]) return;
      set((s) => {
        const existing = s.agentMessages[agentId] || [];
        const merged = deps.mergeMessages(existing, snapshot.messages);
        return {
          agentMessages: { ...s.agentMessages, [agentId]: merged },
          agentHasMore: {
            ...s.agentHasMore,
            [agentId]: s.agentHasMore[agentId] ?? snapshot.hasMore,
          },
        };
      });
    },

    sendAgentMessage: async (
      jid,
      agentId,
      content,
      attachments?,
      followUpBehavior = 'queue',
    ) => {
      const normalizedAttachments =
        attachments && attachments.length > 0
          ? attachments.map((att) => ({ type: 'image' as const, ...att }))
          : undefined;
      try {
        // Conversation sends use the acknowledged HTTP path, just like the
        // main chat. WebSocket remains the push channel for the stored message
        // and stream events; a successful return now means the server really
        // persisted and classified this message as started/queued/steered.
        const data = await api.post<{
          success: true;
          messageId: string;
          timestamp: string;
          disposition: 'started' | 'queued' | 'steered';
          runId?: string;
        }>('/api/messages', {
          chatJid: jid,
          agentId,
          content,
          attachments: normalizedAttachments,
          followUpBehavior,
        });
        if (data.disposition === 'started' && data.runId) {
          get().handleRunStarted(`${jid}#agent:${agentId}`, data.runId);
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : '服务器未确认消息';
        showToast('发送失败', `${detail}，输入已保留，请稍后重试`);
        return false;
      }
      set((s) => ({
        agentWaiting: { ...s.agentWaiting, [agentId]: true },
      }));
      return true;
    },

    refreshAgentMessages: async (jid, agentId) => {
      const existing = get().agentMessages[agentId] || [];
      try {
        const params = new URLSearchParams({
          limit: '50',
          agentId,
          ...cursorParams('after', existing[existing.length - 1]),
        });

        const data = await api.get<{ messages: Message[] }>(
          `/api/groups/${encodeURIComponent(jid)}/messages?${params}`,
        );

        if (data.messages.length > 0) {
          let snapshotMessages: Message[] | null = null;
          let snapshotHasMore = false;
          set((s) => {
            const merged = deps.mergeMessages(
              s.agentMessages[agentId] || [],
              data.messages,
            );
            snapshotMessages = merged;
            snapshotHasMore = !!s.agentHasMore[agentId];
            const agentReplied = data.messages.some(
              (m) =>
                m.is_from_me &&
                m.sender !== '__system__' &&
                m.source_kind !== 'sdk_send_message',
            );
            const nextAgentStreaming = agentReplied
              ? (() => {
                  const n = { ...s.agentStreaming };
                  delete n[agentId];
                  return n;
                })()
              : s.agentStreaming;

            return {
              agentMessages: { ...s.agentMessages, [agentId]: merged },
              agentWaiting: agentReplied
                ? { ...s.agentWaiting, [agentId]: false }
                : s.agentWaiting,
              agentStreaming: nextAgentStreaming,
            };
          });
          if (snapshotMessages) {
            void saveAgentMessageSnapshot(
              jid,
              agentId,
              snapshotMessages,
              snapshotHasMore,
            );
          }
        }
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  };
}
