# SLIM-10a 外移 chat store 的会话/子 Agent 动作

## 1. 目标

把 `web/src/stores/chat.ts` 中 10 个会话/子 Agent 动作与仅被它们使用的
`sortByIdOrder` 搬进新模块 `web/src/stores/chat-agents.ts`，通过工厂函数注入
`set`、`get` 和 4 个既有 helper。行为、错误文案、API 路径、localStorage key、
快照顺序与注释均保持不变，测试零改动。

## 2. 基线

- 仓库：`text-repo`
- 基线提交：`6ec7276cb9cf86f2d3bdf5dd2a1e4b516d481c43`
  （SLIM-09d 合入点）
- 分支：`claude/slim-10a-chat-agent-actions`（worktree
  `.claude/worktrees/slim-10a`）
- 基线门禁：`npm run verify` 6/6，404 文件 / 3,331 通过 / 23 跳过

## 3. 符号定位

基线 `web/src/stores/chat.ts` 共 4,084 行。

| 符号                   | 起始行 | 说明                                           |
| ---------------------- | ------ | ---------------------------------------------- |
| `sortByIdOrder`        | 528    | 仅被 `loadAgents`、`reorderConversations` 使用 |
| `interface ChatState`  | 295    | 本批只加 `export`                              |
| `loadAgents`           | 3135   | 子 Agent 列表                                  |
| `deleteAgentAction`    | 3245   | 删除子 Agent                                   |
| `setActiveAgentTab`    | 3293   | 切换子 Agent 标签页                            |
| `reorderConversations` | 3309   | 会话排序                                       |
| `createConversation`   | 3328   | 创建会话                                       |
| `renameConversation`   | 3349   | 重命名会话                                     |
| `loadAgentMessages`    | 3367   | 加载会话消息                                   |
| `hydrateAgentMessages` | 3408   | 快照恢复会话消息                               |
| `sendAgentMessage`     | 3432   | 发送会话消息                                   |
| `refreshAgentMessages` | 3475   | 增量刷新会话消息                               |

动作块结束于 3532 行（`refreshAgentMessages` 的收尾），其后的 IM 绑定动作不搬。

## 4. 新模块与依赖注入

新模块 `web/src/stores/chat-agents.ts` 导出：

- `sortByIdOrder` 为模块内私有函数；
- `ChatAgentActionDeps` 接口；
- `createChatAgentActions(set, get, deps)`，返回上述 10 个动作的
  `Pick<ChatState, ...>`。

`ChatSet` / `ChatGet` 使用任务书给定签名。`chat-agents.ts` 对 `chat.ts` 只保留
`import type { ChatState, Message }`，无运行时反向依赖。

| 原 helper 调用                      | 注入后的调用                         |
| ----------------------------------- | ------------------------------------ |
| `mergeMessagesChronologically(...)` | `deps.mergeMessages(...)`            |
| `clearSdkTaskCleanupTimer(...)`     | `deps.clearSdkTaskCleanupTimer(...)` |
| `clearSdkTaskStaleTimer(...)`       | `deps.clearSdkTaskStaleTimer(...)`   |
| `removeSdkTaskAliases(...)`         | `deps.removeSdkTaskAliases(...)`     |

除以上 4 处替换及 Prettier 因缩进产生的换行/尾逗号外，动作内容逐字保留，
包括注释、错误文案、请求字段、`localStorage` key、
`get().handleRunStarted(...)`、`get().clearing[jid]` 锁、`showToast` 文案与
快照合并顺序。

## 5. `chat.ts` 接线

1. `interface ChatState` 改为 `export interface ChatState`。
2. 新增 `import { createChatAgentActions } from './chat-agents';`。
3. 删除 10 个动作和 `sortByIdOrder`（连同其 JSDoc）。
4. 在 `create<ChatState>((set, get) => ({` 对象字面量最前面展开
   `createChatAgentActions(set, get, { ... })`，按任务书传入 4 个 helper。
5. 删除仅被搬走动作使用的 `deleteAgentMessageSnapshot`、
   `loadAgentMessageSnapshot` import；保留 `saveAgentMessageSnapshot`。
   4 个 helper 留在 `chat.ts`。

## 6. 允许范围

`.gatescope.json` 的 `allow` 限定为 6 个路径：

- `.gatescope.json`
- `docs/SLIM-10a-plan.md`
- `docs/审查记录.md`
- `tests/frontend-interaction-mode-contract.test.ts`
- `web/src/stores/chat.ts`
- `web/src/stores/chat-agents.ts`

### 计划变更 v1.1（测试源码扫描例外）

实现时发现 `tests/frontend-interaction-mode-contract.test.ts` 的
`re-evaluates workspace read state ...` 用例直接扫描 `chat.ts` 源码，断言
`setActiveAgentTab` 中的三行文本。动作搬走后该用例必然失败，与“不改测试”
和“10 个动作全部外移”同时冲突。处置：仅把该用例的 store 读取改为同时读取
`chat.ts` 与 `chat-agents.ts`，断言不增不减；其余测试零改动。因此本批
`tests/` 的 diff 仅此 1 个文件、+4/-1 行。

## 7. 非目标

- 不搬 IM 绑定、drafts/unread、runner 生命周期、streaming/WS 处理器、
  主消息 CRUD。
- 不改任何动作行为、日志/错误文案、API 路径、localStorage key、timer 语义。
- 不改测试断言；除 v1.1 的源码读取路径外，`tests/` 无其他改动。
- 不新增依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥/env。
- 不 `--no-verify`，不 push、不 merge、不删 worktree。

## 8. 验证

定向：

```bash
npx vitest run \
  tests/chat-agent-messages.test.ts \
  tests/agent-profiles-frontend.test.ts \
  tests/pi-subagent-tool-contract.test.ts \
  tests/channel-binding-rest-contract.test.ts \
  tests/frontend-interaction-mode-contract.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

自检：

```bash
wc -l web/src/stores/chat.ts web/src/stores/chat-agents.ts
grep -n "createChatAgentActions" web/src/stores/chat.ts
grep -n "loadAgents: async\|sendAgentMessage: async\|refreshAgentMessages: async" web/src/stores/chat.ts
grep -n "loadAgents: async\|sendAgentMessage: async\|refreshAgentMessages: async" web/src/stores/chat-agents.ts
grep -n "sortByIdOrder" web/src/stores/chat.ts
grep -n "from './chat'" web/src/stores/chat-agents.ts
git diff --name-only 6ec7276..HEAD -- tests/
```

另需确认：10 个动作各出现且只出现一次；`ChatState` 的 10 个 key 仍由 store
对象提供；`chat-agents.ts` 不含 `pendingDeltas`、timer map、`sessionStorage`；
无运行时循环依赖。

预期 verify 6/6，文件/用例数与基线一致（404 / 3,331 / 23）；
check-scope 6 路径（含测试例外）全部在 allow 内。

## 9. 回滚

- 回滚点：基线 `6ec7276`。本批只改前端 store 结构，无数据迁移、schema 变化
  或运行时持久化副作用；回滚即 `git reset --hard 6ec7276`（或丢弃分支）。

## 10. 风险

- 主要风险是 zustand `set` 类型适配：`ChatSet` 仅接受 `Partial<ChatState>` 或
  返回 `Partial<ChatState>` 的更新函数。若 `set` 的重载签名不兼容，类型检查会
  直接暴露；优先调整 `ChatSet` 类型，不修改动作体。
- `noUnusedLocals` 会拦截遗留 import；按任务书只保留 `saveAgentMessageSnapshot`。
- 移动 399 行动作存在逐字复制风险；实现后用基线/工作树逐段 diff 核对，
  除 4 处 helper 替换与 Prettier 换行外应无差异。
