/**
 * 从 chat.ts 外移的流式事件引擎与运行态动作。
 * 模块级 timer / rAF / sessionStorage 状态只属于本模块；
 * 对 ./chat 仅允许 type-only import，禁止运行时反向依赖。
 */
import {
  notifyIfHidden,
  showNotificationPromptToast,
  showToast,
} from '../utils/toast';
import { saveAgentMessageSnapshot } from '../utils/messageSnapshotCache';
import {
  applyRunFinished,
  applyRunStarted,
  runsFromAuthoritativeSnapshot,
  shouldApplyRunScopedPayload,
  shouldDiscardStreamForAuthoritativeRun,
  waitKeysForQueuedChats,
} from './run-lifecycle';
import type { AgentInfo } from '../types';
import type { StreamEvent } from '../stream-event.types';
import type {
  ChatState,
  Message,
  StreamingState,
  StreamingTaskRuntimeState,
  StreamingTimelineEvent,
  StreamingTraceEvent,
} from './chat';

type ChatSet = (
  partial: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>),
) => void;
type ChatGet = () => ChatState;

/** Record the moment thinking starts; resets on transition non-thinking → thinking. */
function markThinkingStarted(prev: StreamingState, next: StreamingState): void {
  if (!prev.isThinking) {
    next.thinkingStartedAt = Date.now();
    next.thinkingDurationMs = undefined;
  } else if (prev.thinkingStartedAt == null) {
    next.thinkingStartedAt = Date.now();
  }
}

/** Record the elapsed thinking duration on the transition isThinking:true → false. */
function markThinkingEnded(prev: StreamingState, next: StreamingState): void {
  if (
    prev.isThinking &&
    prev.thinkingStartedAt != null &&
    next.thinkingDurationMs == null
  ) {
    next.thinkingDurationMs = Date.now() - prev.thinkingStartedAt;
  }
}

const DEFAULT_STREAMING_STATE: StreamingState = {
  turnId: undefined,
  sessionId: undefined,
  partialText: '',
  thinkingText: '',
  isThinking: false,
  activeTools: [],
  systemStatus: null,
  recentEvents: [],
  traceEvents: [],
  taskStates: {},
};

/**
 * Freeze a streaming state for interrupted display: clear active indicators,
 * keep accumulated text/events, mark as interrupted. Returns null if no data
 * worth preserving (caller should delete the entry).
 */
function freezeStreamingState(
  state: StreamingState | undefined,
): StreamingState | null {
  if (!state) return null;
  // A tool/status-only shell is not useful after Stop and looks like the
  // agent is still running. Preserve the card only when the user has already
  // seen actual answer/reasoning text; the terminal DB message will replace it
  // as soon as it arrives.
  const hasData = state.partialText || state.thinkingText;
  if (!hasData) return null;
  // Preserve any in-flight thinking duration so the interrupted card still shows "已思考 Xs".
  const thinkingDurationMs =
    state.thinkingDurationMs ??
    (state.isThinking && state.thinkingStartedAt != null
      ? Date.now() - state.thinkingStartedAt
      : undefined);
  return {
    ...state,
    isThinking: false,
    activeTools: [],
    systemStatus: null,
    interrupted: true,
    thinkingDurationMs,
  };
}

/**
 * Resolve the previous StreamingState for a new event, resetting if turnId changed.
 */
function resolveStreamingPrev(
  current: StreamingState | undefined,
  event: StreamEvent,
): StreamingState {
  if (current?.turnId && event.turnId && current.turnId !== event.turnId) {
    return {
      ...DEFAULT_STREAMING_STATE,
      turnId: event.turnId,
      sessionId: event.sessionId,
    };
  }
  return current || { ...DEFAULT_STREAMING_STATE };
}

const MAX_STREAMING_TEXT = 16000;
const MAX_THINKING_TEXT = 8000;
const MAX_EVENT_LOG = 30;
const MAX_TRACE_EVENTS = 200;
const MAX_TASK_TAIL = 4000;
const SDK_TASK_AUTO_CLOSE_MS = 3000;
const SDK_TASK_TOOL_END_FALLBACK_CLOSE_MS = 1200;
const SDK_TASK_STALE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes stale timeout for SDK tasks
const sdkTaskCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
const sdkTaskStaleTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** 已完成/出错的 SDK Task ID，防止迟到事件 re-create */
const completedSdkTaskIds = new Set<string>();

/** DB task agent 自动清理定时器（完成后延迟移除） */
const DB_TASK_AGENT_AUTO_CLEAN_MS = 5000;
const dbTaskAgentCleanupTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

// ─── Streaming state sessionStorage persistence ───────────────────────
// Survives page refresh so StreamingDisplay can restore accumulated content.
const STREAMING_STORAGE_KEY = 'hc_streaming';
const streamingSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function isInternalLifecycleStatus(statusText?: string | null): boolean {
  return (
    statusText === 'requesting' ||
    statusText === 'compacting' ||
    statusText === 'idle' ||
    statusText === 'interrupted'
  );
}

function isUserVisibleTimelineEvent(event: StreamingTimelineEvent): boolean {
  return event.kind !== 'context' && !event.text.startsWith('Agent Context:');
}

function isUserVisibleTraceEvent(event: StreamingTraceEvent): boolean {
  return event.kind !== 'context' && event.title !== 'Agent Context';
}

/** Debounced save of streaming state to sessionStorage (trailing-edge, 500ms per jid). */
function saveStreamingToSession(
  chatJid: string,
  state: StreamingState | undefined,
): void {
  // Cancel previous timer to always save the latest state (trailing-edge debounce)
  const existing = streamingSaveTimers.get(chatJid);
  if (existing) clearTimeout(existing);
  streamingSaveTimers.set(
    chatJid,
    setTimeout(() => {
      streamingSaveTimers.delete(chatJid);
      try {
        const stored = JSON.parse(
          sessionStorage.getItem(STREAMING_STORAGE_KEY) || '{}',
        );
        if (
          state &&
          (state.partialText ||
            state.thinkingText ||
            state.activeTools.length > 0 ||
            state.recentEvents.length > 0 ||
            state.traceEvents.length > 0 ||
            Object.keys(state.taskStates).length > 0)
        ) {
          stored[chatJid] = {
            partialText: state.partialText.slice(-4000), // cap size
            thinkingText: state.thinkingText.slice(-MAX_THINKING_TEXT),
            isThinking: state.isThinking,
            activeTools: state.activeTools,
            recentEvents: state.recentEvents
              .filter(isUserVisibleTimelineEvent)
              .slice(-10),
            traceEvents: state.traceEvents
              .filter(isUserVisibleTraceEvent)
              .slice(-50),
            taskStates: state.taskStates,
            systemStatus: state.systemStatus,
            turnId: state.turnId,
            ts: Date.now(),
          };
        } else {
          delete stored[chatJid];
        }
        sessionStorage.setItem(STREAMING_STORAGE_KEY, JSON.stringify(stored));
      } catch {
        /* quota exceeded or SSR */
      }
    }, 500),
  );
}

/** Remove streaming state from sessionStorage. */
export function clearStreamingFromSession(chatJid: string): void {
  const timer = streamingSaveTimers.get(chatJid);
  if (timer) {
    clearTimeout(timer);
    streamingSaveTimers.delete(chatJid);
  }
  try {
    const stored = JSON.parse(
      sessionStorage.getItem(STREAMING_STORAGE_KEY) || '{}',
    );
    delete stored[chatJid];
    sessionStorage.setItem(STREAMING_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    /* SSR */
  }
}

/**
 * rAF batching for text_delta / thinking_delta events.
 * Instead of calling set() on every single delta (~50ms intervals), we accumulate
 * deltas and flush them once per animation frame (~16ms), merging multiple deltas
 * into a single state update.
 */
interface PendingDelta {
  texts: string[];
  thinkings: string[];
  raf: number;
  runtimeJid: string;
  runId?: string;
}
const pendingDeltas = new Map<string, PendingDelta>();

export function cancelPendingDelta(key: string): void {
  const entry = pendingDeltas.get(key);
  if (!entry) return;
  cancelAnimationFrame(entry.raf);
  pendingDeltas.delete(key);
}

function cancelPendingDeltaForRuntime(runtimeJid: string): void {
  for (const [key, entry] of pendingDeltas) {
    if (entry.runtimeJid === runtimeJid) cancelPendingDelta(key);
  }
}

function flushPendingDelta(
  key: string,
  chatJid: string,
  agentId: string | undefined,
  set: (fn: (s: ChatState) => Partial<ChatState>) => void,
): void {
  const entry = pendingDeltas.get(key);
  if (!entry) return;
  pendingDeltas.delete(key);

  const mergedText = entry.texts.join('');
  const mergedThinking = entry.thinkings.join('');

  if (agentId) {
    set((s) => {
      if (
        !shouldApplyRunScopedPayload(
          s.activeRuns,
          entry.runtimeJid,
          entry.runId,
        )
      ) {
        return s;
      }
      if (!s.agentStreaming[agentId] && s.agentWaiting[agentId] === false)
        return s;
      const prev = s.agentStreaming[agentId] || { ...DEFAULT_STREAMING_STATE };
      const next = { ...prev };
      if (mergedText) {
        const combined = prev.partialText + mergedText;
        next.partialText =
          combined.length > MAX_STREAMING_TEXT
            ? combined.slice(-MAX_STREAMING_TEXT)
            : combined;
        next.isThinking = false;
        markThinkingEnded(prev, next);
      }
      if (mergedThinking) {
        const combined = prev.thinkingText + mergedThinking;
        next.thinkingText =
          combined.length > MAX_THINKING_TEXT
            ? combined.slice(-MAX_THINKING_TEXT)
            : combined;
        next.isThinking = true;
        markThinkingStarted(prev, next);
      }
      return { agentStreaming: { ...s.agentStreaming, [agentId]: next } };
    });
  } else {
    set((s) => {
      if (
        !shouldApplyRunScopedPayload(
          s.activeRuns,
          entry.runtimeJid,
          entry.runId,
        )
      ) {
        return s;
      }
      if (!s.streaming[chatJid] && s.waiting[chatJid] === false) return s;
      if (s.streaming[chatJid]?.interrupted) return s;
      const prev = s.streaming[chatJid] || { ...DEFAULT_STREAMING_STATE };
      const next = { ...prev };
      if (mergedText) {
        const combined = prev.partialText + mergedText;
        next.partialText =
          combined.length > MAX_STREAMING_TEXT
            ? combined.slice(-MAX_STREAMING_TEXT)
            : combined;
        next.isThinking = false;
        markThinkingEnded(prev, next);
      }
      if (mergedThinking) {
        const combined = prev.thinkingText + mergedThinking;
        next.thinkingText =
          combined.length > MAX_THINKING_TEXT
            ? combined.slice(-MAX_THINKING_TEXT)
            : combined;
        next.isThinking = true;
        markThinkingStarted(prev, next);
      }
      saveStreamingToSession(chatJid, next);
      return {
        waiting: { ...s.waiting, [chatJid]: true },
        streaming: { ...s.streaming, [chatJid]: next },
      };
    });
  }
}

function scheduleDbTaskAgentCleanup(
  set: (fn: (s: ChatState) => Partial<ChatState>) => void,
  agentId: string,
  chatJid: string,
): void {
  clearDbTaskAgentCleanupTimer(agentId);
  const timer = setTimeout(() => {
    dbTaskAgentCleanupTimers.delete(agentId);
    set((s) => {
      const existing = s.agents[chatJid] || [];
      const filtered = existing.filter((a) => a.id !== agentId);
      if (filtered.length === existing.length) return {};
      const nextActiveTab = { ...s.activeAgentTab };
      if (nextActiveTab[chatJid] === agentId) nextActiveTab[chatJid] = null;
      return {
        agents: { ...s.agents, [chatJid]: filtered },
        activeAgentTab: nextActiveTab,
      };
    });
  }, DB_TASK_AGENT_AUTO_CLEAN_MS);
  dbTaskAgentCleanupTimers.set(agentId, timer);
}

function clearDbTaskAgentCleanupTimer(agentId: string): void {
  const timer = dbTaskAgentCleanupTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    dbTaskAgentCleanupTimers.delete(agentId);
  }
}

function resolveSdkTaskId(
  state: Pick<ChatState, 'sdkTasks' | 'sdkTaskAliases'>,
  rawId: string,
): string {
  if (state.sdkTasks[rawId]) return rawId;
  return state.sdkTaskAliases[rawId] || rawId;
}

function pickSdkTaskAliasTarget(
  state: Pick<ChatState, 'sdkTasks' | 'sdkTaskAliases' | 'agents'>,
  chatJid: string,
): string | null {
  const runningIds = Object.entries(state.sdkTasks)
    .filter(([, task]) => task.chatJid === chatJid && task.status === 'running')
    .map(([id]) => id);
  if (runningIds.length === 0) return null;

  const usedTargets = new Set(Object.values(state.sdkTaskAliases));
  const unbound = runningIds.filter((id) => !usedTargets.has(id));
  const pool = (unbound.length > 0 ? unbound : runningIds).slice();
  const createdAtMap = new Map(
    (state.agents[chatJid] || []).map((a) => [a.id, a.created_at]),
  );
  pool.sort((a, b) =>
    (createdAtMap.get(a) || '').localeCompare(createdAtMap.get(b) || ''),
  );
  return pool[0] || null;
}

function isInterruptSystemMessage(
  message: Pick<Message, 'sender' | 'content'>,
): boolean {
  return (
    message.sender === '__system__' && message.content === 'query_interrupted'
  );
}

export function clearSdkTaskCleanupTimer(taskId: string): void {
  const timer = sdkTaskCleanupTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    sdkTaskCleanupTimers.delete(taskId);
  }
}

export function clearSdkTaskStaleTimer(taskId: string): void {
  const timer = sdkTaskStaleTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    sdkTaskStaleTimers.delete(taskId);
  }
}

/**
 * Reset the stale timer for an SDK task.
 * If no events are received within SDK_TASK_STALE_TIMEOUT_MS, auto-finalize it.
 */
function resetSdkTaskStaleTimer(
  set: ChatSet,
  get: ChatGet,
  taskId: string,
  chatJid: string,
  deps: ChatStreamActionDeps,
): void {
  clearSdkTaskStaleTimer(taskId);
  const timer = setTimeout(() => {
    sdkTaskStaleTimers.delete(taskId);
    const state = get();
    const task = state.sdkTasks[taskId];
    if (task && task.status === 'running') {
      // Auto-finalize stale task
      set((s) => {
        const existingTask = s.sdkTasks[taskId];
        if (!existingTask || existingTask.status !== 'running') return {};
        return {
          sdkTasks: {
            ...s.sdkTasks,
            [taskId]: { ...existingTask, status: 'completed' as const },
          },
        };
      });
      scheduleSdkTaskCleanup(
        set,
        taskId,
        chatJid,
        deps,
        SDK_TASK_AUTO_CLOSE_MS,
      );
    }
  }, SDK_TASK_STALE_TIMEOUT_MS);
  sdkTaskStaleTimers.set(taskId, timer);
}

function doSdkTaskCleanup(
  set: ChatSet,
  taskId: string,
  _chatJid: string,
  deps: ChatStreamActionDeps,
): void {
  sdkTaskCleanupTimers.delete(taskId);
  clearSdkTaskStaleTimer(taskId);
  completedSdkTaskIds.delete(taskId);
  set((s) => {
    const nextSdkTasks = { ...s.sdkTasks };
    delete nextSdkTasks[taskId];
    const nextAliases = deps.removeSdkTaskAliases(s.sdkTaskAliases, taskId);
    return {
      sdkTasks: nextSdkTasks,
      sdkTaskAliases: nextAliases,
    };
  });
}

function scheduleSdkTaskCleanup(
  set: ChatSet,
  taskId: string,
  chatJid: string,
  deps: ChatStreamActionDeps,
  delayMs = SDK_TASK_AUTO_CLOSE_MS,
): void {
  clearSdkTaskCleanupTimer(taskId);
  const timer = setTimeout(() => {
    doSdkTaskCleanup(set, taskId, chatJid, deps);
  }, delayMs);
  sdkTaskCleanupTimers.set(taskId, timer);
}

function pushEvent(
  events: StreamingTimelineEvent[],
  kind: StreamingTimelineEvent['kind'],
  text: string,
): StreamingTimelineEvent[] {
  const item: StreamingTimelineEvent = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    kind,
    text,
  };
  return [...events, item].slice(-MAX_EVENT_LOG);
}

function tail(text: string, max: number): string {
  return text.length > max ? text.slice(-max) : text;
}

function traceKind(event: StreamEvent): StreamingTraceEvent['kind'] {
  if (event.eventType.startsWith('tool_'))
    return event.skillName ? 'skill' : 'tool';
  if (event.eventType.startsWith('task_')) return 'task';
  if (event.eventType === 'compact_boundary') return 'memory';
  if (event.eventType === 'raw_sdk_event') return 'debug';
  return 'status';
}

function traceTitle(event: StreamEvent): string {
  if (event.title) return event.title;
  switch (event.eventType) {
    case 'tool_use_start':
      return event.skillName
        ? `技能 ${event.skillName}`
        : `工具 ${event.toolName || 'unknown'}`;
    case 'tool_use_end':
      return `工具完成 ${event.toolName || event.toolUseId || ''}`.trim();
    case 'tool_progress':
      return `工具进度 ${event.toolName || event.toolUseId || ''}`.trim();
    case 'task_progress':
      return `Task 进度`;
    case 'status':
      return event.statusText || '状态更新';
    case 'compact_boundary':
      return '上下文压缩';
    default:
      return event.rawType || event.eventType;
  }
}

function pushTrace(
  events: StreamingTraceEvent[],
  event: StreamEvent,
): StreamingTraceEvent[] {
  if (
    event.eventType === 'text_delta' ||
    event.eventType === 'thinking_delta' ||
    event.eventType === 'usage' ||
    (event.eventType === 'status' &&
      isInternalLifecycleStatus(event.statusText))
  ) {
    return events;
  }
  const item: StreamingTraceEvent = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    kind: traceKind(event),
    scope: event.agentScope,
    title: traceTitle(event),
    summary:
      event.summary ||
      event.taskSummary ||
      event.statusText ||
      event.toolInputSummary,
    detail: event.detail,
    taskId: event.taskId,
    toolUseId: event.toolUseId,
    parentToolUseId: event.parentToolUseId,
    displayLevel: event.displayLevel,
  };
  return [...events, item].slice(-MAX_TRACE_EVENTS);
}

function taskIdFromEvent(event: StreamEvent): string | null {
  return (
    event.parentToolUseId ||
    event.taskId ||
    (event.eventType === 'task_progress' ? event.toolUseId || null : null)
  );
}

function ensureTaskRuntime(
  taskStates: Record<string, StreamingTaskRuntimeState>,
  taskId: string,
  event: StreamEvent,
): StreamingTaskRuntimeState {
  return (
    taskStates[taskId] || {
      id: taskId,
      title:
        event.taskDescription ||
        event.toolInputSummary ||
        event.summary ||
        'Task',
      status: 'running',
      subagentType: event.subagentType,
      thinkingTail: '',
      textTail: '',
      activeTools: [],
      recentTools: [],
      updatedAt: Date.now(),
    }
  );
}

function updateTaskRuntime(
  prev: StreamingState,
  next: StreamingState,
  event: StreamEvent,
): boolean {
  const taskId = taskIdFromEvent(event);
  if (!taskId) return false;
  const taskStates = { ...prev.taskStates };
  const task = { ...ensureTaskRuntime(taskStates, taskId, event) };
  task.updatedAt = Date.now();
  if (event.taskDescription && (!task.title || task.title === 'Task'))
    task.title = event.taskDescription;
  if (event.subagentType) task.subagentType = event.subagentType;

  if (event.eventType === 'text_delta') {
    task.textTail = tail(task.textTail + (event.text || ''), MAX_TASK_TAIL);
  } else if (event.eventType === 'thinking_delta') {
    task.thinkingTail = tail(
      task.thinkingTail + (event.text || ''),
      MAX_TASK_TAIL,
    );
  } else if (event.eventType === 'task_progress') {
    // ISSUE-03: the subagent lifecycle broadcast marks completed/failed —
    // honor the terminal status instead of pinning every update to running.
    task.status =
      event.taskStatus === 'completed'
        ? 'completed'
        : event.taskStatus === 'failed'
          ? 'error'
          : 'running';
    task.latestSummary =
      event.summary ||
      event.taskSummary ||
      event.taskDescription ||
      task.latestSummary;
  } else if (event.eventType === 'tool_use_start' && event.parentToolUseId) {
    const tool = {
      toolName: event.toolName || 'unknown',
      toolUseId: event.toolUseId || '',
      startTime: Date.now(),
      parentToolUseId: event.parentToolUseId,
      skillName: event.skillName,
      toolInputSummary: event.toolInputSummary,
      toolInput: event.toolInput,
    };
    task.activeTools = task.activeTools.some(
      (t) => t.toolUseId === tool.toolUseId && tool.toolUseId,
    )
      ? task.activeTools.map((t) =>
          t.toolUseId === tool.toolUseId ? { ...t, ...tool } : t,
        )
      : [...task.activeTools, tool];
    task.recentTools = pushEvent(
      task.recentTools,
      event.skillName ? 'skill' : 'tool',
      `${event.skillName ? `技能 ${event.skillName}` : `工具 ${event.toolName || 'unknown'}`}${event.toolInputSummary ? ` (${event.toolInputSummary})` : ''}`,
    );
  } else if (event.eventType === 'tool_use_end' && event.parentToolUseId) {
    task.activeTools = task.activeTools.filter(
      (t) => t.toolUseId !== event.toolUseId,
    );
    task.recentTools = pushEvent(
      task.recentTools,
      'tool',
      `✓ ${event.toolName || event.toolUseId || '工具'}`,
    );
  } else if (event.eventType === 'tool_progress' && event.parentToolUseId) {
    task.activeTools = task.activeTools.map((t) =>
      t.toolUseId === event.toolUseId
        ? {
            ...t,
            toolInputSummary: event.toolInputSummary || t.toolInputSummary,
          }
        : t,
    );
  }
  taskStates[taskId] = task;
  next.taskStates = taskStates;
  return true;
}

/**
 * Apply a single StreamEvent to a StreamingState object.
 * Shared by main conversation and SDK subagent streaming.
 */
function applyStreamEvent(
  event: StreamEvent,
  prev: StreamingState,
  next: StreamingState,
  maxText: number,
): void {
  if (event.turnId) next.turnId = event.turnId;
  if (event.sessionId) next.sessionId = event.sessionId;
  next.traceEvents = pushTrace(prev.traceEvents || [], event);
  switch (event.eventType) {
    case 'text_delta': {
      if (event.parentToolUseId) {
        updateTaskRuntime(prev, next, event);
        break;
      }
      const combined = prev.partialText + (event.text || '');
      next.partialText =
        combined.length > maxText ? combined.slice(-maxText) : combined;
      next.isThinking = false;
      markThinkingEnded(prev, next);
      break;
    }
    case 'thinking_delta': {
      if (event.parentToolUseId) {
        updateTaskRuntime(prev, next, event);
        break;
      }
      const combined = prev.thinkingText + (event.text || '');
      next.thinkingText =
        combined.length > MAX_THINKING_TEXT
          ? combined.slice(-MAX_THINKING_TEXT)
          : combined;
      next.isThinking = true;
      markThinkingStarted(prev, next);
      break;
    }
    case 'tool_use_start': {
      next.isThinking = false;
      markThinkingEnded(prev, next);
      const toolUseId = event.toolUseId || '';
      const existing = prev.activeTools.find(
        (t) => t.toolUseId === toolUseId && toolUseId,
      );
      const tool = {
        toolName: event.toolName || 'unknown',
        toolUseId,
        startTime: Date.now(),
        parentToolUseId: event.parentToolUseId,
        skillName: event.skillName,
        toolInputSummary: event.toolInputSummary,
      };
      next.activeTools = existing
        ? prev.activeTools.map((t) =>
            t.toolUseId === toolUseId ? { ...t, ...tool } : t,
          )
        : [...prev.activeTools, tool];
      if (event.parentToolUseId) {
        updateTaskRuntime(prev, next, event);
      }

      const isSkill = tool.toolName === 'Skill';
      const label = isSkill
        ? `技能 ${tool.skillName || 'unknown'}`
        : `工具 ${tool.toolName}`;
      const detail = tool.toolInputSummary ? ` (${tool.toolInputSummary})` : '';
      next.recentEvents = pushEvent(
        prev.recentEvents,
        isSkill ? 'skill' : 'tool',
        `${label}${detail}`,
      );
      break;
    }
    case 'tool_use_end':
      if (event.toolUseId) {
        const ended = prev.activeTools.find(
          (t) => t.toolUseId === event.toolUseId,
        );
        next.activeTools = prev.activeTools.filter(
          (t) => t.toolUseId !== event.toolUseId,
        );
        if (ended) {
          const rawSec = (Date.now() - ended.startTime) / 1000;
          const elapsedSec =
            rawSec % 1 === 0 ? rawSec.toFixed(0) : rawSec.toFixed(1);
          const isSkill = ended.toolName === 'Skill';
          const label = isSkill
            ? `技能 ${ended.skillName || 'unknown'}`
            : `工具 ${ended.toolName}`;
          // ISSUE-03: the runner passes the tool's own error flag — failed
          // tools surface the failure lane instead of a success checkmark.
          const mark = event.isError === true ? '✗' : '✓';
          next.recentEvents = pushEvent(
            prev.recentEvents,
            isSkill ? 'skill' : 'tool',
            `${mark} ${label} (${elapsedSec}s)`,
          );
        }
      }
      // An end event without a toolUseId is malformed — ignore it instead of
      // clearing ALL active tools, which would make genuinely-running tools
      // suddenly vanish from the UI. Matches the feishu card + WS snapshot
      // behaviour (both key off toolUseId and skip idless ends).
      if (event.parentToolUseId) {
        updateTaskRuntime(prev, next, event);
      }
      break;
    case 'tool_progress': {
      const existing = prev.activeTools.find(
        (t) => t.toolUseId === event.toolUseId,
      );
      if (existing) {
        const skillNameResolved = event.skillName && !existing.skillName;
        next.activeTools = prev.activeTools.map((t) =>
          t.toolUseId === event.toolUseId
            ? {
                ...t,
                ...(event.skillName ? { skillName: event.skillName } : {}),
                ...(event.toolInput ? { toolInput: event.toolInput } : {}),
                ...(event.toolInputSummary
                  ? { toolInputSummary: event.toolInputSummary }
                  : {}),
              }
            : t,
        );
        if (skillNameResolved) {
          const oldLabel = `技能 unknown`;
          const newLabel = `技能 ${event.skillName}`;
          next.recentEvents = prev.recentEvents.map((e) =>
            e.kind === 'skill' && e.text.includes(oldLabel)
              ? { ...e, text: e.text.replace(oldLabel, newLabel) }
              : e,
          );
        }
      } else {
        next.activeTools = [
          ...prev.activeTools,
          {
            toolName: event.toolName || 'unknown',
            toolUseId: event.toolUseId || '',
            startTime: Date.now(),
            parentToolUseId: event.parentToolUseId,
            ...(event.toolInputSummary
              ? { toolInputSummary: event.toolInputSummary }
              : {}),
          },
        ];
      }
      if (event.parentToolUseId) {
        updateTaskRuntime(prev, next, event);
      }
      break;
    }
    case 'task_progress': {
      updateTaskRuntime(prev, next, event);
      next.recentEvents = pushEvent(
        prev.recentEvents,
        'task',
        `Task 进度: ${event.summary || event.taskDescription || ''}`,
      );
      break;
    }
    case 'status': {
      next.systemStatus = event.statusText || null;
      if (event.statusText && !isInternalLifecycleStatus(event.statusText)) {
        next.recentEvents = pushEvent(
          prev.recentEvents,
          'status',
          `状态: ${event.statusText}`,
        );
      }
      break;
    }
    case 'compact_boundary':
      next.recentEvents = pushEvent(
        prev.recentEvents,
        'memory',
        event.summary || traceTitle(event),
      );
      break;
    case 'raw_sdk_event':
      if (event.displayLevel === 'primary') {
        next.recentEvents = pushEvent(
          prev.recentEvents,
          'debug',
          event.summary || traceTitle(event),
        );
      }
      break;
    case 'usage':
      // Token usage is handled at handleStreamEvent level (direct message table update).
      // No streaming state mutation needed.
      break;
  }
}

export interface ChatStreamActionDeps {
  mergeMessages: (existing: Message[], incoming: Message[]) => Message[];
  capThinkingCache: <V>(cache: Record<string, V>) => Record<string, V>;
  isTerminalSystemMessage: (
    message: Pick<Message, 'sender' | 'content'>,
  ) => boolean;
  removeSdkTaskAliases: (
    aliases: Record<string, string>,
    taskId: string,
  ) => Record<string, string>;
}

export function createChatStreamActions(
  set: ChatSet,
  get: ChatGet,
  deps: ChatStreamActionDeps,
): Pick<
  ChatState,
  | 'handleStreamEvent'
  | 'handleWsNewMessage'
  | 'handleAgentNotice'
  | 'handleAgentStatus'
  | 'handleStreamSnapshot'
  | 'handleRunnerState'
  | 'handleRunStarted'
  | 'handleRunFinished'
  | 'handleActiveRunSnapshot'
  | 'clearStreaming'
> {
  return {
    // 处理流式事件
    handleStreamEvent: (chatJid, event, agentId, runId) => {
      // Skip while clearHistory is in-flight
      if (get().clearing[chatJid]) return;

      const runtimeJid = agentId ? `${chatJid}#agent:${agentId}` : chatJid;
      if (!shouldApplyRunScopedPayload(get().activeRuns, runtimeJid, runId)) {
        return;
      }

      // ⓪ text_delta / thinking_delta — rAF batch for both agent and main conversation
      if (
        (event.eventType === 'text_delta' ||
          event.eventType === 'thinking_delta') &&
        (agentId || !event.parentToolUseId)
      ) {
        const key = agentId ? `agent:${agentId}` : `main:${chatJid}`;
        let entry = pendingDeltas.get(key);
        if (
          entry &&
          (entry.runtimeJid !== runtimeJid || entry.runId !== runId)
        ) {
          cancelPendingDelta(key);
          entry = undefined;
        }
        if (entry) {
          // Already have a pending rAF — just accumulate
          if (event.eventType === 'text_delta')
            entry.texts.push(event.text || '');
          else entry.thinkings.push(event.text || '');
          return;
        }
        entry = {
          texts: [],
          thinkings: [],
          raf: 0,
          runtimeJid,
          runId,
        };
        if (event.eventType === 'text_delta')
          entry.texts.push(event.text || '');
        else entry.thinkings.push(event.text || '');
        entry.raf = requestAnimationFrame(() => {
          flushPendingDelta(key, chatJid, agentId, set);
        });
        pendingDeltas.set(key, entry);
        return;
      }

      // ① conversation agent（DB 持久化的）
      if (agentId) {
        if (
          event.eventType === 'status' &&
          event.statusText === 'interrupted'
        ) {
          // 与主会话一致的两阶段处理：先冻结（保留已输出内容），
          // 等 new_message (interrupt_partial) 到达后完成最终清理。
          const key = `agent:${agentId}`;
          const pendingEntry = pendingDeltas.get(key);
          if (pendingEntry) {
            cancelAnimationFrame(pendingEntry.raf);
            flushPendingDelta(key, chatJid, agentId, set);
          }
          set((s) => {
            const frozen = freezeStreamingState(s.agentStreaming[agentId]);
            const nextStreaming = { ...s.agentStreaming };
            if (frozen) {
              nextStreaming[agentId] = frozen;
            } else {
              delete nextStreaming[agentId];
            }
            return {
              agentStreaming: nextStreaming,
              agentWaiting: { ...s.agentWaiting, [agentId]: false },
            };
          });

          // Fallback：10s 后如果 new_message 未到达，强制清除冻结状态
          setTimeout(() => {
            const state = get();
            if (
              state.agentStreaming[agentId]?.interrupted &&
              !state.agentWaiting[agentId]
            ) {
              set((s) => {
                const next = { ...s.agentStreaming };
                delete next[agentId];
                return { agentStreaming: next };
              });
            }
          }, 10_000);
          return;
        }

        // Agent usage is emitted after the sdk_final message. At that point the
        // final-message handler has already cleared agentStreaming and marked the
        // Agent idle, so the generic late-event guard below would otherwise drop
        // the usage event. Patch the persisted final bubble directly before that
        // guard so the duration appears immediately without requiring a reload.
        if (event.eventType === 'usage' && event.usage) {
          const usage = event.usage;
          // THESIS-09: keep the persisted shape aligned with the host writeback
          // (durationMs/numTurns only); the bubble no longer shows token details.
          const tokenUsageJson = JSON.stringify({
            durationMs: usage.durationMs,
            numTurns: usage.numTurns,
          });
          let snapshotMessages: Message[] | null = null;
          let snapshotHasMore = false;
          set((s) => {
            const messages = s.agentMessages[agentId] || [];
            let targetIdx = -1;
            if (event.turnId) {
              for (let i = messages.length - 1; i >= 0; i--) {
                if (
                  messages[i].is_from_me &&
                  messages[i].turn_id === event.turnId &&
                  messages[i].source_kind !== 'sdk_send_message'
                ) {
                  targetIdx = i;
                  break;
                }
              }
            } else {
              for (let i = messages.length - 1; i >= 0; i--) {
                if (
                  messages[i].is_from_me &&
                  messages[i].source_kind !== 'sdk_send_message'
                ) {
                  targetIdx = i;
                  break;
                }
              }
            }
            if (targetIdx < 0) return s;
            const updated = [...messages];
            updated[targetIdx] = {
              ...updated[targetIdx],
              token_usage: tokenUsageJson,
            };
            snapshotMessages = updated;
            snapshotHasMore = !!s.agentHasMore[agentId];
            return {
              agentMessages: { ...s.agentMessages, [agentId]: updated },
            };
          });
          if (snapshotMessages) {
            void saveAgentMessageSnapshot(
              chatJid,
              agentId,
              snapshotMessages,
              snapshotHasMore,
            );
          }
          return;
        }

        set((s) => {
          // Guard: if streaming was already cleared (agent reply received),
          // ignore late-arriving stream events to prevent "thinking" reappearing.
          if (!s.agentStreaming[agentId] && s.agentWaiting[agentId] === false) {
            return s;
          }
          const prev = resolveStreamingPrev(s.agentStreaming[agentId], event);
          const next = { ...prev };
          applyStreamEvent(event, prev, next, MAX_STREAMING_TEXT);
          return { agentStreaming: { ...s.agentStreaming, [agentId]: next } };
        });
        return;
      }

      const ensureSdkTask = (taskId: string, description?: string) => {
        set((s) => {
          const existingTask = s.sdkTasks[taskId];
          const desc = description || existingTask?.description || 'Task';

          return {
            sdkTasks: {
              ...s.sdkTasks,
              [taskId]: {
                chatJid,
                description: desc,
                status: 'running' as const,
                summary: existingTask?.summary,
                startedAt: existingTask?.startedAt || Date.now(),
              },
            },
          };
        });
        resetSdkTaskStaleTimer(set, get, taskId, chatJid, deps);
      };

      const resolveOrBindTaskId = (rawId: string): string => {
        const state = get();
        const resolved = resolveSdkTaskId(state, rawId);
        if (state.sdkTasks[resolved]) return resolved;
        const target = pickSdkTaskAliasTarget(state, chatJid);
        if (target && rawId !== target) {
          set((s) => ({
            sdkTaskAliases: { ...s.sdkTaskAliases, [rawId]: target },
          }));
          return target;
        }
        return resolved;
      };

      const finalizeSdkTask = (
        taskId: string,
        status: 'completed' | 'error',
        summary?: string,
        closeAfterMs = SDK_TASK_AUTO_CLOSE_MS,
      ) => {
        clearSdkTaskStaleTimer(taskId);
        completedSdkTaskIds.add(taskId);
        let targetChatJid: string | null = null;
        set((s) => {
          const existingTask = s.sdkTasks[taskId];
          if (!existingTask) return {};
          const taskChatJid = existingTask.chatJid || chatJid;
          targetChatJid = taskChatJid;
          return {
            sdkTasks: {
              ...s.sdkTasks,
              [taskId]: {
                chatJid: taskChatJid,
                description: existingTask.description,
                status,
                summary: summary ?? existingTask.summary,
              },
            },
          };
        });
        if (targetChatJid) {
          scheduleSdkTaskCleanup(
            set,
            taskId,
            targetChatJid,
            deps,
            closeAfterMs,
          );
        }
      };

      // ② Task tool start（ISSUE-03 归一：Pi 的 Task 终态经 tool_use_start 识别）
      // → 创建/更新虚拟 Agent（SDK Task）
      if (
        event.eventType === 'tool_use_start' &&
        event.toolName === 'Task' &&
        event.toolUseId
      ) {
        ensureSdkTask(
          event.toolUseId!,
          event.taskDescription || event.toolInputSummary,
        );
        // 不 return — 让事件同时落入主对话 streaming（显示 Task 工具卡片）
      }

      if (
        event.eventType === 'task_progress' &&
        (event.toolUseId || event.taskId)
      ) {
        const resolvedTaskId = resolveOrBindTaskId(
          event.toolUseId || event.taskId!,
        );
        // ISSUE-03: terminal subagent lifecycle broadcast — finalize the bound
        // virtual tab exactly like the legacy task_notification lane did.
        if (event.taskStatus === 'completed' || event.taskStatus === 'failed') {
          finalizeSdkTask(
            resolvedTaskId,
            event.taskStatus === 'completed' ? 'completed' : 'error',
            event.summary || event.taskSummary,
          );
        }
        set((s) => {
          const existing = s.sdkTasks[resolvedTaskId];
          if (!existing) return {};
          return {
            sdkTasks: {
              ...s.sdkTasks,
              [resolvedTaskId]: {
                ...existing,
                description: event.taskDescription || existing.description,
                summary: event.summary || event.taskSummary || existing.summary,
              },
            },
          };
        });
      }

      // ④ parentToolUseId 匹配已知 SDK Task → 刷新 stale timer，事件落入主对话 streaming
      if (event.parentToolUseId) {
        const tid = resolveOrBindTaskId(event.parentToolUseId);
        const state = get();
        const knownTask = !!state.sdkTasks[tid];
        if (knownTask) {
          if (completedSdkTaskIds.has(tid)) return;
          resetSdkTaskStaleTimer(set, get, tid, chatJid, deps);
          // 不 return — 让事件落入主对话 streaming（步骤⑥）
        }
      }

      // ⑤ task tool_use_end 兜底：若 task_notification 缺失，仍然收敛状态并自动关闭
      if (event.eventType === 'tool_use_end' && event.toolUseId) {
        const resolvedToolUseId = resolveOrBindTaskId(event.toolUseId);
        const task = get().sdkTasks[resolvedToolUseId];
        if (task && task.status === 'running') {
          finalizeSdkTask(
            resolvedToolUseId,
            // ISSUE-03: the Task tool call itself ends in error when the
            // subagent failed — converge the tab to error, not fake success.
            event.isError === true ? 'error' : 'completed',
            task.summary,
            SDK_TASK_TOOL_END_FALLBACK_CLOSE_MS,
          );
        }
        // fall-through 到主对话处理，移除 activeTools 中的 Task 条目
      }

      // turn 干净结束信号（silent-success：agent 仅用 send_message 旁路回复或最终
      // result 为空，后端不会发 sdk_final new_message 来清 waiting）。直接清除 streaming
      // 与 waiting，避免 spinner/思考动画永久残留。那些 send_message 已作为独立 new_message
      // 在消息列表中，无需保留 streaming 富内容。
      if (event.eventType === 'status' && event.statusText === 'idle') {
        // status:idle predates exact GroupQueue query IDs. While a precise run
        // is active this can be a late event from its predecessor, so only the
        // matching run_finished event may close the waiting state.
        if (get().activeRuns[chatJid]) return;
        const mainKey = `main:${chatJid}`;
        const pendingEntry = pendingDeltas.get(mainKey);
        if (pendingEntry) {
          cancelAnimationFrame(pendingEntry.raf);
          pendingDeltas.delete(mainKey);
        }
        set((s) => {
          if (!s.streaming[chatJid] && s.waiting[chatJid] === false) return s;
          const nextStreaming = { ...s.streaming };
          delete nextStreaming[chatJid];
          const nextPendingThinking = { ...s.pendingThinking };
          delete nextPendingThinking[chatJid];
          return {
            waiting: { ...s.waiting, [chatJid]: false },
            streaming: nextStreaming,
            pendingThinking: nextPendingThinking,
          };
        });
        return;
      }

      // 中断事件：冻结流式 UI（保留已输出文本），等待 new_message 完成最终转换。
      if (event.eventType === 'status' && event.statusText === 'interrupted') {
        // 强制 flush rAF 缓冲：thinking_delta/text_delta 通过 requestAnimationFrame 批处理，
        // 中断信号可能在 rAF 回调执行前到达，导致 thinkingText 仍为空 → hasData=false → 卡片消失。
        const mainKey = `main:${chatJid}`;
        const pendingEntry = pendingDeltas.get(mainKey);
        if (pendingEntry) {
          cancelAnimationFrame(pendingEntry.raf);
          flushPendingDelta(mainKey, chatJid, undefined, set);
        }
        set((s) => {
          const frozen = freezeStreamingState(s.streaming[chatJid]);
          const nextStreaming = { ...s.streaming };
          if (frozen) {
            nextStreaming[chatJid] = frozen;
          } else {
            delete nextStreaming[chatJid];
          }
          const nextPendingThinking = { ...s.pendingThinking };
          delete nextPendingThinking[chatJid];
          return {
            waiting: { ...s.waiting, [chatJid]: false },
            streaming: nextStreaming,
            pendingThinking: nextPendingThinking,
          };
        });

        // Fallback：10s 后如果 new_message 未到达，强制清除冻结状态
        setTimeout(() => {
          const state = get();
          if (
            state.streaming[chatJid]?.interrupted &&
            !state.waiting[chatJid]
          ) {
            set((s) => {
              const next = { ...s.streaming };
              delete next[chatJid];
              return { streaming: next };
            });
          }
        }, 10_000);

        return;
      }

      // ⑤.5 usage 事件 → 实时更新最近一条 AI 消息的 token_usage
      if (event.eventType === 'usage' && event.usage) {
        const usage = event.usage;
        // 构造与 DB 中 token_usage JSON 一致的格式（THESIS-09 只保留耗时与轮数）
        const tokenUsageJson = JSON.stringify({
          durationMs: usage.durationMs,
          numTurns: usage.numTurns,
        });
        set((s) => {
          const msgs = s.messages[chatJid];
          if (!msgs || msgs.length === 0) return s;
          // 优先按 turn_id 找对应正式回复，避免把 usage 绑到 send_message 上
          let targetIdx = -1;
          if (event.turnId) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (
                msgs[i].is_from_me &&
                msgs[i].turn_id === event.turnId &&
                msgs[i].source_kind !== 'sdk_send_message'
              ) {
                targetIdx = i;
                break;
              }
            }
          }
          if (targetIdx < 0) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (
                msgs[i].is_from_me &&
                msgs[i].source_kind !== 'sdk_send_message'
              ) {
                targetIdx = i;
                break;
              }
            }
          }
          if (targetIdx < 0) return s;
          const updated = [...msgs];
          updated[targetIdx] = {
            ...updated[targetIdx],
            token_usage: tokenUsageJson,
          };
          return { messages: { ...s.messages, [chatJid]: updated } };
        });
        // 不 return — usage 事件同时落入主对话 streaming（如需 recentEvents 展示）
      }

      // ⑥ 主对话 streaming — 使用 applyStreamEvent 共享函数
      set((s) => {
        // If streaming state was already cleared (final message received),
        // ignore late-arriving stream events to prevent "thinking" from reappearing.
        if (!s.streaming[chatJid] && s.waiting[chatJid] === false) {
          return s;
        }
        // 冻结的中断状态不接收新事件（如 usage），防止 waiting 被改回 true
        if (s.streaming[chatJid]?.interrupted) {
          return s;
        }
        const prev = resolveStreamingPrev(s.streaming[chatJid], event);
        const next = { ...prev };
        applyStreamEvent(event, prev, next, MAX_STREAMING_TEXT);
        saveStreamingToSession(chatJid, next);
        return {
          waiting: { ...s.waiting, [chatJid]: true },
          streaming: { ...s.streaming, [chatJid]: next },
        };
      });
    },

    // 通过 WebSocket new_message 事件立即添加消息（避免轮询延迟导致消息"丢失"）
    handleWsNewMessage: (chatJid, wsMsg, agentId?, source?) => {
      if (!wsMsg || !wsMsg.id) return;
      // Skip while clearHistory is in-flight to prevent race re-injection
      if (get().clearing[chatJid]) return;

      const msg: Message = {
        id: wsMsg.id,
        chat_jid: wsMsg.chat_jid || chatJid,
        sender: wsMsg.sender || '',
        sender_name: wsMsg.sender_name || '',
        content: wsMsg.content || '',
        timestamp: wsMsg.timestamp || new Date().toISOString(),
        is_from_me: wsMsg.is_from_me ?? false,
        attachments: wsMsg.attachments,
        token_usage: wsMsg.token_usage,
        turn_id: wsMsg.turn_id ?? null,
        session_id: wsMsg.session_id ?? null,
        source_kind: wsMsg.source_kind ?? null,
        finalization_reason: wsMsg.finalization_reason ?? null,
        delivery_mode: wsMsg.delivery_mode ?? null,
        delivery_status: wsMsg.delivery_status ?? null,
        delivery_run_id: wsMsg.delivery_run_id ?? null,
        delivery_updated_at: wsMsg.delivery_updated_at ?? null,
      };
      const isProactiveUtterance =
        msg.is_from_me &&
        msg.sender !== '__system__' &&
        source !== 'scheduled_task' &&
        msg.source_kind === 'sdk_send_message';

      // Route to agentMessages if this is a conversation agent message
      if (agentId) {
        let snapshotMessages: Message[] | null = null;
        let snapshotHasMore = false;
        let didReceiveProactiveUtterance = false;
        set((s) => {
          const existing = s.agentMessages[agentId] || [];
          const isNewMessage = !existing.some((item) => item.id === msg.id);
          const updated = deps.mergeMessages(existing, [msg]);
          snapshotMessages = updated;
          snapshotHasMore = !!s.agentHasMore[agentId];
          const isAgentReply =
            msg.is_from_me &&
            msg.sender !== '__system__' &&
            msg.source_kind !== 'sdk_send_message';
          const exactRunActive = !!s.activeRuns[`${chatJid}#agent:${agentId}`];

          const nextAgentStreaming = isAgentReply
            ? exactRunActive
              ? s.agentStreaming
              : (() => {
                  const n = { ...s.agentStreaming };
                  delete n[agentId];
                  return n;
                })()
            : s.agentStreaming;

          // For user messages (non-reply), set agentWaiting=true so subsequent
          // streaming events are accepted.  This handles messages injected from
          // Feishu which doesn't go through sendAgentMessage().
          const nextAgentWaiting = isAgentReply
            ? {
                ...s.agentWaiting,
                [agentId]: exactRunActive,
              }
            : !msg.is_from_me
              ? { ...s.agentWaiting, [agentId]: true }
              : s.agentWaiting;
          const isHidden = typeof document !== 'undefined' && document.hidden;
          const isOtherConversation =
            s.currentGroup !== chatJid || s.activeAgentTab[chatJid] !== agentId;
          didReceiveProactiveUtterance = isNewMessage && isProactiveUtterance;
          const nextUnread =
            didReceiveProactiveUtterance && (isHidden || isOtherConversation)
              ? {
                  ...s.unreadReplies,
                  [chatJid]: (s.unreadReplies[chatJid] || 0) + 1,
                }
              : s.unreadReplies;
          const currentAgents = s.agents[chatJid];
          const nextAgents = currentAgents?.map((agent) =>
            agent.id === agentId
              ? {
                  ...agent,
                  last_active_at: msg.timestamp,
                  latest_message: {
                    content: msg.content,
                    timestamp: msg.timestamp,
                  },
                }
              : agent,
          );

          return {
            agentMessages: { ...s.agentMessages, [agentId]: updated },
            agentWaiting: nextAgentWaiting,
            agentStreaming: nextAgentStreaming,
            unreadReplies: nextUnread,
            ...(nextAgents
              ? { agents: { ...s.agents, [chatJid]: nextAgents } }
              : {}),
          };
        });
        if (snapshotMessages) {
          void saveAgentMessageSnapshot(
            chatJid,
            agentId,
            snapshotMessages,
            snapshotHasMore,
          );
        }
        if (didReceiveProactiveUtterance) {
          const groupName = get().groups[chatJid]?.name || '对话';
          const preview = msg.content ? msg.content.slice(0, 80) : '';
          notifyIfHidden(groupName, preview || '收到新消息');
        }
        return;
      }

      // 闭包外标志：set() 内部计算后传出，用于驱动通知逻辑（避免重复判断条件）
      let didFinalizeAssistant = false;
      let didReceiveProactiveUtterance = false;

      // 强制 flush rAF 缓冲：finalize 会 delete streaming 并把 thinkingText 转存
      // thinkingCache。若某轮最后一帧 thinking_delta/text_delta 仍卡在 pendingDeltas
      // （页面隐藏时 rAF 被节流），不先 flush 会随 streaming 删除而丢失。
      // 与中断路径（status:interrupted）和 agent-status 路径对称。
      {
        const mainKey = `main:${chatJid}`;
        const pendingEntry = pendingDeltas.get(mainKey);
        if (pendingEntry) {
          cancelAnimationFrame(pendingEntry.raf);
          flushPendingDelta(mainKey, chatJid, undefined, set);
        }
      }

      set((s) => {
        const existing = s.messages[chatJid] || [];
        const isNewMessage = !existing.some((item) => item.id === msg.id);

        // 消息已存在时保留原顺序，仅执行状态收尾（清 waiting/streaming）
        const updated = deps.mergeMessages(existing, [msg]);
        didReceiveProactiveUtterance = isNewMessage && isProactiveUtterance;

        const isAgentReply =
          msg.is_from_me &&
          msg.sender !== '__system__' &&
          source !== 'scheduled_task' &&
          msg.source_kind !== 'sdk_send_message';
        const isSystemError = deps.isTerminalSystemMessage(msg);
        const shouldFinalizeAssistant =
          isAgentReply &&
          (msg.source_kind === 'sdk_final' ||
            msg.source_kind === 'interrupt_partial' ||
            msg.source_kind === null ||
            msg.source_kind === undefined ||
            msg.source_kind === 'legacy');

        if (shouldFinalizeAssistant || isSystemError) {
          if (shouldFinalizeAssistant) didFinalizeAssistant = true;

          // Agent 回复或系统错误：立即清除流式状态和等待标志，转移 thinking 缓存
          const exactRunActive = !!s.activeRuns[chatJid];
          const streamState = s.streaming[chatJid];
          const thinkingText =
            isAgentReply && !exactRunActive
              ? streamState?.thinkingText || s.pendingThinking[chatJid]
              : undefined;
          const thinkingDuration =
            isAgentReply && !exactRunActive
              ? (streamState?.thinkingDurationMs ??
                s.pendingThinkingDuration[chatJid])
              : undefined;
          const nextStreaming = { ...s.streaming };
          if (exactRunActive) {
            // The exact terminal for the previous reply has already started a
            // replacement attempt. Preserve that replacement's stream.
          } else {
            delete nextStreaming[chatJid];
          }
          const nextPending = { ...s.pendingThinking };
          const nextPendingDur = { ...s.pendingThinkingDuration };
          if (!exactRunActive) {
            delete nextPending[chatJid];
            delete nextPendingDur[chatJid];
          }

          // 未读计数：页面隐藏或不在当前对话时增加
          const isHidden = typeof document !== 'undefined' && document.hidden;
          const isOtherChat = s.currentGroup !== chatJid;
          const nextUnread =
            (isHidden || isOtherChat) && shouldFinalizeAssistant
              ? {
                  ...s.unreadReplies,
                  [chatJid]: (s.unreadReplies[chatJid] || 0) + 1,
                }
              : s.unreadReplies;

          return {
            messages: { ...s.messages, [chatJid]: updated },
            waiting: {
              ...s.waiting,
              [chatJid]: exactRunActive,
            },
            streaming: nextStreaming,
            pendingThinking: nextPending,
            pendingThinkingDuration: nextPendingDur,
            unreadReplies: nextUnread,
            ...(thinkingText
              ? {
                  thinkingCache: deps.capThinkingCache({
                    ...s.thinkingCache,
                    [msg.id]: thinkingText,
                  }),
                }
              : {}),
            ...(thinkingDuration != null
              ? {
                  thinkingDurationCache: deps.capThinkingCache({
                    ...s.thinkingDurationCache,
                    [msg.id]: thinkingDuration,
                  }),
                }
              : {}),
          };
        }

        // A direct human message is also the earliest cross-tab/IM signal that a
        // new logical run is about to start. Do not wait for the first Claude
        // stream event: warm runners can spend noticeable time preparing context
        // and previously left secondary tabs looking idle during that window.
        const startsDirectRun =
          !msg.is_from_me &&
          msg.delivery_status !== 'queued' &&
          msg.delivery_status !== 'promoting' &&
          msg.delivery_status !== 'cancelled';
        const isHidden = typeof document !== 'undefined' && document.hidden;
        const isOtherChat =
          s.currentGroup !== chatJid || !!s.activeAgentTab[chatJid];
        const nextUnread =
          didReceiveProactiveUtterance && (isHidden || isOtherChat)
            ? {
                ...s.unreadReplies,
                [chatJid]: (s.unreadReplies[chatJid] || 0) + 1,
              }
            : s.unreadReplies;
        return {
          messages: { ...s.messages, [chatJid]: updated },
          unreadReplies: nextUnread,
          ...(startsDirectRun
            ? { waiting: { ...s.waiting, [chatJid]: true } }
            : {}),
        };
      });

      // 对话完成通知：复用 set() 内部的 shouldFinalizeAssistant 判断结果
      if (didFinalizeAssistant) {
        const groupName = get().groups[chatJid]?.name || '对话';
        const preview = msg.content ? msg.content.slice(0, 80) : '';
        notifyIfHidden(groupName, preview || '收到新回复');
        if (typeof document !== 'undefined' && !document.hidden) {
          showNotificationPromptToast();
        }
      }
      if (didReceiveProactiveUtterance) {
        const groupName = get().groups[chatJid]?.name || '对话';
        const preview = msg.content ? msg.content.slice(0, 80) : '';
        notifyIfHidden(groupName, preview || '收到新消息');
      }

      // query_interrupted 仅作为视觉分隔线，不清理流式状态。
      // 流式状态由 status:interrupted（冻结）→ interrupt_partial（转正）两阶段处理。
      // 兜底：20s 后若流式状态仍未清理（如 status:interrupted 或 interrupt_partial 丢失），
      // 强制清理 streaming 和 waiting，防止 UI 永久卡死。
      if (isInterruptSystemMessage(msg) && get().streaming[chatJid]) {
        setTimeout(() => {
          const state = get();
          // 只清除仍处于中断冻结的状态；如果已被清理或已被新查询覆盖则跳过
          if (state.streaming[chatJid]?.interrupted) {
            set((s) => {
              if (!s.streaming[chatJid]?.interrupted) return s;
              const next = { ...s.streaming };
              delete next[chatJid];
              return {
                streaming: next,
                waiting: { ...s.waiting, [chatJid]: false },
              };
            });
          }
        }, 20_000);
      }
    },

    // agent_reply(notice) 警告：仅做本地展示，不落库、不参与流式/等待状态清理。
    // MessageList 对未知 __system__ 内容按 divider 样式原样渲染文本。
    handleAgentNotice: (chatJid, text) => {
      const notice: Message = {
        id: `local-notice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chat_jid: chatJid,
        sender: '__system__',
        sender_name: '系统',
        content: text,
        timestamp: new Date().toISOString(),
        is_from_me: false,
      };
      set((s) => ({
        messages: {
          ...s.messages,
          [chatJid]: [...(s.messages[chatJid] || []), notice],
        },
      }));
      if (get().currentGroup !== chatJid) {
        showToast('系统提示', text);
      }
    },

    // 处理子 Agent 状态变更事件
    handleAgentStatus: (
      chatJid,
      agentId,
      status,
      name,
      prompt,
      resultSummary?,
      kind?,
      titleGenerating?,
    ) => {
      set((s) => {
        const existing = s.agents[chatJid] || [];

        // '__removed__' signal: agent has been cleaned up, remove from list
        if (resultSummary === '__removed__') {
          clearSdkTaskCleanupTimer(agentId);
          clearSdkTaskStaleTimer(agentId);
          clearDbTaskAgentCleanupTimer(agentId);
          const filtered = existing.filter((a) => a.id !== agentId);
          const nextAgentStreaming = { ...s.agentStreaming };
          delete nextAgentStreaming[agentId];
          const nextActiveTab = { ...s.activeAgentTab };
          if (nextActiveTab[chatJid] === agentId) nextActiveTab[chatJid] = null;
          const nextSdkTasks = { ...s.sdkTasks };
          delete nextSdkTasks[agentId];
          const nextSdkTaskAliases = deps.removeSdkTaskAliases(
            s.sdkTaskAliases,
            agentId,
          );
          // Clean up conversation agent state
          const nextAgentMessages = { ...s.agentMessages };
          delete nextAgentMessages[agentId];
          const nextAgentWaiting = { ...s.agentWaiting };
          delete nextAgentWaiting[agentId];
          const nextAgentHasMore = { ...s.agentHasMore };
          delete nextAgentHasMore[agentId];
          return {
            agents: { ...s.agents, [chatJid]: filtered },
            agentStreaming: nextAgentStreaming,
            activeAgentTab: nextActiveTab,
            sdkTasks: nextSdkTasks,
            sdkTaskAliases: nextSdkTaskAliases,
            agentMessages: nextAgentMessages,
            agentWaiting: nextAgentWaiting,
            agentHasMore: nextAgentHasMore,
          };
        }

        const idx = existing.findIndex((a) => a.id === agentId);
        const resolvedKind = kind || (idx >= 0 ? existing[idx].kind : 'task');
        const previous = idx >= 0 ? existing[idx] : undefined;
        const agentInfo: AgentInfo = {
          ...previous,
          id: agentId,
          name,
          prompt,
          status,
          kind: resolvedKind,
          created_at: previous?.created_at || new Date().toISOString(),
          completed_at:
            status === 'completed' || status === 'error'
              ? new Date().toISOString()
              : undefined,
          result_summary: resultSummary,
          title_generating:
            typeof titleGenerating === 'boolean'
              ? titleGenerating
              : previous?.title_generating,
        };
        const updated =
          idx >= 0
            ? existing.map((a, i) => (i === idx ? agentInfo : a))
            : [...existing, agentInfo];

        // Clean up agent streaming if not actively running
        const nextAgentStreaming = { ...s.agentStreaming };
        const exactAgentRunActive =
          !!s.activeRuns[`${chatJid}#agent:${agentId}`];
        if (status !== 'running' && !exactAgentRunActive) {
          delete nextAgentStreaming[agentId];
        }
        const nextSdkTasks = { ...s.sdkTasks };
        let nextSdkTaskAliases = { ...s.sdkTaskAliases };
        if (resolvedKind === 'task') {
          if (status !== 'running') {
            completedSdkTaskIds.add(agentId);
            clearSdkTaskCleanupTimer(agentId);
            clearSdkTaskStaleTimer(agentId);
            delete nextSdkTasks[agentId];
            nextSdkTaskAliases = deps.removeSdkTaskAliases(
              nextSdkTaskAliases,
              agentId,
            );
            // 自动清理已完成的 DB task agent（延迟移除，让用户看到完成状态）
            scheduleDbTaskAgentCleanup(set, agentId, chatJid);
          } else {
            // Task 回到 running 状态，取消 pending 的清理定时器
            clearDbTaskAgentCleanupTimer(agentId);
            if (nextSdkTasks[agentId]) {
              nextSdkTasks[agentId] = {
                ...nextSdkTasks[agentId],
                chatJid,
                description: prompt,
                status: 'running',
              };
            }
          }
        }
        // Spawn agents are fire-and-forget: auto-remove from frontend state after completion
        if (
          resolvedKind === 'spawn' &&
          (status === 'completed' || status === 'error')
        ) {
          scheduleDbTaskAgentCleanup(set, agentId, chatJid);
        }

        return {
          agents: { ...s.agents, [chatJid]: updated },
          agentStreaming: nextAgentStreaming,
          sdkTasks: nextSdkTasks,
          sdkTaskAliases: nextSdkTaskAliases,
        };
      });
    },

    // WS 重连时接收后端推送的流式快照，恢复 StreamingDisplay
    handleStreamSnapshot: (chatJid, snapshot, agentId, runId) => {
      const runtimeJid = agentId ? `${chatJid}#agent:${agentId}` : chatJid;
      const restored: StreamingState = {
        ...DEFAULT_STREAMING_STATE,
        partialText: snapshot.partialText || '',
        thinkingText: snapshot.thinkingText || '',
        activeTools: (snapshot.activeTools || []).map((t) => ({
          toolName: t.toolName,
          toolUseId: t.toolUseId,
          startTime: t.startTime,
          toolInputSummary: t.toolInputSummary,
          parentToolUseId: t.parentToolUseId,
        })),
        recentEvents: (
          (snapshot.recentEvents || []) as StreamingTimelineEvent[]
        ).filter(isUserVisibleTimelineEvent),
        traceEvents: (snapshot.traceEvents || []).filter(
          isUserVisibleTraceEvent,
        ),
        taskStates: snapshot.taskStates || {},
        systemStatus: snapshot.systemStatus || null,
        isThinking: snapshot.isThinking ?? false,
        turnId: snapshot.turnId,
      };

      if (agentId) {
        // Agent-specific snapshot → restore agentStreaming + agentWaiting
        set((s) => {
          if (!shouldApplyRunScopedPayload(s.activeRuns, runtimeJid, runId)) {
            return s;
          }
          return {
            agentWaiting: { ...s.agentWaiting, [agentId]: true },
            agentStreaming: { ...s.agentStreaming, [agentId]: restored },
          };
        });
      } else {
        // Main conversation snapshot
        set((s) => {
          if (!shouldApplyRunScopedPayload(s.activeRuns, runtimeJid, runId)) {
            return s;
          }
          return {
            waiting: { ...s.waiting, [chatJid]: true },
            streaming: { ...s.streaming, [chatJid]: restored },
          };
        });
      }
    },

    // Process lifecycle is sidebar-only. A warm conversation process may be
    // running while no query exists, so runner_state must never own waiting.
    handleRunnerState: (chatJid, state) => {
      if (chatJid.includes('#agent:')) return;
      if (state === 'idle') {
        // Process teardown still owns cleanup of process-scoped SDK task tabs.
        const currentAgents = get().agents[chatJid] || [];
        const hasTaskAgents = currentAgents.some((a) => a.kind === 'task');
        if (hasTaskAgents) {
          set((s) => {
            const existing = s.agents[chatJid] || [];
            const filtered = existing.filter((a) => a.kind !== 'task');
            return { agents: { ...s.agents, [chatJid]: filtered } };
          });
        }
      }
    },

    handleRunStarted: (chatJid, runId) => {
      // Older servers may omit runId. Keep their stream events functional, but
      // only exact IDs enter the fenced lifecycle map.
      if (!runId) return;
      const marker = '#agent:';
      const markerIndex = chatJid.indexOf(marker);
      const agentId =
        markerIndex >= 0 ? chatJid.slice(markerIndex + marker.length) : null;
      if (get().activeRuns[chatJid]?.runId !== runId) {
        cancelPendingDeltaForRuntime(chatJid);
      }
      set((s) => {
        const replacingAttempt = s.activeRuns[chatJid]?.runId !== runId;
        const activeRuns = applyRunStarted(s.activeRuns, {
          chatJid,
          runId,
          startedAt: new Date().toISOString(),
          phase: 'preparing',
        });
        if (agentId) {
          const nextStreaming = { ...s.agentStreaming };
          if (replacingAttempt) delete nextStreaming[agentId];
          return {
            activeRuns,
            agentWaiting: { ...s.agentWaiting, [agentId]: true },
            agentStreaming: nextStreaming,
          };
        }
        const nextStreaming = { ...s.streaming };
        if (replacingAttempt) {
          delete nextStreaming[chatJid];
          clearStreamingFromSession(chatJid);
        }
        return {
          activeRuns,
          waiting: { ...s.waiting, [chatJid]: true },
          streaming: nextStreaming,
        };
      });
    },

    handleRunFinished: (chatJid, runId) => {
      const marker = '#agent:';
      const markerIndex = chatJid.indexOf(marker);
      const agentId =
        markerIndex >= 0 ? chatJid.slice(markerIndex + marker.length) : null;
      if (get().activeRuns[chatJid]?.runId !== runId) return;
      cancelPendingDeltaForRuntime(chatJid);
      set((s) => {
        const finished = applyRunFinished(s.activeRuns, chatJid, runId);
        // A terminal event from an old attempt must not touch its replacement.
        if (!finished.applied) return s;
        if (agentId) {
          const nextStreaming = { ...s.agentStreaming };
          delete nextStreaming[agentId];
          return {
            activeRuns: finished.runs,
            agentWaiting: { ...s.agentWaiting, [agentId]: false },
            agentStreaming: nextStreaming,
          };
        }
        const nextStreaming = { ...s.streaming };
        delete nextStreaming[chatJid];
        const nextPendingThinking = { ...s.pendingThinking };
        delete nextPendingThinking[chatJid];
        const nextPendingThinkingDuration = {
          ...s.pendingThinkingDuration,
        };
        delete nextPendingThinkingDuration[chatJid];
        clearStreamingFromSession(chatJid);
        return {
          activeRuns: finished.runs,
          waiting: { ...s.waiting, [chatJid]: false },
          streaming: nextStreaming,
          pendingThinking: nextPendingThinking,
          pendingThinkingDuration: nextPendingThinkingDuration,
        };
      });
    },

    handleActiveRunSnapshot: (runs, queuedChatJids = []) => {
      // The server sends this before stream snapshots on every WS connection. It
      // is authoritative: absent/replaced attempts are no longer running, and
      // their local projection must be gone before the canonical snapshot lands.
      const authoritative = runsFromAuthoritativeSnapshot(runs);
      const previous = get().activeRuns;
      for (const [jid, oldRun] of Object.entries(previous)) {
        if (authoritative[jid]?.runId !== oldRun.runId) {
          cancelPendingDeltaForRuntime(jid);
        }
      }
      set((s) => {
        const nextWaiting: Record<string, boolean> = {};
        const nextAgentWaiting: Record<string, boolean> = {};
        const nextStreaming = { ...s.streaming };
        const nextAgentStreaming = { ...s.agentStreaming };
        const nextPendingThinking = { ...s.pendingThinking };
        const nextPendingThinkingDuration = {
          ...s.pendingThinkingDuration,
        };

        for (const jid of Object.keys(nextStreaming)) {
          if (
            shouldDiscardStreamForAuthoritativeRun(previous, authoritative, jid)
          ) {
            delete nextStreaming[jid];
          }
        }
        for (const agentId of Object.keys(s.agentWaiting)) {
          const suffix = `#agent:${agentId}`;
          const previousJid = Object.keys(previous).find((jid) =>
            jid.endsWith(suffix),
          );
          const authoritativeJid = Object.keys(authoritative).find((jid) =>
            jid.endsWith(suffix),
          );
          if (
            !authoritativeJid ||
            !previousJid ||
            previous[previousJid]?.runId !==
              authoritative[authoritativeJid]?.runId
          ) {
            delete nextAgentStreaming[agentId];
          }
        }
        for (const run of Object.values(authoritative)) {
          const marker = '#agent:';
          const markerIndex = run.chatJid.indexOf(marker);
          if (markerIndex >= 0) {
            nextAgentWaiting[run.chatJid.slice(markerIndex + marker.length)] =
              true;
          } else {
            nextWaiting[run.chatJid] = true;
          }
        }
        // Queued chats have no run identity, so they never enter activeRuns and
        // never expect a run_finished. They still need the wait state, otherwise
        // reloading while a message sits behind a busy runner shows an idle
        // composer. The next authoritative snapshot recomputes this from scratch.
        const queuedWaitKeys = waitKeysForQueuedChats(queuedChatJids);
        for (const jid of queuedWaitKeys.waiting) nextWaiting[jid] = true;
        for (const agentId of queuedWaitKeys.agentWaiting) {
          nextAgentWaiting[agentId] = true;
        }
        for (const jid of Object.keys(s.streaming)) {
          if (!authoritative[jid]) clearStreamingFromSession(jid);
        }
        for (const jid of Object.keys(previous)) {
          if (jid.includes('#agent:') || authoritative[jid]) continue;
          delete nextPendingThinking[jid];
          delete nextPendingThinkingDuration[jid];
        }
        return {
          activeRuns: authoritative,
          waiting: nextWaiting,
          agentWaiting: nextAgentWaiting,
          streaming: nextStreaming,
          agentStreaming: nextAgentStreaming,
          pendingThinking: nextPendingThinking,
          pendingThinkingDuration: nextPendingThinkingDuration,
        };
      });
    },

    // 清除流式状态（保留仍在运行的后台 SDK Task 的 agentStreaming）
    clearStreaming: (chatJid, options) => {
      // Cancel any pending rAF for this chatJid to prevent stale flushes
      const mainKey = `main:${chatJid}`;
      const mainEntry = pendingDeltas.get(mainKey);
      if (mainEntry) {
        cancelAnimationFrame(mainEntry.raf);
        pendingDeltas.delete(mainKey);
      }
      clearStreamingFromSession(chatJid);
      set((s) => {
        const next = { ...s.streaming };
        const thinkingText = next[chatJid]?.thinkingText;
        const thinkingDur = next[chatJid]?.thinkingDurationMs;
        const preserveThinking = options?.preserveThinking !== false;
        const nextPendingThinking = { ...s.pendingThinking };
        const nextPendingThinkingDuration = { ...s.pendingThinkingDuration };
        delete next[chatJid];
        if (preserveThinking && thinkingText) {
          nextPendingThinking[chatJid] = thinkingText;
          if (thinkingDur != null)
            nextPendingThinkingDuration[chatJid] = thinkingDur;
          else delete nextPendingThinkingDuration[chatJid];
        } else {
          delete nextPendingThinking[chatJid];
          delete nextPendingThinkingDuration[chatJid];
        }

        // 收集该 chatJid 下仍在运行的 SDK Task
        const runningSet = new Set<string>();
        for (const [taskId, task] of Object.entries(s.sdkTasks)) {
          if (task.chatJid === chatJid && task.status === 'running') {
            runningSet.add(taskId);
          }
        }

        // 清理已结束 task 的 agentStreaming（无论是否有运行中的 task）
        const nextAgentStreaming = { ...s.agentStreaming };
        let agentStreamingChanged = false;
        for (const [taskId, task] of Object.entries(s.sdkTasks)) {
          if (
            task.chatJid === chatJid &&
            !runningSet.has(taskId) &&
            nextAgentStreaming[taskId]
          ) {
            delete nextAgentStreaming[taskId];
            agentStreamingChanged = true;
          }
        }
        // 同时清理 agents[] 中已完成的 conversation agent 的 agentStreaming
        for (const agent of s.agents[chatJid] || []) {
          if (agent.status !== 'running' && nextAgentStreaming[agent.id]) {
            delete nextAgentStreaming[agent.id];
            agentStreamingChanged = true;
          }
        }

        return {
          waiting: { ...s.waiting, [chatJid]: false },
          streaming: next,
          pendingThinking: nextPendingThinking,
          pendingThinkingDuration: nextPendingThinkingDuration,
          ...(agentStreamingChanged
            ? { agentStreaming: nextAgentStreaming }
            : {}),
        };
      });
    },
  };
}
