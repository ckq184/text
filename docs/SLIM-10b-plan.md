# SLIM-10b 外移 chat store 的流式引擎与事件动作

## 1. 目标

把 `web/src/stores/chat.ts` 的流式引擎 helper、模块级流式状态（timer/Map/
sessionStorage/rAF 缓冲）和 10 个事件/运行态动作搬进新模块
`web/src/stores/chat-stream.ts`，通过工厂函数注入 `set`、`get` 与 4 个既有
helper。行为、日志、事件顺序、timer 延时、sessionStorage key 与注释零变化；
5 个测试只改源码读取路径，断言一条不动。

## 2. 基线

- 仓库：`text-repo`
- 基线提交：`bacefa182306259a9c173253c540781709801c0a`（SLIM-10a 合入点）
- 分支：`claude/slim-10b-chat-stream`（worktree
  `.claude/worktrees/slim-10b`）
- 基线门禁：`npm run verify` 6/6，404 文件 / 3,331 通过 / 23 跳过
- 基线行数：`web/src/stores/chat.ts` 3,677 行

## 3. 搬运符号清单（按符号定位，不按行号）

### 3.1 helper 与模块级状态

| 符号                                                                        | 基线行             | 说明                                |
| --------------------------------------------------------------------------- | ------------------ | ----------------------------------- |
| `markThinkingStarted` / `markThinkingEnded`                                 | 274 / 284          | 思考计时                            |
| `DEFAULT_STREAMING_STATE`                                                   | 495                | 流式默认态                          |
| `freezeStreamingState`                                                      | 529                | 中断冻结                            |
| `resolveStreamingPrev`                                                      | 558                | turnId 切换重置                     |
| `MAX_STREAMING_TEXT` 等 8 个常量                                            | 572-579            | 文本/日志/trace/tail/SDK timer 上限 |
| `sdkTaskCleanupTimers` / `sdkTaskStaleTimers`                               | 580 / 581          | 模块级 timer Map                    |
| `completedSdkTaskIds`                                                       | 584                | 已完成 SDK Task 防重                |
| `DB_TASK_AGENT_AUTO_CLEAN_MS` / `dbTaskAgentCleanupTimers`                  | 587 / 588          | DB task agent 自动清理              |
| `STREAMING_STORAGE_KEY` / `streamingSaveTimers`                             | 595 / 596          | sessionStorage 持久化               |
| `isInternalLifecycleStatus`                                                 | 598                | 生命周期状态过滤                    |
| `isUserVisibleTimelineEvent` / `isUserVisibleTraceEvent`                    | 607 / 611          | 用户可见过滤                        |
| `saveStreamingToSession` / `clearStreamingFromSession`                      | 616 / 668          | 延迟 500ms 落 `hc_streaming`        |
| `PendingDelta` / `pendingDeltas`                                            | 691 / 698          | rAF 批处理缓冲                      |
| `cancelPendingDelta` / `cancelPendingDeltaForRuntime` / `flushPendingDelta` | 700 / 707 / 713    | rAF 取消与落盘                      |
| `scheduleDbTaskAgentCleanup` / `clearDbTaskAgentCleanupTimer`               | 803 / 826          | DB task agent 定时器                |
| `resolveSdkTaskId` / `pickSdkTaskAliasTarget`                               | 846 / 854          | SDK Task alias 解析                 |
| `isInterruptSystemMessage`                                                  | 889                | query_interrupted 判定              |
| `clearSdkTaskCleanupTimer` / `clearSdkTaskStaleTimer`                       | 897 / 905          | SDK timer 清理                      |
| `resetSdkTaskStaleTimer` / `doSdkTaskCleanup` / `scheduleSdkTaskCleanup`    | 917 / 946 / 965    | SDK Task 迟到事件收敛               |
| `pushEvent` / `tail` / `traceKind` / `traceTitle` / `pushTrace`             | 978-1058           | 时间线/轨迹                         |
| `taskIdFromEvent` / `ensureTaskRuntime` / `updateTaskRuntime`               | 1060 / 1068 / 1092 | 子任务运行态                        |
| `applyStreamEvent`                                                          | 1177               | 单事件应用到 StreamingState         |

### 3.2 10 个动作

| 动作                      | 基线行 |
| ------------------------- | ------ |
| `handleStreamEvent`       | 2240   |
| `handleWsNewMessage`      | 2686   |
| `handleAgentNotice`       | 2981   |
| `handleAgentStatus`       | 3003   |
| `handleStreamSnapshot`    | 3348   |
| `handleRunnerState`       | 3398   |
| `handleRunStarted`        | 3414   |
| `handleRunFinished`       | 3455   |
| `handleActiveRunSnapshot` | 3494   |
| `clearStreaming`          | 3579   |

动作前的 `// 处理流式事件` 等注释随动作一起搬。

### 3.3 留在 `chat.ts`

`mergeMessagesChronologically`、`MAX_THINKING_CACHE_SIZE`、
`loadMessagesInFlight`、`capThinkingCache`、`retainThinkingCacheForMessages`、
`STALE_WAITING_NO_DATA_MS`、`STALE_WAITING_WITH_DATA_MS`、
`shouldRecoverStaleWaiting`、`removeSdkTaskAliases`、`isTerminalSystemMessage`、
`restoreActiveState`、全部流式类型定义（`Message`、`StreamingState`、
`StreamingTimelineEvent`、`StreamingTraceEvent`、`StreamingTaskRuntimeState`、
`StreamSnapshotData`、`ActiveRunSnapshotData`）以及其余主消息 CRUD、
follow-up、IM、drafts/unread、`ChatState` 与 store 组装。

`StreamingTimelineEvent`、`StreamSnapshotData`、`ActiveRunSnapshotData` 只加
`export` 关键字，定义不动。

## 4. 新模块与依赖注入

`web/src/stores/chat-stream.ts` 导出：

- `ChatStreamActionDeps`（4 项注入）；
- `createChatStreamActions(set, get, deps)`，返回 10 个动作的
  `Pick<ChatState, ...>`；
- 反向供 `chat.ts` 使用的 `clearStreamingFromSession`、
  `clearSdkTaskCleanupTimer`、`clearSdkTaskStaleTimer`；
- 其余 helper 模块私有。

| 原 helper 调用                      | 注入后的调用                        |
| ----------------------------------- | ----------------------------------- |
| `mergeMessagesChronologically(...)` | `deps.mergeMessages(...)`           |
| `capThinkingCache(...)`             | `deps.capThinkingCache(...)`        |
| `isTerminalSystemMessage(...)`      | `deps.isTerminalSystemMessage(...)` |
| `removeSdkTaskAliases(...)`         | `deps.removeSdkTaskAliases(...)`    |

依赖方向：`chat-stream.ts` 对 `./chat` 只允许 `import type`，无运行时反向依赖。

### 4.1 勘察发现的接线例外（任务书未覆盖，需在交付中说明）

1. **`interruptQuery` 仍直接访问 `pendingDeltas`**（基线 1814-1817）。该动作不在
   本批 10 个动作内，但自检要求 `chat.ts` 不再含 `pendingDeltas`。处置：把
   `cancelPendingDelta` 一并导出，`interruptQuery` 的
   `cancelAnimationFrame(entry.raf); pendingDeltas.delete(key)` 替换为
   `cancelPendingDelta(key)`——语义逐字等价，最小差异。这与任务书 §2.6“其余
   helper 保持模块私有”冲突，按“消除 `chat.ts` 中的 `pendingDeltas`/rAF 原语”
   优先，并作为任务书偏差记录。
2. **`tests/web-refresh-lifecycle-contract.test.ts` 有 4 处
   `read('web/src/stores/chat.ts')`**（任务书写“三处”）。第 4 处
   （`runner process state no longer owns query snapshot cleanup`）断言
   `applyRunFinished` / `exactRunActive`，两者都随本批搬走，必须拼接读取。
   5 个测试文件的 store 读取全部改为两文件拼接，断言零增删。

## 5. timer helper 的 deps 透传

`doSdkTaskCleanup` 需要 `removeSdkTaskAliases`，按任务书把 `deps` 线程传下去：

```ts
function resetSdkTaskStaleTimer(set, get, taskId, chatJid, deps);
function doSdkTaskCleanup(set, taskId, chatJid, deps);
function scheduleSdkTaskCleanup(
  set,
  taskId,
  chatJid,
  deps,
  delayMs = SDK_TASK_AUTO_CLOSE_MS,
);
```

调用点同步改为 `resetSdkTaskStaleTimer(set, get, ..., deps)`、
`scheduleSdkTaskCleanup(set, taskId, targetChatJid, deps, closeAfterMs)`；
timer 回调内部只走 `doSdkTaskCleanup(set, taskId, chatJid, deps)`。
`flushPendingDelta`、`applyStreamEvent` 等纯 helper 不带 deps。

## 6. 测试锚点（只改读取路径，断言一条不动）

5 个文件把 `read('web/src/stores/chat.ts')` 改为：

```ts
const store = [
  read('web/src/stores/chat.ts'),
  read('web/src/stores/chat-stream.ts'),
].join('\n');
```

1. `tests/thesis-09-bubble-duration-only.test.ts`（两处 `JSON.stringify` 均在
   新模块，拼接后仍恰好 2 处）
2. `tests/follow-up-web-product-contract.test.ts`（`const hasData` 已移出；
   另一用例的 `hasExactQueryAttempt(g)` 仍在 `chat.ts`，拼接同时满足）
3. `tests/web-refresh-lifecycle-contract.test.ts`（4 处 store 读取全部拼接）
4. `tests/internal-context-audit-visibility.test.ts`（两个 `.filter(...)` 现在
   只在新模块；拼接读取）
5. `tests/agent-notice-broadcast-contract.test.ts`（`handleAgentNotice:` 在
   新模块；拼接读取）

禁止删除断言、放宽正则、跳过用例或改测试意图。

## 7. 允许范围

`.gatescope.json` 的 `allow` 限定为 10 个路径：

- `.gatescope.json`
- `docs/SLIM-10b-plan.md`
- `docs/审查记录.md`
- `web/src/stores/chat.ts`
- `web/src/stores/chat-stream.ts`
- 上述 5 个测试文件

## 8. 非目标

- 不搬 `restoreActiveState`、`handleFollowUpUpdate`、`actOnFollowUp`、主消息
  CRUD、IM、drafts/unread。
- 不改任何动作体行为、事件分支顺序、日志/错误文案、timer 延时、
  sessionStorage key、rAF 语义。
- 不改 `chat-agents.ts`（本批只让 `chat.ts` 继续向它注入两个 timer clear）。
- 不加依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入；不碰 `data/`、`dist/`、
  `node_modules/`、密钥/env。
- 不 `--no-verify`，不 push、不 merge、不删 worktree。

### 8.1 体量豁免

本批是约 2,000 行的逐字搬运，超过 AGENTS.md “约 30 文件 / 1,000 行”的拆分
建议阈值。按 THESIS-29~33 先例，搬运型任务以“符号边界完整、行为零变化”为
优先，不按行数二次拆分；文件数与测试面都远低于 30 个路径。

## 9. 验证

定向：

```bash
npx vitest run \
  tests/thesis-09-bubble-duration-only.test.ts \
  tests/follow-up-web-product-contract.test.ts \
  tests/web-refresh-lifecycle-contract.test.ts \
  tests/internal-context-audit-visibility.test.ts \
  tests/agent-notice-broadcast-contract.test.ts \
  tests/chat-agent-messages.test.ts \
  tests/stream-event-consumer-only-fields.test.ts \
  tests/frontend-run-context-explainability.test.ts \
  tests/frontend-interaction-mode-contract.test.ts \
  tests/channel-binding-rest-contract.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

自检：

```bash
wc -l web/src/stores/chat.ts web/src/stores/chat-stream.ts
grep -n "function applyStreamEvent\|const pendingDeltas\|function saveStreamingToSession\|DEFAULT_STREAMING_STATE" web/src/stores/chat.ts
grep -n "handleStreamEvent: (chatJid, event\|handleWsNewMessage: (chatJid, wsMsg" web/src/stores/chat.ts
grep -n "createChatStreamActions" web/src/stores/chat.ts
grep -n "from './chat'" web/src/stores/chat-stream.ts
grep -n "from './chat-stream'" web/src/stores/chat.ts
grep -n "notifyIfHidden\|saveAgentMessageSnapshot\|applyRunStarted" web/src/stores/chat.ts
grep -n "sessionStorage\|requestAnimationFrame" web/src/stores/chat.ts
git diff --name-only bacefa1..HEAD -- tests/
```

预期 `verify` 6/6，文件/用例数与基线一致（404 / 3,331 / 23）；
`check-scope` 10 路径全部在 allow 内。

## 10. 回滚

- 回滚点：基线 `bacefa1`。本批只改前端 store 结构与 5 个测试的读取路径，
  无数据迁移、schema 变化或持久化格式变化（`hc_streaming` key 与内容不变）。
- 回滚即 `git reset --hard bacefa1`（或丢弃分支）。

## 11. 风险

- 2,000 行逐字搬运的主要风险：timer 回调内漏掉对应 Map 的 `delete`、
  `noUnusedLocals` 漏网 import。typecheck 与既有行为测试兜底；实现后对
  baseline/工作树做符号级 diff 核对，除 4 处 helper 替换、3 种 timer 签名
  与 Prettier 换行外应无差异。
- 运行时循环依赖：`chat-stream → chat` 只能 type-only；若误加值 import，
  构建/运行时测试会暴露。
- `interruptQuery` 的 `pendingDeltas` 例外见 §4.1，行为逐字等价。
