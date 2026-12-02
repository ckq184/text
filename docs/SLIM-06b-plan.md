# SLIM-06b 通知队列函数收尾迁移（审计 #8 第二批）实施计划

> 来源：用户任务书（2026-12-02），接 SLIM-06a（已合入 main `f52bfef`）。
> 基线 / 回滚点：`f52bfef3ac73afb5e238c5fbd9521728ac2069d6`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-06b-notification-tail` / `.claude/worktrees/slim-06b`。
> 版本：v1.0（2026-12-02）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（43.9s）；
> `npx vitest run` 403 文件 / 3,324 通过 / 23 跳过（3,347）。
> 锚点：`src/db/tasks.ts` 2,579 行、`src/db/task-notifications.ts` 838 行
> @ `f52bfef`；B 段（通知队列函数）位于 `tasks.ts:1881-2404`。

## 1. 目标

把 `src/db/tasks.ts` 中最后 5 个通知队列函数原样搬入
`src/db/task-notifications.ts` 末尾，并把 SLIM-06a 过渡期导出的 11 个内部
helper 收回私有。本批是纯搬运：行为、SQL、事务边界、错误文案、日志、返回值
全部不变；`src/db.ts` 仍是唯一生产入口，导出名与签名不变。

## 2. 验收条件

1. 5 个函数定义在 `src/db/task-notifications.ts`，内容与旧 `tasks.ts`
   逐字一致；唯一允许的改写是每个使用连接的函数开头加
   `const db = getDatabase();`（`claimNextTaskRunNotification` 只委托，不加）。
2. `src/db/tasks.ts` 不再定义这 5 个函数，原位置不留占位、注释或 re-export；
   对 `'./task-notifications.js'` 只保留 7 个仍被引用的符号。
3. 11 个候选 helper 在 `tasks.ts` 零引用后收回私有（去掉 `export`），
   公共面仅剩任务书 §3 列出的 8 函数 + 5 类型 + `TaskRunRow` +
   `MAX_TASK_NOTIFICATION_ATTEMPTS`、`mergeTaskRunNotificationPayloads`、
   `notificationPayloadOwnsCancelledGroupWorkspaceRun`、
   `finalizeDeliveredGroupTaskRunInTransaction`。
4. `src/db.ts`：4 个函数从 tasks.js 导出块移入 task-notifications.js 导出块，
   保持原相对顺序；5 个类型导出块不变；不定义、不改名、不改签名。
5. `tests/thesis-32-db-split-tasks.test.ts` 同步为 43 + 8 = 51，
   模块归属、导出块归属、运行期恒等断言按新归属逐名字收紧，
   文件头「47 / 4」描述更新；不得放宽任何断言。
6. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；全量测试数与
   基线一致（403 / 3,324 / 23）。
7. 生产净行数约 0（本批预计 −9，见 §10）。

## 3. 非目标（用户任务书 §6 逐条）

- 不搬 `getNextTaskRunWakeAt` / `getNextScheduledTaskWakeAt` / `logTaskRun` /
  `logTaskRunStart` / `updateTaskRunLog` / `cleanupStaleRunningLogs` /
  `cleanupOldTaskRunLogs` / `getTaskRunLogs`。
- 不动 `TaskRunRow` 的位置与可见性（6a 已移入新模块，`tasks.ts` 继续导入）。
- 不改任何 SQL、事务边界、返回值、错误文案、日志。
- 不改 `src/types.ts`，不改 `db.ts` 的 `initDatabase` / `closeDatabase`。
- 不做格式化、不重命名、不调整模块内函数顺序。
- 不新增依赖、不新增抽象层。
- 不新增/删除测试用例；测试数不变。

## 4. 锚点核对（开工前已核实）

### 4a. 搬运边界（`src/db/tasks.ts`）

| 旧行号（含） | 内容                                                         | 行数 |
| ------------ | ------------------------------------------------------------ | ---- |
| 1881–1886    | `export function claimNextTaskRunNotification`               | 6    |
| 1888–2034    | `function claimTaskRunNotification`（保持私有）              | 147  |
| 2036–2178    | `export function finalizeExpiredTaskRunNotificationAttempts` | 143  |
| 2180–2198    | `export function renewTaskRunNotificationLease`              | 19   |
| 2200–2404    | `export function completeTaskRunNotificationAttempt`         | 205  |

- 函数间空行随块搬走；`2405` 为空行，`2406` 起为保留的
  `getNextTaskRunWakeAt`。
- 新模块末尾（现 838 行）追加 1 个分隔空行 + 上述 524 行 + 4 行
  `const db = getDatabase();`，预计收于 1,367 行。
- `tasks.ts` 删除 1881–2405（含一个边界空行），余 2,054 行；
  再删 13 行不再需要的 import，预计收于 2,041 行。

### 4b. 区间外引用（已 grep 核实）

B 段之外仍引用新模块的符号恰好 7 个，与任务书 §2 一致：

| 符号                                                | `tasks.ts` 区间外引用点                                                                                |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `MAX_TASK_NOTIFICATION_ATTEMPTS`                    | 2444（`getNextTaskRunWakeAt`）                                                                         |
| `TaskRunNotificationPayload`                        | 1433、1444（`storeScheduledGroupWorkspaceResultAndFinalize`）、2454（wake 查询）                       |
| `TaskRunRow`                                        | 636、756、769、784、838、852、915、947、957、980、1049、1072、1083、1099、1122、1308、1422、1560、1809 |
| `TaskRunTextNotificationPayload`                    | 1405、1783（两个 payload 构造入口）                                                                    |
| `mergeTaskRunNotificationPayloads`                  | 1455                                                                                                   |
| `notificationPayloadOwnsCancelledGroupWorkspaceRun` | 2456（`getNextTaskRunWakeAt`）                                                                         |
| `finalizeDeliveredGroupTaskRunInTransaction`        | 1656、1713                                                                                             |

其余 13 个 import（`ClaimedTaskRunNotification`、`TaskRunNotificationReceipt`、
`FINAL_NOTIFICATION_UNKNOWN_ERROR`、`PENDING_NOTIFICATION_RETRY_ERROR`、
`cancelledGroupWorkspaceRetryPayload`、`keepRetryWorkNonSuccessful`、
`mergeTaskRunNotificationReceipts`、`notificationPayloadChannels`、
`notificationStatusForSummary`、`settleDiscardedGroupWorkspaceResults`、
`subtractNotificationError`、`subtractNotificationSummary`、
`subtractTaskRunNotificationPayload`）在 B 段内的引用点全部落在
1881–2404；删除 B 段后 `tasks.ts` 零引用。

### 4c. 收回私有候选的零引用证据

在 `src` / `tests` 全仓 grep 上述 11 个候选，除
`src/db/task-notifications.ts` 本体外，命中全部位于
`src/db/tasks.ts` 的 import 块（26–47 行）与 B 段函数体（≤ 2404 行）。
B 段删除后即零引用，可安全去掉 `export`：

`FINAL_NOTIFICATION_UNKNOWN_ERROR`、`PENDING_NOTIFICATION_RETRY_ERROR`、
`cancelledGroupWorkspaceRetryPayload`、`keepRetryWorkNonSuccessful`、
`mergeTaskRunNotificationReceipts`、`notificationPayloadChannels`、
`notificationStatusForSummary`、`settleDiscardedGroupWorkspaceResults`、
`subtractNotificationError`、`subtractNotificationSummary`、
`subtractTaskRunNotificationPayload`。

无其它文件（含 `src/db.ts`、测试）导入这些名字。

## 5. 搬运清单与行号映射

新模块内保持原相对顺序，追加在 `finalizeTaskRunNotificationIfPending`（838 行）
之后：

| 函数                                         | 旧 `tasks.ts` 行 | 新 `task-notifications.ts` 行（预计） | `const db`     |
| -------------------------------------------- | ---------------- | ------------------------------------- | -------------- |
| `claimNextTaskRunNotification`               | 1881–1886        | 840–845                               | 不加（只委托） |
| `claimTaskRunNotification`                   | 1888–2034        | 847–994                               | 851            |
| `finalizeExpiredTaskRunNotificationAttempts` | 2036–2178        | 996–1139                              | 999            |
| `renewTaskRunNotificationLease`              | 2180–2198        | 1141–1160                             | 1146           |
| `completeTaskRunNotificationAttempt`         | 2200–2404        | 1162–1367                             | 1167           |

- 函数体逐字保留，包括注释、SQL 字符串、事务边界、错误文案。
- 4 处新增行仅 `const db = getDatabase();`，插在各函数体第一条语句之前。
- `claimTaskRunNotification` 的 `finalizeExpiredTaskRunNotificationAttempts()`
  调用保持原位置与顺序。
- 新模块已有 `import { getDatabase } from './connection.js';` 与
  `../types.js` 的 `TaskRunNotificationStatus` / `TaskRunNotificationSummary` /
  `TaskRunStatus`，无需新增 import。

## 6. `tasks.ts` import 收窄

收窄前 20 个符号 → 收窄后 7 个（保持现有顺序）：

```ts
import {
  MAX_TASK_NOTIFICATION_ATTEMPTS,
  TaskRunNotificationPayload,
  TaskRunRow,
  TaskRunTextNotificationPayload,
  finalizeDeliveredGroupTaskRunInTransaction,
  mergeTaskRunNotificationPayloads,
  notificationPayloadOwnsCancelledGroupWorkspaceRun,
} from './task-notifications.js';
```

删除的 13 个：`ClaimedTaskRunNotification`、`TaskRunNotificationReceipt`、
`FINAL_NOTIFICATION_UNKNOWN_ERROR`、`PENDING_NOTIFICATION_RETRY_ERROR`、
`cancelledGroupWorkspaceRetryPayload`、`keepRetryWorkNonSuccessful`、
`mergeTaskRunNotificationReceipts`、`notificationPayloadChannels`、
`notificationStatusForSummary`、`settleDiscardedGroupWorkspaceResults`、
`subtractNotificationError`、`subtractNotificationSummary`、
`subtractTaskRunNotificationPayload`。

注意：`tsconfig` 未开 `noUnusedLocals`，typecheck 不会报残留 import，
交付前逐个 grep 核对。

## 7. 可见性收尾（`src/db/task-notifications.ts`）

只改 `export` 关键字，不改名字、签名、顺序：

- 收回私有（11 个）：§4c 清单。`export const` → `const`（2 个常量），
  `export function` → `function`（9 个函数）。
- 继续导出：
  - 8 个对外函数：`recordTaskRunNotificationReceipt`、
    `recordGroupWorkspaceProjectionFailureAndFinalize`、
    `replaceTaskRunNotificationReceipt`、`finalizeTaskRunNotificationIfPending`、
    `claimNextTaskRunNotification`、`finalizeExpiredTaskRunNotificationAttempts`、
    `renewTaskRunNotificationLease`、`completeTaskRunNotificationAttempt`；
  - 5 个类型：`TaskRunTextNotificationPayload`、
    `TaskRunAtomicNotificationPayload`、`TaskRunNotificationPayload`、
    `TaskRunNotificationReceipt`、`ClaimedTaskRunNotification`；
  - `TaskRunRow`、`MAX_TASK_NOTIFICATION_ATTEMPTS`、
    `mergeTaskRunNotificationPayloads`、
    `notificationPayloadOwnsCancelledGroupWorkspaceRun`、
    `finalizeDeliveredGroupTaskRunInTransaction`（`tasks.ts` 仍引用）。
- 文件头注释同步为「通知载荷/收据类型、收据写入、最终化与队列认领」，
  批次标记改为 `SLIM-06a / SLIM-06b`（仅注释，不改代码）。

## 8. `src/db.ts` 再导出

- `export { … } from './db/tasks.js'` 移除 4 个函数：
  `claimNextTaskRunNotification`、`finalizeExpiredTaskRunNotificationAttempts`、
  `renewTaskRunNotificationLease`、`completeTaskRunNotificationAttempt`。
- 追加到 `export { … } from './db/task-notifications.js'` 现有 4 个函数之后，
  相对顺序同上（与旧 tasks.js 导出块一致）。
- 类型导出块（5 个）不变；其余导出、注释、`initDatabase` / `closeDatabase`
  不动。
- `src/db/tasks.ts` 仍导出 `bindTasksDatabase` 等非通知符号，不动。

## 9. 契约测试更新（`tests/thesis-32-db-split-tasks.test.ts`）

1. 文件头注释第 1 行加 `SLIM-06b`；第 5 行「47 个任务函数 … 4 个通知函数」
   改为「43 个任务函数 … 8 个通知函数」。
2. `REMAINING_TASK_FUNCTIONS`：删除 4 个通知队列函数，47 → 43。
3. `NOTIFICATION_FUNCTIONS`：追加 4 个，4 → 8；顺序为
   `claimNextTaskRunNotification`、`finalizeExpiredTaskRunNotificationAttempts`、
   `renewTaskRunNotificationLease`、`completeTaskRunNotificationAttempt`。
4. 断言同步：
   - `toHaveLength(43)` / `toHaveLength(8)` / 合计 `51`；
   - 43 个断言 `tasks.ts` 有 `export function`，且不出现在
     task-notifications.js 导出块；
   - 8 个断言 `task-notifications.ts` 有 `export function`，`tasks.ts` 不再定义，
     且经 task-notifications.js 导出块再导出；
   - 运行期恒等：8 个通知函数全部对 `notifications[name]` 断言；
   - `NOTIFICATION_TYPES` 仍为 5，不变。
5. 不放宽任何断言，不改「任一文件出现即可」的通过口径；
   `thesis-33` 测试不改。

## 10. 验证与门禁

1. 静态核对：
   - `grep -n "from './tasks.js'\|from '../db.js'" src/db/task-notifications.ts`
     为空；
   - `tasks.ts` 中 5 个函数定义 grep 为 0；import 块仅 §6 的 7 个符号；
   - 11 个收回私有名字在 `tasks.ts` 零引用，交付附逐名字 grep 结果。
2. 定向测试：
   ```
   npx vitest run tests/thesis-32-db-split-tasks.test.ts \
     tests/task-runs-v2.test.ts tests/task-scheduler-contract.test.ts \
     tests/task-notification-wake.test.ts
   ```
3. 全批结束：`npm run verify` + `node scripts/check-scope.mjs`。
4. `git diff --numstat` 与 `git diff --stat`：预计生产净行数 **−9**
   （新模块 +529、`tasks.ts` −538、`db.ts` 净 0；新增行仅 1 个分隔空行、
   4 行 `const db`、注释头），在 ±30 内。
5. 预期文件数：实现阶段 6 个（`.gatescope.json`、plan、3 个生产文件、
   契约测试）；审查阶段追加 `docs/审查记录.md`，共 7 个，均在 allow 内。

## 11. 回滚与提交

- 回滚点：`f52bfef3ac73afb5e238c5fbd9521728ac2069d6`；全程不 push、
  不合入 main、不删工作树。
- `.gatescope.json`：`base` = 回滚点；`allow` =
  `.gatescope.json`、`docs/SLIM-06b-plan.md`、`docs/审查记录.md`、
  `src/db/task-notifications.ts`、`src/db/tasks.ts`、`src/db.ts`、
  `tests/thesis-32-db-split-tasks.test.ts`。
- 实现后由本会话开两个不带实现上下文的独立子代理并行审查：
  规格符合性（遗漏验收、越过非目标、范围外修改、测试未覆盖）与代码质量
  （Critical 必修 / Major 下一任务前修 / Minor 可延后）；结论按
  `docs/审查记录.md` 末尾格式追加。
- 一次提交，格式：
  `refactor: slim-batch6b - 通知队列函数收尾迁移`。
