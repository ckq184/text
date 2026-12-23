import { create } from 'zustand';
import { api } from '../api/client';
import { useFileStore } from './files';
import { useAuthStore } from './auth';
import { showToast } from '../utils/toast';
import { deleteGroupMessageSnapshots } from '../utils/messageSnapshotCache';
import type {
  GroupInfo,
  AgentInfo,
  AvailableImGroup,
  CreateWorkspaceOptions,
  InteractionMode,
  WorkspaceDeleteImpact,
} from '../types';
import {
  applyFollowUpTransition,
  compareMessagesByCursor,
} from '../lib/message-timeline';
import {
  normalizeGroupInteractionMode,
  normalizeInteractionMode,
} from '../lib/interaction-mode';
import { useGroupsStore } from './groups';
import { hasExactQueryAttempt, type ClientActiveRuns } from './run-lifecycle';
import { extractErrorMessage } from '../utils/error';
import { createChatAgentActions, cursorParams } from './chat-agents';
import {
  cancelPendingDelta,
  clearSdkTaskCleanupTimer,
  clearSdkTaskStaleTimer,
  clearStreamingFromSession,
  createChatStreamActions,
} from './chat-stream';

export type { GroupInfo, AgentInfo };

export interface Message {
  id: string;
  chat_jid: string;
  source_jid?: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  is_from_me: boolean;
  attachments?: string;
  token_usage?: string;
  turn_id?: string | null;
  session_id?: string | null;
  source_kind?:
    | 'sdk_final'
    | 'sdk_send_message'
    | 'scheduled_task_result'
    | 'interrupt_partial'
    | 'legacy'
    | null;
  finalization_reason?:
    | 'completed'
    | 'delivery_uncertain'
    | 'interrupted'
    | 'error'
    | null;
  delivery_mode?: FollowUpMode | null;
  delivery_status?: 'queued' | 'promoting' | 'released' | 'cancelled' | null;
  delivery_run_id?: string | null;
  delivery_updated_at?: string | null;
}

export type FollowUpMode = 'queue' | 'steer';

export type FollowUpQueueAction =
  | 'steer'
  | 'cancel'
  | 'edit'
  | 'move_up'
  | 'move_down';

export interface QueuedFollowUp {
  id: string;
  chat_jid: string;
  source_jid?: string;
  sender: string;
  sender_name: string;
  content: string;
  timestamp: string;
  attachments?: string;
  delivery_mode: FollowUpMode;
  delivery_status: 'queued' | 'promoting';
  delivery_run_id?: string | null;
  delivery_priority: number;
}

export interface FollowUpTransition {
  id: string;
  delivery_status: 'released' | 'cancelled';
  delivery_run_id?: string | null;
  delivery_updated_at: string;
}

// Streaming event types (canonical source: shared/stream-event.ts)
import type { StreamEventType, StreamEvent } from '../stream-event.types';
export type { StreamEventType, StreamEvent };

export interface StreamingTimelineEvent {
  id: string;
  timestamp: number;
  text: string;
  kind: 'tool' | 'skill' | 'status' | 'task' | 'memory' | 'debug' | 'context';
}

export interface StreamingTraceEvent {
  id: string;
  timestamp: number;
  kind: StreamingTimelineEvent['kind'];
  scope?: StreamEvent['agentScope'];
  title: string;
  summary?: string;
  detail?: string;
  taskId?: string;
  toolUseId?: string;
  parentToolUseId?: string | null;
  displayLevel?: StreamEvent['displayLevel'];
}

export interface StreamingTaskRuntimeState {
  id: string;
  title: string;
  status: 'running' | 'completed' | 'error' | 'backgrounded';
  subagentType?: string;
  latestSummary?: string;
  thinkingTail: string;
  textTail: string;
  activeTools: StreamingState['activeTools'];
  recentTools: StreamingTimelineEvent[];
  updatedAt: number;
}

/** Shape of the snapshot payload pushed from the backend on WS reconnect (stream_snapshot). */
export interface StreamSnapshotData {
  partialText: string;
  thinkingText?: string;
  activeTools: Array<{
    toolName: string;
    toolUseId: string;
    startTime: number;
    toolInputSummary?: string;
    parentToolUseId?: string | null;
  }>;
  recentEvents: Array<{
    id: string;
    timestamp: number;
    text: string;
    kind: StreamingTimelineEvent['kind'];
  }>;
  traceEvents?: StreamingTraceEvent[];
  taskStates?: Record<string, StreamingTaskRuntimeState>;
  systemStatus: string | null;
  isThinking?: boolean;
  turnId?: string;
}

export interface ActiveRunSnapshotData {
  chatJid: string;
  runId: string;
  startedAt: string;
  phase: 'preparing' | 'running';
}

export interface StreamingState {
  turnId?: string;
  sessionId?: string;
  partialText: string;
  thinkingText: string;
  isThinking: boolean;
  /** Wall-clock ms of the first thinking_delta in the current thinking burst. */
  thinkingStartedAt?: number;
  /** Captured at the transition isThinking: true → false. Used to render "已思考 Xs". */
  thinkingDurationMs?: number;
  activeTools: Array<{
    toolName: string;
    toolUseId: string;
    startTime: number;
    parentToolUseId?: string | null;
    skillName?: string;
    toolInputSummary?: string;
    toolInput?: Record<string, unknown>;
  }>;
  systemStatus: string | null;
  recentEvents: StreamingTimelineEvent[];
  traceEvents: StreamingTraceEvent[];
  taskStates: Record<string, StreamingTaskRuntimeState>;
  interrupted?: boolean;
}

function mergeMessagesChronologically(
  existing: Message[],
  incoming: Message[],
): Message[] {
  const byId = new Map<string, Message>();
  for (const m of existing) byId.set(m.id, m);
  // Incoming messages are authoritative, but preserve reference if content unchanged
  for (const m of incoming) {
    const old = byId.get(m.id);
    if (
      !old ||
      old.content !== m.content ||
      old.timestamp !== m.timestamp ||
      old.token_usage !== m.token_usage ||
      old.turn_id !== m.turn_id ||
      old.session_id !== m.session_id ||
      old.source_kind !== m.source_kind ||
      old.finalization_reason !== m.finalization_reason ||
      old.delivery_mode !== m.delivery_mode ||
      old.delivery_status !== m.delivery_status ||
      old.delivery_run_id !== m.delivery_run_id ||
      old.delivery_updated_at !== m.delivery_updated_at
    ) {
      byId.set(m.id, m);
    }
  }
  const result = Array.from(byId.values()).sort(compareMessagesByCursor);
  // Defensive: log when message count unexpectedly decreases
  if (result.length < existing.length) {
    const missingIds = existing.filter((m) => !byId.has(m.id)).map((m) => m.id);
    console.warn('[mergeMessages] Message count decreased!', {
      before: existing.length,
      after: result.length,
      incoming: incoming.length,
      missingIds,
    });
  }
  return result;
}

const MAX_THINKING_CACHE_SIZE = 500;
const loadMessagesInFlight = new Map<string, Promise<void>>();

/** Evict oldest entries when cache exceeds capacity (relies on insertion order) */
function capThinkingCache<V>(cache: Record<string, V>): Record<string, V> {
  const keys = Object.keys(cache);
  if (keys.length <= MAX_THINKING_CACHE_SIZE) return cache;
  const keep = keys.slice(keys.length - MAX_THINKING_CACHE_SIZE);
  const next: Record<string, V> = {};
  for (const k of keep) next[k] = cache[k];
  return next;
}

function retainThinkingCacheForMessages<V>(
  messagesByGroup: Record<string, Message[]>,
  cache: Record<string, V>,
): Record<string, V> {
  const aliveMessageIds = new Set<string>();
  for (const messages of Object.values(messagesByGroup)) {
    for (const m of messages) aliveMessageIds.add(m.id);
  }

  const next: Record<string, V> = {};
  for (const [messageId, content] of Object.entries(cache)) {
    if (aliveMessageIds.has(messageId)) next[messageId] = content;
  }
  return capThinkingCache(next);
}

export interface ChatState {
  groups: Record<string, GroupInfo>;
  adminHostOnlyMode: boolean;
  currentGroup: string | null;
  messages: Record<string, Message[]>;
  waiting: Record<string, boolean>;
  /** Exact GroupQueue query attempt per main/agent runtime JID. */
  activeRuns: ClientActiveRuns;
  followUps: Record<string, QueuedFollowUp[]>;
  hasMore: Record<string, boolean>;
  loading: boolean;
  error: string | null;
  streaming: Record<string, StreamingState>;
  thinkingCache: Record<string, string>;
  /** Per-message-id duration in ms; rendered as "已思考 Xs" inside ReasoningBlock. */
  thinkingDurationCache: Record<string, number>;
  pendingThinking: Record<string, string>;
  pendingThinkingDuration: Record<string, number>;
  /** Per-group lock: true while clearHistory is in-flight, prevents race re-injection */
  clearing: Record<string, boolean>;
  // Sub-agent state
  agents: Record<string, AgentInfo[]>; // jid → agents
  agentStreaming: Record<string, StreamingState>; // agentId → streaming state
  activeAgentTab: Record<string, string | null>; // jid → selected agentId (null = main)
  // SDK Task subagent state (in-process via Task tool, not DB-persisted)
  sdkTasks: Record<
    string,
    {
      // toolUseId → task info
      chatJid: string;
      description: string;
      status: 'running' | 'completed' | 'error';
      summary?: string;
      startedAt?: number; // 任务创建时间戳（ms），用于 UI 计时器
    }
  >;
  // SDK Task alias map: runtime taskId/parentToolUseId -> canonical sdkTasks key
  sdkTaskAliases: Record<string, string>;
  // Conversation agent state
  agentMessages: Record<string, Message[]>; // agentId → messages
  agentWaiting: Record<string, boolean>; // agentId → waiting for reply
  agentHasMore: Record<string, boolean>; // agentId → has more messages
  loadGroups: () => Promise<void>;
  selectGroup: (jid: string) => void;
  loadMessages: (jid: string, loadMore?: boolean) => Promise<void>;
  refreshMessages: (jid: string) => Promise<void>;
  sendMessage: (
    jid: string,
    content: string,
    attachments?: Array<{ data: string; mimeType: string }>,
    followUpBehavior?: FollowUpMode,
  ) => Promise<boolean>;
  loadFollowUps: (chatJid: string) => Promise<void>;
  handleFollowUpUpdate: (
    chatJid: string,
    items: QueuedFollowUp[],
    transition?: FollowUpTransition,
  ) => void;
  actOnFollowUp: (
    chatJid: string,
    messageId: string,
    action: FollowUpQueueAction,
    expectedRunId?: string | null,
    content?: string,
  ) => Promise<boolean>;
  interruptQuery: (jid: string) => Promise<boolean>;
  resetSession: (jid: string, agentId?: string) => Promise<boolean>;
  clearHistory: (jid: string) => Promise<boolean>;
  deleteMessage: (jid: string, messageId: string) => Promise<boolean>;
  createFlow: (
    name: string,
    options?: CreateWorkspaceOptions,
  ) => Promise<
    { jid: string; folder: string } & Pick<GroupInfo, 'execution_mode'>
  >;
  renameFlow: (jid: string, name: string) => Promise<void>;
  updateInteractionMode: (
    jid: string,
    interactionMode: InteractionMode,
  ) => Promise<boolean>;
  togglePin: (jid: string) => Promise<void>;
  inspectDeleteFlow: (jid: string) => Promise<WorkspaceDeleteImpact>;
  deleteFlow: (
    jid: string,
    options?: { unbindChannels?: boolean },
  ) => Promise<void>;
  handleStreamEvent: (
    chatJid: string,
    event: StreamEvent,
    agentId?: string,
    runId?: string,
  ) => void;
  handleWsNewMessage: (
    chatJid: string,
    wsMsg: any,
    agentId?: string,
    source?: string,
  ) => void;
  /** agent_reply WS 事件中 notice=true 的 ⚠️ 运行时警告（投递失败/文件未找到等）：
   * 以本地 __system__ 消息追加进对应会话展示；非当前会话时另弹 toast。 */
  handleAgentNotice: (chatJid: string, text: string) => void;
  handleAgentStatus: (
    chatJid: string,
    agentId: string,
    status: AgentInfo['status'],
    name: string,
    prompt: string,
    resultSummary?: string,
    kind?: AgentInfo['kind'],
    titleGenerating?: boolean,
  ) => void;
  clearStreaming: (
    chatJid: string,
    options?: { preserveThinking?: boolean },
  ) => void;
  restoreActiveState: () => Promise<void>;
  handleStreamSnapshot: (
    chatJid: string,
    snapshot: StreamSnapshotData,
    agentId?: string,
    runId?: string,
  ) => void;
  // Sub-agent actions
  loadAgents: (jid: string, opts?: { force?: boolean }) => Promise<void>;
  deleteAgentAction: (jid: string, agentId: string) => Promise<boolean>;
  setActiveAgentTab: (jid: string, agentId: string | null) => void;
  // Conversation agent actions
  reorderConversations: (jid: string, orderedIds: string[]) => void;
  createConversation: (
    jid: string,
    name?: string,
    description?: string,
  ) => Promise<AgentInfo | null>;
  renameConversation: (
    jid: string,
    agentId: string,
    name: string,
  ) => Promise<boolean>;
  loadAgentMessages: (
    jid: string,
    agentId: string,
    loadMore?: boolean,
  ) => Promise<void>;
  hydrateAgentMessages: (jid: string, agentId: string) => Promise<void>;
  sendAgentMessage: (
    jid: string,
    agentId: string,
    content: string,
    attachments?: Array<{ data: string; mimeType: string }>,
    followUpBehavior?: FollowUpMode,
  ) => Promise<boolean>;
  refreshAgentMessages: (jid: string, agentId: string) => Promise<void>;
  // Runner state sync
  handleRunnerState: (chatJid: string, state: string) => void;
  handleRunStarted: (chatJid: string, runId?: string | null) => void;
  handleRunFinished: (chatJid: string, runId: string) => void;
  handleActiveRunSnapshot: (
    runs: ActiveRunSnapshotData[],
    queuedChatJids?: string[],
  ) => void;
  // IM binding actions
  loadAvailableImGroups: (jid: string) => Promise<AvailableImGroup[]>;
  syncAvailableImGroups: (
    jid: string,
  ) => Promise<{ success: boolean; feishuAccounts: number }>;
  bindImGroup: (
    jid: string,
    agentId: string,
    imJid: string,
    force?: boolean,
  ) => Promise<boolean>;
  unbindImGroup: (
    jid: string,
    agentId: string,
    imJid: string,
  ) => Promise<boolean>;
  bindMainImGroup: (
    jid: string,
    imJid: string,
    force?: boolean,
    activationMode?: string,
    ownerImId?: string,
    audienceMode?: 'everyone' | 'owner_only',
  ) => Promise<boolean>;
  unbindMainImGroup: (jid: string, imJid: string) => Promise<boolean>;
  bindWorkspaceImGroup: (
    jid: string,
    imJid: string,
    force?: boolean,
    activationMode?: string,
    ownerImId?: string,
    audienceMode?: 'everyone' | 'owner_only',
  ) => Promise<boolean>;
  unbindWorkspaceImGroup: (jid: string, imJid: string) => Promise<boolean>;
  // Draft persistence across route navigation
  drafts: Record<string, string>;
  saveDraft: (jid: string, text: string) => void;
  clearDraft: (jid: string) => void;
  // Unread agent replies (incremented when page is hidden or a different chat is active)
  unreadReplies: Record<string, number>;
  markChatRead: (chatJid: string) => void;
}

const STALE_WAITING_NO_DATA_MS = 60_000;
const STALE_WAITING_WITH_DATA_MS = 180_000;

/** Decide whether a waiting UI is orphaned and safe to recover locally. */
export function shouldRecoverStaleWaiting(input: {
  elapsedMs: number;
  hasStreamData: boolean;
  hasActiveRun: boolean;
}): boolean {
  if (input.hasActiveRun) return false;
  const threshold = input.hasStreamData
    ? STALE_WAITING_WITH_DATA_MS
    : STALE_WAITING_NO_DATA_MS;
  return input.elapsedMs > threshold;
}

function removeSdkTaskAliases(
  aliases: Record<string, string>,
  taskId: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [alias, target] of Object.entries(aliases)) {
    if (alias === taskId || target === taskId) continue;
    next[alias] = target;
  }
  return next;
}

function isTerminalSystemMessage(
  message: Pick<Message, 'sender' | 'content'>,
): boolean {
  // query_interrupted 仅作为视觉分隔线，不参与流式状态清理。
  // 流式状态由 status:interrupted（冻结）→ interrupt_partial（转正）两阶段处理。
  return (
    message.sender === '__system__' &&
    (message.content === 'context_reset' ||
      message.content.startsWith('agent_error:') ||
      message.content.startsWith('agent_max_retries:') ||
      message.content.startsWith('context_overflow:'))
  );
}

export const useChatStore = create<ChatState>((set, get) => ({
  ...createChatAgentActions(set, get, {
    mergeMessages: mergeMessagesChronologically,
    clearSdkTaskCleanupTimer,
    clearSdkTaskStaleTimer,
    removeSdkTaskAliases,
  }),
  ...createChatStreamActions(set, get, {
    mergeMessages: mergeMessagesChronologically,
    capThinkingCache,
    isTerminalSystemMessage,
    removeSdkTaskAliases,
  }),
  groups: {},
  adminHostOnlyMode: false,
  currentGroup: null,
  messages: {},
  waiting: {},
  activeRuns: {},
  followUps: {},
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
  // Active sub-conversation tab is mirrored from URL (?agent=...) by ChatView.
  // The store holds an in-memory copy for components that read it directly.
  activeAgentTab: {},
  sdkTasks: {},
  sdkTaskAliases: {},
  agentMessages: {},
  agentWaiting: {},
  agentHasMore: {},
  drafts: {},
  unreadReplies: {},

  loadGroups: async () => {
    // ISSUE-11 B3：拉取路径收敛到 groups store（唯一 owner + 并发去重），
    // 这里委托其 loader 并把结果镜像进自身 groups；currentGroup 语义
    // 保持 chat store 独占。桌面端（侧边栏 + ChatPage）会各触发一次，
    // 去重由 groups store 的 in-flight 承担。
    set({ loading: true });
    await useGroupsStore.getState().loadGroups();
    const fetched = useGroupsStore.getState();
    set((state) => {
      const currentStillExists =
        state.currentGroup && !!fetched.groups[state.currentGroup];

      let nextCurrent = currentStillExists ? state.currentGroup : null;
      if (!nextCurrent) {
        const homeEntry = Object.entries(fetched.groups).find(
          ([_, group]) => group.is_home,
        );
        if (homeEntry) {
          nextCurrent = homeEntry[0];
        } else {
          nextCurrent = Object.keys(fetched.groups)[0] || null;
        }
      }

      return {
        groups: fetched.groups,
        adminHostOnlyMode: fetched.adminHostOnlyMode,
        currentGroup: nextCurrent,
        loading: false,
        error: fetched.error,
      };
    });
  },

  selectGroup: (jid: string) => {
    set({ currentGroup: jid });
    const state = get();
    if (!state.messages[jid]) {
      get().loadMessages(jid);
    }
  },

  loadMessages: async (jid: string, loadMore = false) => {
    const state = get();
    const existing = state.messages[jid] || [];
    const cursor = loadMore ? existing[0] : undefined;
    const before = cursor && `${cursor.timestamp} ${cursor.id}`;

    // 首屏有两个入口（ChatPage 路由解析 + ChatView 挂载）会各发一次同参请求；
    // 同一目标的首页加载在途时直接复用，避免重复拉 50 条。
    const inFlightKey = `${jid}\0${before ?? 'first'}`;
    const inFlight = loadMessagesInFlight.get(inFlightKey);
    if (inFlight) return inFlight;
    const request = (async () => {
      try {
        const data = await api.get<{ messages: Message[]; hasMore: boolean }>(
          `/api/groups/${encodeURIComponent(jid)}/messages?${new URLSearchParams(
            {
              limit: '50',
              ...cursorParams('before', cursor),
            },
          )}`,
        );
        // Messages come in DESC order from API, reverse to chronological for display
        const sorted = [...data.messages].reverse();
        set((s) => {
          const merged = mergeMessagesChronologically(
            s.messages[jid] || [],
            sorted,
          );
          const nextWaiting = { ...s.waiting };
          if (s.activeRuns[jid]) {
            nextWaiting[jid] = true;
          } else {
            delete nextWaiting[jid];
          }

          return {
            messages: {
              ...s.messages,
              [jid]: merged,
            },
            waiting: nextWaiting,
            hasMore: { ...s.hasMore, [jid]: data.hasMore },
            error: null,
          };
        });
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    })().finally(() => {
      loadMessagesInFlight.delete(inFlightKey);
    });
    loadMessagesInFlight.set(inFlightKey, request);
    return request;
  },

  refreshMessages: async (jid: string) => {
    // Skip polling while clearHistory is in-flight to prevent race re-injection
    if (get().clearing[jid]) return;

    const state = get();
    const existing = state.messages[jid] || [];
    try {
      // Fetch messages newer than the last one we have
      const params = new URLSearchParams({
        limit: '50',
        ...cursorParams('after', existing[existing.length - 1]),
      });

      const data = await api.get<{ messages: Message[] }>(
        `/api/groups/${encodeURIComponent(jid)}/messages?${params}`,
      );

      // Re-check clearing lock after async fetch — clearHistory may have started mid-request
      if (get().clearing[jid]) return;

      if (data.messages.length > 0) {
        // Messages from getMessagesAfter are already in ASC order
        set((s) => {
          const merged = mergeMessagesChronologically(
            s.messages[jid] || [],
            data.messages,
          );
          // Check if agent has truly finalized (explicit sdk_send_message should not clear streaming)
          // interrupt_partial 到达时若流式卡片已冻结，不视为"agent 已回复"，
          // 避免清除冻结的富内容。消息仍添加到列表，10s 兜底计时器做最终清理。
          const isFrozen = !!s.streaming[jid]?.interrupted;
          const agentReplied = data.messages.some(
            (m) =>
              m.is_from_me &&
              m.sender !== '__system__' &&
              m.source_kind !== 'sdk_send_message' &&
              !(isFrozen && m.source_kind === 'interrupt_partial'),
          );
          const hasSystemError = data.messages.some((m) =>
            isTerminalSystemMessage(m),
          );

          // Transfer pending thinking to thinkingCache
          let nextThinkingCache = s.thinkingCache;
          let nextThinkingDurationCache = s.thinkingDurationCache;
          let nextPendingThinking = s.pendingThinking;
          let nextPendingThinkingDuration = s.pendingThinkingDuration;
          if (agentReplied && s.pendingThinking[jid]) {
            const lastAiMsg = [...data.messages]
              .reverse()
              .find(
                (m) =>
                  m.is_from_me &&
                  m.sender !== '__system__' &&
                  m.source_kind !== 'sdk_send_message',
              );
            if (lastAiMsg) {
              nextThinkingCache = capThinkingCache({
                ...s.thinkingCache,
                [lastAiMsg.id]: s.pendingThinking[jid],
              });
              const pendingDur = s.pendingThinkingDuration[jid];
              if (pendingDur != null) {
                nextThinkingDurationCache = capThinkingCache({
                  ...s.thinkingDurationCache,
                  [lastAiMsg.id]: pendingDur,
                });
              }
              const { [jid]: _, ...restPending } = s.pendingThinking;
              nextPendingThinking = restPending;
              const { [jid]: __, ...restPendingDur } =
                s.pendingThinkingDuration;
              nextPendingThinkingDuration = restPendingDur;
            }
          }

          return {
            messages: { ...s.messages, [jid]: merged },
            waiting:
              agentReplied || hasSystemError
                ? { ...s.waiting, [jid]: false }
                : s.waiting,
            streaming:
              agentReplied || hasSystemError
                ? (() => {
                    const next = { ...s.streaming };
                    delete next[jid];
                    return next;
                  })()
                : s.streaming,
            thinkingCache: nextThinkingCache,
            thinkingDurationCache: nextThinkingDurationCache,
            pendingThinking: nextPendingThinking,
            pendingThinkingDuration: nextPendingThinkingDuration,
            error: null,
          };
        });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  sendMessage: async (
    jid: string,
    content: string,
    attachments?: Array<{ data: string; mimeType: string }>,
    followUpBehavior: FollowUpMode = 'queue',
  ) => {
    try {
      // streaming 状态由以下 2 条路径正确清理，sendMessage 不应无条件清空：
      // 1. handleWsNewMessage 收到 is_from_me 消息时
      // 2. status:interrupted 事件时（interrupt_partial 冻结转正的两阶段）
      // （历史注：早期由 agent_reply 事件清理；该事件现在只承载 notice=true 的
      // ⚠️ 警告（ISSUE-21 B3 停止了完整回复广播），见 handleAgentNotice。）

      const body: {
        chatJid: string;
        content: string;
        attachments?: Array<{ type: 'image'; data: string; mimeType: string }>;
        followUpBehavior: FollowUpMode;
      } = { chatJid: jid, content, followUpBehavior };
      if (attachments && attachments.length > 0) {
        body.attachments = attachments.map((att) => ({
          type: 'image',
          ...att,
        }));
      }

      type ClearedResponse = { success: true; cleared: true };
      type MessageCreateResponse =
        | ClearedResponse
        | {
            success: true;
            messageId: string;
            timestamp: string;
            disposition: 'started' | 'queued' | 'steered';
            runId?: string;
          }
        | { success: false };
      const isClearedResponse = (
        d: MessageCreateResponse,
      ): d is ClearedResponse =>
        d.success === true && 'cleared' in d && d.cleared === true;

      const data = await api.post<MessageCreateResponse>('/api/messages', body);
      if (!data.success) {
        // Server returned non-success payload — surface as a send failure so caller can retain input.
        const msg = '服务器返回失败，请重试';
        set({ error: msg });
        showToast('发送失败', msg);
        return false;
      }
      // /clear was intercepted server-side: skip local user message merge.
      // The context_reset divider arrives via WS new_message and triggers state cleanup.
      if (isClearedResponse(data)) return true;
      if (data.disposition === 'started' && data.runId) {
        get().handleRunStarted(jid, data.runId);
      }
      // Add user message to local state immediately
      const authState = useAuthStore.getState();
      const sender = authState.user?.id || 'web-user';
      const senderName =
        authState.user?.display_name || authState.user?.username || 'Web';
      const msg: Message = {
        id: data.messageId,
        chat_jid: jid,
        sender,
        sender_name: senderName,
        content,
        // Use server timestamp so incremental polling cursor stays monotonic with backend data.
        timestamp: data.timestamp,
        // is_from_me is from the bot's perspective: true = bot sent it, false = human sent it
        is_from_me: false,
        attachments: body.attachments
          ? JSON.stringify(body.attachments)
          : undefined,
        delivery_mode:
          data.disposition === 'queued'
            ? 'queue'
            : data.disposition === 'steered'
              ? 'steer'
              : null,
        delivery_status:
          data.disposition === 'started'
            ? null
            : data.disposition === 'queued'
              ? 'queued'
              : 'queued',
        delivery_run_id: data.runId ?? null,
        delivery_updated_at:
          data.disposition === 'started' ? null : data.timestamp,
      };
      set((s) => {
        const existing = s.messages[jid] || [];
        if (!s.messages[jid]) {
          console.warn(
            '[sendMessage] messages[jid] is undefined at send time',
            { jid, storeKeys: Object.keys(s.messages) },
          );
        }
        const merged = mergeMessagesChronologically(existing, [msg]);
        const latest = merged.length > 0 ? merged[merged.length - 1] : null;
        const shouldWait =
          !!latest &&
          latest.is_from_me === false &&
          !isTerminalSystemMessage(latest);
        return {
          messages: {
            ...s.messages,
            [jid]: merged,
          },
          waiting: { ...s.waiting, [jid]: shouldWait },
          error: null,
        };
      });
      if (data.disposition !== 'started') {
        void get().loadFollowUps(jid);
      }
      return true;
    } catch (err) {
      // 弱网/断网/后端 500 等场景：记录错误并给用户可见的 toast，
      // 返回 false 让调用方（MessageInput）保留输入不清空。
      const message = err instanceof Error ? err.message : String(err);
      set({ error: message });
      showToast('发送失败', '消息未发送，输入已保留，请检查网络后重试');
      return false;
    }
  },

  loadFollowUps: async (chatJid) => {
    try {
      const data = await api.get<{ items: QueuedFollowUp[] }>(
        `/api/follow-ups?${new URLSearchParams({ chatJid })}`,
      );
      set((s) => ({
        followUps: { ...s.followUps, [chatJid]: data.items },
      }));
    } catch (err) {
      console.warn('[follow-ups] failed to load queue', err);
    }
  },

  handleFollowUpUpdate: (chatJid, items, transition) => {
    set((s) => {
      const next: Partial<ChatState> = {
        followUps: { ...s.followUps, [chatJid]: items },
      };
      if (!transition) return next;

      const agentMarker = '#agent:';
      const markerIndex = chatJid.indexOf(agentMarker);
      if (markerIndex >= 0) {
        const agentId = chatJid.slice(markerIndex + agentMarker.length);
        const existing = s.agentMessages[agentId] || [];
        const updated = applyFollowUpTransition(existing, transition);
        if (updated !== existing) {
          next.agentMessages = {
            ...s.agentMessages,
            [agentId]: updated,
          };
        }
      } else {
        const existing = s.messages[chatJid] || [];
        const updated = applyFollowUpTransition(existing, transition);
        if (updated !== existing) {
          next.messages = { ...s.messages, [chatJid]: updated };
        }
      }
      return next;
    });
  },

  actOnFollowUp: async (chatJid, messageId, action, expectedRunId, content) => {
    try {
      const result = await api.post<{ ok: boolean; message: string }>(
        `/api/follow-ups/${encodeURIComponent(messageId)}/action`,
        {
          chatJid,
          action,
          ...(expectedRunId ? { expectedRunId } : {}),
          ...(content !== undefined ? { content } : {}),
        },
      );
      await get().loadFollowUps(chatJid);
      if (!result.ok) showToast('操作未执行', result.message);
      return result.ok;
    } catch (err) {
      const message =
        typeof err === 'object' && err && 'message' in err
          ? String(err.message)
          : '操作失败，请稍后重试';
      showToast('操作未执行', message);
      await get().loadFollowUps(chatJid);
      return false;
    }
  },

  interruptQuery: async (jid: string) => {
    try {
      const data = await api.post<{ success: boolean; interrupted: boolean }>(
        `/api/groups/${encodeURIComponent(jid)}/interrupt`,
      );
      if (!data.interrupted) {
        // Agent 已完成，无活跃查询可中断。
        // 解析虚拟 JID 判断是 agent 还是主会话，清除卡住的状态。
        const agentSep = jid.indexOf('#agent:');
        if (agentSep >= 0) {
          const agentId = jid.slice(agentSep + 7);
          // Cancel pending rAF to prevent stale flushes
          cancelPendingDelta(`agent:${agentId}`);
          set((s) => {
            const nextStreaming = { ...s.agentStreaming };
            delete nextStreaming[agentId];
            return {
              agentStreaming: nextStreaming,
              agentWaiting: { ...s.agentWaiting, [agentId]: false },
            };
          });
        } else {
          get().clearStreaming(jid);
        }
        return false;
      }

      // 中断已发出，后端 status:interrupted 事件会驱动 UI 冻结。
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  resetSession: async (jid: string, agentId?: string) => {
    // Hold the clearing lock for main-session reset so late-arriving stream
    // events from the soon-to-be-killed process can't repopulate UI state
    // (same lock clearHistory uses at chat.ts ~1105). Agent-specific reset
    // is scoped narrowly enough that the lock isn't needed.
    // Release the lock BEFORE calling refreshMessages/loadAgentMessages,
    // which themselves honor `clearing[jid]` and would otherwise skip.
    const useLock = !agentId;
    if (useLock) {
      set((s) => ({ clearing: { ...s.clearing, [jid]: true } }));
    }
    let succeeded = false;
    try {
      await api.post<{ success: boolean; dividerMessageId: string }>(
        `/api/groups/${encodeURIComponent(jid)}/reset-session`,
        agentId ? { agentId } : undefined,
      );
      if (agentId) {
        set((s) => {
          const nextStreaming = { ...s.agentStreaming };
          delete nextStreaming[agentId];
          const nextWaiting = { ...s.agentWaiting };
          delete nextWaiting[agentId];
          return { agentStreaming: nextStreaming, agentWaiting: nextWaiting };
        });
      } else {
        get().clearStreaming(jid, { preserveThinking: false });
      }
      succeeded = true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      if (useLock) {
        set((s) => {
          const { [jid]: _, ...nextClearing } = s.clearing;
          return { clearing: nextClearing };
        });
      }
    }
    if (succeeded) {
      if (agentId) await get().loadAgentMessages(jid, agentId);
      else await get().refreshMessages(jid);
    }
    return succeeded;
  },

  clearHistory: async (jid: string) => {
    // Set clearing lock BEFORE the API call to block polling & WS injection
    set((s) => ({ clearing: { ...s.clearing, [jid]: true } }));

    try {
      await api.post<{ success: boolean }>(
        `/api/groups/${encodeURIComponent(jid)}/clear-history`,
      );

      void deleteGroupMessageSnapshots(jid);

      set((s) => {
        // Delete the key entirely (not []==[]) so selectGroup/ChatView effect
        // will trigger loadMessages on re-entry
        const nextMessages = { ...s.messages };
        delete nextMessages[jid];
        const nextStreaming = { ...s.streaming };
        delete nextStreaming[jid];
        const { [jid]: _pending, ...nextPendingThinking } = s.pendingThinking;
        const { [jid]: _clearing, ...nextClearing } = s.clearing;

        // Collect sub-agent IDs that belonged to this workspace so we can
        // scrub their per-agent state — backend has deleted the agent rows
        // already, leaving these Maps orphaned otherwise.
        const staleAgentIds = (s.agents[jid] || []).map((a) => a.id);
        const nextAgents = { ...s.agents };
        delete nextAgents[jid];
        const nextAgentMessages = { ...s.agentMessages };
        const nextAgentStreaming = { ...s.agentStreaming };
        const nextAgentWaiting = { ...s.agentWaiting };
        for (const aid of staleAgentIds) {
          delete nextAgentMessages[aid];
          delete nextAgentStreaming[aid];
          delete nextAgentWaiting[aid];
        }

        // Reset UI-scoped state tied to this workspace jid.
        const nextDrafts = { ...s.drafts };
        delete nextDrafts[jid];
        const nextActiveAgentTab = { ...s.activeAgentTab };
        delete nextActiveAgentTab[jid];

        // Purge SDK Task state that originated from this workspace.
        const nextSdkTasks = { ...s.sdkTasks };
        const droppedTaskKeys = new Set<string>();
        for (const [taskKey, info] of Object.entries(s.sdkTasks)) {
          if (info.chatJid === jid) {
            delete nextSdkTasks[taskKey];
            droppedTaskKeys.add(taskKey);
          }
        }
        const nextSdkTaskAliases = { ...s.sdkTaskAliases };
        for (const [alias, canonical] of Object.entries(s.sdkTaskAliases)) {
          if (droppedTaskKeys.has(canonical)) delete nextSdkTaskAliases[alias];
        }

        return {
          messages: nextMessages,
          waiting: { ...s.waiting, [jid]: false },
          hasMore: { ...s.hasMore, [jid]: false },
          streaming: nextStreaming,
          pendingThinking: nextPendingThinking,
          clearing: nextClearing,
          thinkingCache: retainThinkingCacheForMessages(
            nextMessages,
            s.thinkingCache,
          ),
          thinkingDurationCache: retainThinkingCacheForMessages(
            nextMessages,
            s.thinkingDurationCache,
          ),
          agents: nextAgents,
          agentMessages: nextAgentMessages,
          agentStreaming: nextAgentStreaming,
          agentWaiting: nextAgentWaiting,
          drafts: nextDrafts,
          activeAgentTab: nextActiveAgentTab,
          sdkTasks: nextSdkTasks,
          sdkTaskAliases: nextSdkTaskAliases,
          error: null,
        };
      });

      await get().loadGroups();
      await get().loadAgents(jid, { force: true });
      // 重建工作区后刷新文件列表（工作目录已被清空）
      useFileStore.getState().loadFiles(jid);
      return true;
    } catch (err) {
      // Release clearing lock on failure
      set((s) => {
        const { [jid]: _, ...nextClearing } = s.clearing;
        return {
          clearing: nextClearing,
          error: err instanceof Error ? err.message : String(err),
        };
      });
      return false;
    }
  },

  deleteMessage: async (jid: string, messageId: string) => {
    try {
      await api.delete(
        `/api/groups/${encodeURIComponent(jid)}/messages/${encodeURIComponent(messageId)}`,
      );
      const without = (list: Message[] | undefined) =>
        (list || []).filter((m) => m.id !== messageId);
      const agentId = jid.split('#agent:')[1];
      set((s) =>
        agentId
          ? {
              agentMessages: {
                ...s.agentMessages,
                [agentId]: without(s.agentMessages[agentId]),
              },
            }
          : { messages: { ...s.messages, [jid]: without(s.messages[jid]) } },
      );
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  createFlow: async (name: string, options?: CreateWorkspaceOptions) => {
    try {
      const body: Record<string, unknown> = { name };
      if (options?.execution_mode) body.execution_mode = options.execution_mode;
      if (options?.custom_cwd) body.custom_cwd = options.custom_cwd;
      if (options?.init_source_path)
        body.init_source_path = options.init_source_path;
      if (options?.init_git_url) body.init_git_url = options.init_git_url;
      if (options?.agent_profile_id)
        body.agent_profile_id = options.agent_profile_id;
      body.interaction_mode = normalizeInteractionMode(
        options?.interaction_mode,
      );
      if (options?.additional_mounts?.length)
        body.additional_mounts = options.additional_mounts;

      const needsLongTimeout = !!(
        options?.init_source_path || options?.init_git_url
      );
      const data = await api.post<{
        success: boolean;
        jid: string;
        group: GroupInfo;
      }>('/api/groups', body, needsLongTimeout ? 120_000 : undefined);
      if (!data.success) {
        throw new Error('服务器未能创建工作区');
      }

      const group = normalizeGroupInteractionMode(data.group);
      set((s) => ({
        groups: { ...s.groups, [data.jid]: group },
        error: null,
      }));
      // ISSUE-11 B3：写流向 groups store 确定性广播（updateInteractionMode 先例）。
      useGroupsStore.setState((s) => ({
        groups: { ...s.groups, [data.jid]: group },
      }));

      return {
        jid: data.jid,
        folder: group.folder,
        execution_mode: group.execution_mode,
      };
    } catch (err) {
      set({ error: extractErrorMessage(err) });
      throw err;
    }
  },

  renameFlow: async (jid: string, name: string) => {
    try {
      await api.patch<{ success: boolean }>(
        `/api/groups/${encodeURIComponent(jid)}`,
        { name },
      );
      const patchGroups = (groups: Record<string, GroupInfo>) => {
        const group = groups[jid];
        if (!group) return groups;
        return {
          ...groups,
          [jid]: {
            ...group,
            name,
          },
        };
      };
      set((state) => ({
        groups: patchGroups(state.groups),
        error: null,
      }));
      // ISSUE-11 B3：写流向 groups store 确定性广播（updateInteractionMode 先例）。
      useGroupsStore.setState((state) => ({
        groups: patchGroups(state.groups),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  updateInteractionMode: async (jid, interactionMode) => {
    try {
      await api.patch<{ success: boolean }>(
        `/api/groups/${encodeURIComponent(jid)}`,
        { interaction_mode: interactionMode },
      );
      const patchGroups = (groups: Record<string, GroupInfo>) => {
        const group = groups[jid];
        if (!group) return groups;
        return {
          ...groups,
          [jid]: { ...group, interaction_mode: interactionMode },
        };
      };
      set((state) => ({
        groups: patchGroups(state.groups),
        error: null,
      }));
      useGroupsStore.setState((state) => ({
        groups: patchGroups(state.groups),
      }));
      return true;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  },

  togglePin: async (jid: string) => {
    const group = get().groups[jid];
    if (!group) return;
    const willPin = !group.pinned_at;
    try {
      const data = await api.patch<{ success: boolean; pinned_at?: string }>(
        `/api/groups/${encodeURIComponent(jid)}`,
        { is_pinned: willPin },
      );
      const patchGroups = (groups: Record<string, GroupInfo>) => {
        const g = groups[jid];
        if (!g) return groups;
        return {
          ...groups,
          [jid]: {
            ...g,
            pinned_at: willPin
              ? data.pinned_at || new Date().toISOString()
              : undefined,
          },
        };
      };
      set((state) => ({
        groups: patchGroups(state.groups),
      }));
      // ISSUE-11 B3：写流向 groups store 确定性广播（updateInteractionMode 先例）。
      useGroupsStore.setState((state) => ({
        groups: patchGroups(state.groups),
      }));
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  inspectDeleteFlow: async (jid: string) =>
    api.get<WorkspaceDeleteImpact>(
      `/api/groups/${encodeURIComponent(jid)}/delete-impact`,
    ),

  deleteFlow: async (jid: string, options = {}) => {
    try {
      const query = options.unbindChannels ? '?unbind_channels=true' : '';
      await api.delete<{ success: boolean }>(
        `/api/groups/${encodeURIComponent(jid)}${query}`,
      );
      // Workspace 已删除，连带把该 jid 下所有 conversation agent 的 IDB 快照
      // 也清掉，避免 IDB 长期堆积孤儿条目。
      void deleteGroupMessageSnapshots(jid);
      set((s) => {
        const nextGroups = { ...s.groups };
        const nextMessages = { ...s.messages };
        const nextWaiting = { ...s.waiting };
        const nextHasMore = { ...s.hasMore };
        const nextStreaming = { ...s.streaming };
        const nextPendingThinking = { ...s.pendingThinking };

        delete nextGroups[jid];
        delete nextMessages[jid];
        delete nextWaiting[jid];
        delete nextHasMore[jid];
        delete nextStreaming[jid];
        delete nextPendingThinking[jid];

        let nextCurrent = s.currentGroup === jid ? null : s.currentGroup;
        // Auto-select first remaining group after deletion
        if (nextCurrent === null) {
          const remainingJids = Object.keys(nextGroups);
          nextCurrent = remainingJids.length > 0 ? remainingJids[0] : null;
        }

        return {
          groups: nextGroups,
          messages: nextMessages,
          waiting: nextWaiting,
          hasMore: nextHasMore,
          streaming: nextStreaming,
          pendingThinking: nextPendingThinking,
          thinkingCache: retainThinkingCacheForMessages(
            nextMessages,
            s.thinkingCache,
          ),
          thinkingDurationCache: retainThinkingCacheForMessages(
            nextMessages,
            s.thinkingDurationCache,
          ),
          currentGroup: nextCurrent,
          error: null,
        };
      });
      // ISSUE-11 B3：写流向 groups store 确定性广播（updateInteractionMode
      // 先例）。useDeleteWorkspace 的删除流经此入口获得同一份广播。
      useGroupsStore.setState((state) => {
        const nextGroups = { ...state.groups };
        delete nextGroups[jid];
        return { groups: nextGroups };
      });
    } catch (err: unknown) {
      const apiErr = err as {
        status?: number;
        body?: Record<string, unknown>;
        message?: string;
      };
      if (
        apiErr.status === 409 &&
        (apiErr.body?.bound_sessions ||
          apiErr.body?.bound_agents ||
          apiErr.body?.bound_main_im_groups ||
          apiErr.body?.bound_thread_contexts)
      ) {
        const e = new Error(
          apiErr.message || 'IM binding conflict',
        ) as Error & {
          boundSessions?: unknown;
          boundAgents?: unknown;
          boundMainImGroups?: unknown;
          boundThreadContexts?: unknown;
        };
        e.boundSessions = apiErr.body.bound_sessions;
        e.boundAgents = apiErr.body.bound_agents;
        e.boundMainImGroups = apiErr.body.bound_main_im_groups;
        e.boundThreadContexts = apiErr.body.bound_thread_contexts;
        throw e;
      }
      const message =
        apiErr.message || (err instanceof Error ? err.message : String(err));
      set({ error: message });
      throw err;
    }
  },

  // IM binding actions
  loadAvailableImGroups: async (jid) => {
    try {
      const data = await api.get<{ imGroups: AvailableImGroup[] }>(
        `/api/groups/${encodeURIComponent(jid)}/im-groups`,
      );
      return data.imGroups;
    } catch (err) {
      const message = err instanceof Error ? err.message : '加载消息渠道失败';
      set({ error: message });
      throw err;
    }
  },

  syncAvailableImGroups: async (jid) => {
    return api.post<{ success: boolean; feishuAccounts: number }>(
      `/api/groups/${encodeURIComponent(jid)}/im-groups/sync`,
    );
  },

  bindImGroup: async (jid, agentId, imJid, force) => {
    try {
      await api.put(
        `/api/groups/${encodeURIComponent(jid)}/sessions/${agentId}/im-binding`,
        { im_jid: imJid, ...(force ? { force: true } : {}) },
      );
      // Refresh agents to get updated linked_im_groups
      get().loadAgents(jid, { force: true });
      return true;
    } catch {
      return false;
    }
  },

  unbindImGroup: async (jid, agentId, imJid) => {
    try {
      await api.delete(
        `/api/groups/${encodeURIComponent(jid)}/sessions/${agentId}/im-binding/${encodeURIComponent(imJid)}`,
      );
      get().loadAgents(jid, { force: true });
      return true;
    } catch {
      return false;
    }
  },

  bindMainImGroup: async (
    jid,
    imJid,
    force,
    activationMode,
    ownerImId,
    audienceMode,
  ) => {
    try {
      await api.put(
        `/api/groups/${encodeURIComponent(jid)}/sessions/main/im-binding`,
        {
          im_jid: imJid,
          ...(force ? { force: true } : {}),
          ...(activationMode ? { activation_mode: activationMode } : {}),
          ...(ownerImId ? { owner_im_id: ownerImId } : {}),
          ...(audienceMode ? { audience_mode: audienceMode } : {}),
        },
      );
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  unbindMainImGroup: async (jid, imJid) => {
    try {
      await api.delete(
        `/api/groups/${encodeURIComponent(jid)}/sessions/main/im-binding/${encodeURIComponent(imJid)}`,
      );
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  bindWorkspaceImGroup: async (
    jid,
    imJid,
    force,
    activationMode,
    ownerImId,
    audienceMode,
  ) => {
    try {
      await api.put(`/api/groups/${encodeURIComponent(jid)}/im-binding`, {
        im_jid: imJid,
        ...(force ? { force: true } : {}),
        ...(activationMode ? { activation_mode: activationMode } : {}),
        ...(ownerImId ? { owner_im_id: ownerImId } : {}),
        ...(audienceMode ? { audience_mode: audienceMode } : {}),
      });
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  unbindWorkspaceImGroup: async (jid, imJid) => {
    try {
      await api.delete(
        `/api/groups/${encodeURIComponent(jid)}/im-binding/${encodeURIComponent(imJid)}`,
      );
      await get().loadGroups();
      return true;
    } catch {
      return false;
    }
  },

  // 刷新/重连时恢复正在运行的 agent 状态
  restoreActiveState: async () => {
    try {
      const data = await api.get<{
        groups: Array<{
          jid: string;
          active: boolean;
          pendingMessages?: boolean;
          queryInFlight?: boolean;
          queryId?: string | null;
        }>;
      }>('/api/status');
      const knownJids = new Set(data.groups.map((g) => g.jid));
      const activeAgentIds = new Set(
        data.groups
          .map((g) => {
            const marker = '#agent:';
            const markerIndex = g.jid.indexOf(marker);
            return markerIndex >= 0
              ? g.jid.slice(markerIndex + marker.length)
              : null;
          })
          .filter((agentId): agentId is string => !!agentId),
      );

      // 关键：对 active 群组先 refreshMessages 同步本地与后端真相，再做推断。
      // 否则 ws 断开期间漏接 agent 完成的 new_message 时，本地最新仍是用户消息，
      // 下面的 inferredWaiting 会错把 waiting 设回 true，UI 永久卡"正在思考..."。
      // refreshMessages 内部在拉到 agent 回复时会主动清除 waiting/streaming。
      // 仅刷新本地已加载过 messages 的群组，避免为侧边栏未点开的群组浪费请求。
      const currentMessages = get().messages;
      const activeJidsToRefresh = data.groups
        .filter((g) => g.active && currentMessages[g.jid])
        .map((g) => g.jid);
      await Promise.all(
        activeJidsToRefresh.map((jid) => get().refreshMessages(jid)),
      );

      set((s) => {
        const nextWaiting = { ...s.waiting };
        const nextStreaming = { ...s.streaming };
        const nextAgentWaiting = { ...s.agentWaiting };
        const nextAgentStreaming = { ...s.agentStreaming };

        // 清除后端不可见的 JID 的 waiting/streaming（进程已死）
        // （主服务重启后 queue 为空，所有 JID 都不在集合中）。
        for (const jid of Object.keys(nextWaiting)) {
          if (!knownJids.has(jid)) {
            delete nextWaiting[jid];
            delete nextStreaming[jid];
            clearStreamingFromSession(jid);
          }
        }
        for (const agentId of Object.keys(nextAgentWaiting)) {
          if (!activeAgentIds.has(agentId)) {
            delete nextAgentWaiting[agentId];
            delete nextAgentStreaming[agentId];
          }
        }

        for (const g of data.groups) {
          const agentMarker = '#agent:';
          const agentMarkerIndex = g.jid.indexOf(agentMarker);
          if (agentMarkerIndex >= 0) {
            const agentId = g.jid.slice(agentMarkerIndex + agentMarker.length);
            // A conversation runner intentionally stays alive between turns.
            // Only a terminal-capable exact attempt restores waiting.
            // pendingMessages may merely be a retry/backoff reservation and
            // has no run_finished identity.
            if (hasExactQueryAttempt(g)) {
              nextAgentWaiting[agentId] = true;
            } else {
              delete nextAgentWaiting[agentId];
              delete nextAgentStreaming[agentId];
            }
            continue;
          }
          if (hasExactQueryAttempt(g)) {
            nextWaiting[g.jid] = true;
            continue;
          }
          // Warm process, retry/backoff and proactive sdk_send_message history
          // have no exact terminal-capable attempt. Never infer waiting from
          // message shape: it can override an authoritative empty WS snapshot
          // and create a spinner that no run_finished can close.
          delete nextWaiting[g.jid];
          delete nextStreaming[g.jid];
          clearStreamingFromSession(g.jid);
        }
        return {
          waiting: nextWaiting,
          streaming: nextStreaming,
          agentWaiting: nextAgentWaiting,
          agentStreaming: nextAgentStreaming,
        };
      });
    } catch {
      // 静默失败
    }
  },

  saveDraft: (jid, text) => {
    set((s) => {
      if (text) {
        if (s.drafts[jid] === text) return s;
        return { drafts: { ...s.drafts, [jid]: text } };
      }
      if (!(jid in s.drafts)) return s;
      const next = { ...s.drafts };
      delete next[jid];
      return { drafts: next };
    });
  },

  clearDraft: (jid) => {
    set((s) => {
      if (!(jid in s.drafts)) return s;
      const next = { ...s.drafts };
      delete next[jid];
      return { drafts: next };
    });
  },

  markChatRead: (chatJid) => {
    set((s) => {
      if (!s.unreadReplies[chatJid]) return s;
      const next = { ...s.unreadReplies };
      delete next[chatJid];
      return { unreadReplies: next };
    });
  },
}));
