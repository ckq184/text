# SLIM-09c 从 index.ts 外移 recoverConversationAgents 并复用游标工具实施计划

> 来源：用户任务书（2026-12-03），接 SLIM-09b（已合入 main `08fe101`）。
> 基线 / 回滚点：`08fe1011ec33646b0817407e3fdc3cc012c5274e`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-09c-conversation-recovery` / `.claude/worktrees/slim-09c`。
> 版本：v1（2026-12-03）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（44.9s）。
> 行号以基线 `08fe101` 实测为准，任务书行号已核对无漂移。

## 1. 目标

审计 #8 第三刀：结构搬运 + 一个小测试补齐，不改任何业务语义。

| #   | 符号                                                        | 源位置（实测）                               | 目标                                                |
| --- | ----------------------------------------------------------- | -------------------------------------------- | --------------------------------------------------- |
| A   | `EMPTY_CURSOR`、`isCursorAfter`                             | `src/index.ts:652`、`src/index.ts:1702-1706` | 既有 `src/delivery-cursor.ts`（加 export）          |
| B   | `recoverConversationAgents`（含 JSDoc、内部注释、日志文案） | `src/index.ts:8762-8873`（JSDoc 8762-8766）  | 新建 `src/conversation-agent-recovery.ts`           |
| C   | `recoverStuckPendingGroups` 的 fake-queue 单测              | 无                                           | 追加到 `tests/stuck-runner-recovery-policy.test.ts` |

`index.ts` 只保留 import、只读访问器与 `main()` 调用点接线。

## 2. 验收条件

1. `src/index.ts` 不再定义 `EMPTY_CURSOR`、`isCursorAfter`、
   `recoverConversationAgents`；新增 import：
   - `EMPTY_CURSOR`、`isCursorAfter` 并入既有 `./delivery-cursor.js` import 块
     （不新增 import 语句）；
   - `import { recoverConversationAgents } from './conversation-agent-recovery.js';`
2. `EMPTY_CURSOR` 原样搬移并 export；`isCursorAfter` 原样搬移、加 export，
   另补一行 JSDoc（按 `(timestamp, id)` 字典序判断严格在后）。`delivery-cursor.ts`
   不新增依赖（已有 `import type { MessageCursor }`）。
3. 新模块 `src/conversation-agent-recovery.ts`：
   - 文件头注明 “Extracted from src/index.ts” 与职责/依赖方向；
   - 接口与任务书一致，不扩字段：
     `ConversationRecoveryQueue`（仅 `enqueueTask`）、
     `ConversationAgentRecoveryDeps`（5 个成员）；
   - `recoverConversationAgents(deps)` 保持同步 `void`；
   - 函数体只允许 5 处 deps 替换（下表），其余逐字一致：

     | 原写法                                     | 新写法                                          |
     | ------------------------------------------ | ----------------------------------------------- |
     | `lastCommittedCursor[virtualChatJid]`      | `deps.getCommittedCursor(virtualChatJid)`       |
     | `clearPersistedIpcDeliveriesForChats(...)` | `deps.clearPersistedIpcDeliveriesForChats(...)` |
     | `rewindNextPullCursorToCommitted(...)`     | `deps.rewindNextPullCursorToCommitted(...)`     |
     | `queue.enqueueTask(...)`                   | `deps.queue.enqueueTask(...)`                   |
     | `processAgentConversation(...)`            | `deps.processAgentConversation(...)`            |

   - 直接 import：`./config.js`（`ASSISTANT_NAME`、
     `CONVERSATION_AGENT_ARCHIVE_DAYS`）、`./db.js`（5 个函数）、
     `./delivery-cursor.js`（`EMPTY_CURSOR`、`isCursorAfter`）、
     `./host-state.js`（`getLastAgentTimestamp`）、`./logger.js`（`logger`）、
     `./web.js`（`broadcastAgentStatus`、`broadcastNewMessage`）、
     `./types.js`（`MessageCursor` type import）。
   - 禁止 `from './group-queue.js'`、`from './index.js'`、`from '../index.js'`；
     不把函数改成 async，不调整归档/状态重置/通知/入队顺序。

4. `index.ts` 接线：
   - `lastCommittedCursor` 声明后新增只读访问器
     `function getCommittedCursor(jid: string): MessageCursor | undefined`；
   - `main()` 调用改为传 5 个 deps 的对象字面量，`queue` 传对象本身，
     不解构 `enqueueTask`；
   - 顶部导览第 13 行仅改为
     `- 状态持久化与群元数据同步（loadState / saveState / syncGroupMetadata；群注册见 src/group-registration.ts）`。
5. 测试：不新建文件，追加到 `tests/stuck-runner-recovery-policy.test.ts`，
   新增 `describe('recoverStuckPendingGroups orchestration', ...)` 4 个用例：
   阈值透传 + idle ceiling restart；revalidate 返回 null 跳过且 info 文案
   `Skipping stale stuck-runner candidate after CPU probe`；container 未到
   ceiling defer 且 info 文案
   `Runner recovery deferred while owed work remains within its grace policy`；
   `restartGroup` reject 不外抛且 `logger.error` 收到
   `Failed to restart stuck runner with pending messages`。
   用 fake queue，不 mock `resolveRunnerCpuActivity`；候选统一由
   `ipcCandidate({ runtime: 'container', ... })` 派生。
6. 行为、日志文案、阈值、启动顺序零变化；`recoverConversationAgents`
   仍是同步函数。
7. 定向测试通过；`npm run verify` 6/6；`node scripts/check-scope.mjs` 7 路径
   全部在 allow 内。
8. 自检 grep：
   - `grep -n "function isCursorAfter\|const EMPTY_CURSOR" src/` 只命中
     `src/delivery-cursor.ts`；
   - `grep -n "function recoverConversationAgents" src/index.ts` 为空；
   - `grep -rn "from './index.js'\|from '../index.js'" src/` 为空；
   - `grep -n "group-queue" src/conversation-agent-recovery.ts` 为空。

## 3. 依赖矩阵

| 符号                                                                                                                               | 方式         | 来源                   |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---------------------- |
| `ASSISTANT_NAME`、`CONVERSATION_AGENT_ARCHIVE_DAYS`                                                                                | direct       | `./config.js`          |
| `archiveInactiveConversationAgents`、`listActiveConversationAgents`、`getMessagesSince`、`storeMessageDirect`、`updateAgentStatus` | direct       | `./db.js`              |
| `EMPTY_CURSOR`、`isCursorAfter`                                                                                                    | direct       | `./delivery-cursor.js` |
| `getLastAgentTimestamp`                                                                                                            | direct       | `./host-state.js`      |
| `logger`                                                                                                                           | direct       | `./logger.js`          |
| `broadcastAgentStatus`、`broadcastNewMessage`                                                                                      | direct       | `./web.js`             |
| `MessageCursor`                                                                                                                    | direct type  | `./types.js`           |
| `getCommittedCursor`                                                                                                               | deps         | index 只读访问器       |
| `clearPersistedIpcDeliveriesForChats`、`rewindNextPullCursorToCommitted`、`processAgentConversation`                               | deps         | index 私有函数         |
| `queue`（`GroupQueue`）                                                                                                            | deps（对象） | index 单例             |

`GroupQueue.enqueueTask` 签名 `(groupJid, taskId, fn, options?) => boolean`
兼容 `ConversationRecoveryQueue.enqueueTask`（第 4 参数可选），结构化赋值
无需断言；`queue` 以对象传入，`this` 绑定保持。

## 4. 允许改动范围

`.gatescope.json` allow 7 路径：`.gatescope.json`、`docs/SLIM-09c-plan.md`、
`docs/审查记录.md`、`src/index.ts`、`src/delivery-cursor.ts`、
`src/conversation-agent-recovery.ts`、`tests/stuck-runner-recovery-policy.test.ts`。

## 5. 非目标

- 不搬 `loadState`、`saveState`、`recoverPendingMessages`、
  `recoverStartupTypedIpcDeliveries`、`recoverStreamingBuffer`。
- 不改游标推进/回退语义、阈值、日志文案、启动顺序。
- 不改 `src/web.ts`；不补 `group-registration.ts` 头注释或 JSDoc（9b 其余
  Minor 留 09d）。
- 不加依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入；不碰 `data/`、
  `dist/`、`node_modules/`、密钥或 env 值。
- 不改测试断言来过关，不用 `--no-verify`，不 push、不 merge，不删 worktree。

## 6. 预期行数

`src/index.ts` 净减约 110 行（-2 游标工具、-112 恢复函数 +约 6 行接线与
访问器）；新模块约 +120 行；`delivery-cursor.ts` 约 +12 行。生产代码净行
小幅增加（模块头与接口），符合任务书说明。

## 7. 验证命令与预期

```bash
npx vitest run \
  tests/stuck-runner-recovery-policy.test.ts \
  tests/delivery-cursor-recovery.test.ts \
  tests/group-queue-stuck-recovery.test.ts \
  tests/ipc-delivery-startup-recovery.test.ts \
  tests/thesis-31-im-callbacks-split.test.ts \
  tests/wechat-cursor-commit.test.ts
npm run verify
node scripts/check-scope.mjs
```

预期：定向测试全绿；verify 6/6（基线 403 文件 / 3,324 通过 / 23 跳过，
新增 4 用例后约 3,328 通过，以实际为准）；check-scope 7 路径全部在 allow 内。

## 8. 回滚方式

`git reset --hard 08fe1011ec33646b0817407e3fdc3cc012c5274e`（工作树内），
或直接丢弃分支 `claude/slim-09c-conversation-recovery`。

## 9. 风险

- 生产净行小幅增加（新模块头、接口、访问器）；任务书已接受。
- `EMPTY_CURSOR` 是可变对象字面量，搬移后仍以共享常量被多处读取；
  与基线一致，不改为 `Object.freeze`（防语义漂移）。
- 顶部导览行号描述未变；只修正 `registerGroup` 表述。
- 9b 的 `recoverStuckPendingGroups` 单测若暴露既有缺陷，按“无进展即停”
  停下报告，不用测试放水。
