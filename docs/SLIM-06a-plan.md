# SLIM-06a 拆出任务通知模块（审计 #8 第一批）实施计划

> 来源：用户任务书（2026-12-02），依据只读审计 #8 第一批。
> 基线 / 回滚点：`7f0cb0c23573b5e45431a00a70b489ce3830927f`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-06a-task-notifications` / `.claude/worktrees/slim-06a`。
> 版本：v1.0（2026-12-02）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（43.8s）；
> `npx vitest run` 403 文件 / 3,324 通过 / 23 跳过（3,347）。
> 锚点：`src/db/tasks.ts` 共 3,375 行 @ `7f0cb0c`；该文件最近一次改动为
> `6ce0d60`（SLIM-01~05 未触碰）。

## 1. 目标

把 `src/db/tasks.ts` 中的任务通知域「类型 + 常量 + 私有 helper + 收据/最终化段」
原样搬入新模块 `src/db/task-notifications.ts`，并搬走被 A 段调用的
`finalizeDeliveredGroupTaskRunInTransaction`（改为 export 供 tasks.ts 导入）。
本批是纯搬运：行为、SQL、事务边界、错误文案、日志、返回值全部不变。
`src/db.ts` 仍是唯一生产入口，导出名与签名不变。

## 2. 验收条件

1. 新模块 `src/db/task-notifications.ts` 定义下列全部符号，且内容与原
   `tasks.ts` 逐字一致（仅允许：文件头注释、import、每个使用连接的函数开头
   增加 `const db = getDatabase();`、`finalizeDeliveredGroupTaskRunInTransaction`
   的可见性改为 `export`）：
   - 5 个载荷/收据类型；`MAX_TASK_NOTIFICATION_ATTEMPTS`、
     `FINAL_NOTIFICATION_UNKNOWN_ERROR`、`PENDING_NOTIFICATION_RETRY_ERROR`；
   - 14 个私有 helper；
   - 4 个导出函数 + 私有 `recordTaskRunNotificationReceiptInTransaction`；
   - `finalizeDeliveredGroupTaskRunInTransaction`。
2. 新模块无 `from './tasks.js'`、无 `from '../db.js'`（运行时与类型均无）；
   依赖方向只有 `tasks.ts → task-notifications.ts`。
3. `src/db/tasks.ts` 不再定义上述 4 个函数与 5 个类型；B 段
   （`claimNextTaskRunNotification` 等）与其它代码所需符号全部从新模块导入。
4. `src/db.ts`：4 个函数、5 个类型改从 `./db/task-notifications.js` 再导出，
   导出名、签名与相对顺序不变；`db.ts` 不定义任何通知符号。
5. `tests/thesis-32-db-split-tasks.test.ts` 按「模块归属变化」同步：
   47 个函数留在 tasks.ts、4 个函数与 5 个类型在 task-notifications.ts；
   逐名字断言导出块归属，不退化为「任一导出块出现即通过」；再导出恒等
   分别对 `tasks` / `notifications` 断言；新增新模块反向依赖禁令。
6. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；全量测试数与
   基线一致（本批不改测试数）。
7. 净行数约 0（见 §10 预算与待裁决项）。

## 3. 非目标（§7 逐条）

- 不搬 B 段：`claimNextTaskRunNotification`、`claimTaskRunNotification`、
  `finalizeExpiredTaskRunNotificationAttempts`、`renewTaskRunNotificationLease`、
  `completeTaskRunNotificationAttempt` 全部留在 `tasks.ts`。
- 不动 `getNextTaskRunWakeAt` / `getNextScheduledTaskWakeAt` / 日志相关函数。
- 不改任何 SQL 字符串、事务边界、返回值、错误文案、日志。
- 不改 `db.ts` 的其它导出、不改 `src/types.ts`。
- 不做格式化、不重命名、不调整函数顺序（新模块内保持原相对顺序）。
- 不新增依赖、不新增抽象层、不引入第二个 binder。
- 不新增/删除测试；本批累计测试数与基线一致。

## 4. 锚点核对（开工前，已核实）

### 4a. 搬运边界

| 旧行号（含） | 内容                                                                   | 行数 |
| ------------ | ---------------------------------------------------------------------- | ---- |
| 1678–1740    | `finalizeDeliveredGroupTaskRunInTransaction`（私有）                   | 63   |
| 1963–2040    | 5 个通知载荷/收据类型                                                  | 78   |
| 2041–2314    | 3 个常量 + 14 个私有 helper                                            | 274  |
| 2315–2675    | 4 个导出函数 + `recordTaskRunNotificationReceiptInTransaction`（私有） | 361  |

- 任务书写的 1678–1741 含函数末尾空行；实际函数体止于 1740。
- A 段在 `tasks.ts` 内无其它穿插函数；`2676` 为空行、`2677` 起为 B 段
  `claimNextTaskRunNotification`。

### 4b. 调用点核对

- `finalizeDeliveredGroupTaskRunInTransaction`：`1674`、`1795` 留在 `tasks.ts`
  （`finalizeDeliveredGroupTaskRun` / `storeScheduledGroupWorkspaceResultAndFinalize`）；
  `2142`、`2468` 随 A 段搬入新模块。故必须 export 并回导。
- `mergeTaskRunNotificationPayloads`：`1473`（`storeScheduledGroupWorkspaceResultAndFinalize`
  内）在 A 段外，需回导。
- `TaskRunTextNotificationPayload`：`1423`、`1865` 在 A 段外；需回导。
- `TaskRunNotificationPayload`：`1451`、`1462` 在 A 段外；需回导。
- B 段（2677–3202）实际引用 §4c 列出的 15 个值/函数与 3 个类型；未列出的
  `notificationPayloadAddsNewWork`、`taskRunNotificationPayloadItems`、
  `removeNotificationError`、`TaskRunAtomicNotificationPayload` 只在 A 段内使用，
  不回导。
- 迁移期调用：`bindDatabase(db)` 在迁移前执行（`src/db.ts:363`），
  `getDatabase()` 在迁移期可用；`src/db.ts` 迁移链不调用任何通知函数
  （grep 仅命中再导出列表）。无新增 binder。

### 4c. 待用户裁决：A 段依赖 tasks.ts 私有类型 `TaskRunRow`

任务书 §2 要求新模块不得 import `./tasks.js`，§3 规定新模块只 import
`./connection.js`、`./shared.js`、`../types.js`；但 A 段有 3 处引用
`TaskRunRow`（`tasks.ts:598-636` 定义的私有行类型）：

- `finalizeDeliveredGroupTaskRunInTransaction`（旧 1697–1702）；
- `recordTaskRunNotificationReceiptInTransaction`（旧 2340–2354）；
- `replaceTaskRunNotificationReceipt`（旧 2507–2522）。

依赖分析未覆盖这一点。可选方案：

| 方案      | 做法                                                                                            | 生产净增行                        | 备注                                                              |
| --------- | ----------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------- |
| A（推荐） | 把 `TaskRunRow`（598–636）整体搬入新模块并 `export`，`tasks.ts` 改 `import type { TaskRunRow }` | 约 0（−39/+39，另加 1 行 import） | 纯搬运、类型逐字一致；新模块临时拥有任务运行行类型，6b 可再定归属 |
| B         | 新模块复制一份只含被 Pick 字段的最小 `TaskRunRow`                                               | 约 +15                            | 代码逐字不变，但行类型副本有漂移风险                              |
| C         | 把 3 处 `Pick<TaskRunRow, …>` 改写为内联结构类型                                                | 约 −3                             | 需改 3 处类型标注，不属于严格意义的原样搬运                       |

方案 A 不改变任何运行时行为，只移动类型定义；推荐 A。若用户要求严格按
任务书清单（不搬 `TaskRunRow`），则必须在 B/C 中选一，或批准新模块
`import type { TaskRunRow } from './tasks.js'`（当前明确禁止，不推荐）。

## 5. 搬运清单（旧行号 → 新模块相对顺序）

新模块内保持原相对顺序：`TaskRunRow`（若选方案 A，旧 598–636）→
`finalizeDeliveredGroupTaskRunInTransaction`（旧 1678–1740）→
通知类型（旧 1963–2040）→ 常量/helper（旧 2041–2314）→ 导出函数（旧 2315–2675）。
实际新行号在交付中给出。

1. `finalizeDeliveredGroupTaskRunInTransaction`：改为 `export`，函数开头加
   `const db = getDatabase();`；函数体不动。
2. 5 个类型原样：
   `TaskRunTextNotificationPayload`、`TaskRunImMessageNotificationPayload`、
   `TaskRunImImageNotificationPayload`、`TaskRunImFileNotificationPayload`、
   `TaskRunAtomicNotificationPayload`、`TaskRunNotificationPayload`、
   `TaskRunNotificationReceipt`、`ClaimedTaskRunNotification`
   （其中 3 个 IM 载荷是私有 interface）。
3. 3 个常量 + 14 个 helper 原样（helper 不接触连接，不加 `const db`）：
   `mergeTaskRunNotificationPayloads`、`notificationPayloadAddsNewWork`、
   `taskRunNotificationPayloadItems`、
   `notificationPayloadOwnsCancelledGroupWorkspaceRun`、
   `cancelledGroupWorkspaceRetryPayload`、`settleDiscardedGroupWorkspaceResults`、
   `subtractTaskRunNotificationPayload`、`notificationPayloadChannels`、
   `subtractNotificationSummary`、`subtractNotificationError`、
   `removeNotificationError`、`notificationStatusForSummary`、
   `mergeTaskRunNotificationReceipts`、`keepRetryWorkNonSuccessful`。
4. 4 个导出函数 + 私有事务函数原样：
   `recordTaskRunNotificationReceipt`、
   `recordTaskRunNotificationReceiptInTransaction`（保持私有）、
   `recordGroupWorkspaceProjectionFailureAndFinalize`、
   `replaceTaskRunNotificationReceipt`、`finalizeTaskRunNotificationIfPending`。
   使用连接的 5 个函数开头各加 `const db = getDatabase();`。

`tasks.ts` 删除上述块时只额外删掉边界空行，不调整其余代码。

## 6. 依赖方向（硬约束）

- 新模块 import：
  - `import { getDatabase } from './connection.js';`
  - `import { TaskRunNotificationStatus, TaskRunNotificationSummary, TaskRunStatus,
TaskRunTrigger } from '../types.js';`（方案 A 时含后两个；否则只导前两个）
  - `./shared.js` 实际未用到，不导。
- 禁止：`./tasks.js`、`../db.js`（运行时与类型均禁止）。
- `tasks.ts` → `task-notifications.ts` 单向。迁移后执行并贴结果：
  `grep -n "from './tasks.js'\|from '../db.js'" src/db/task-notifications.ts`
  必须为空。

## 7. `tasks.ts` 需要补的 import

从 `'./task-notifications.js'` 导入（只导实际使用的）：

- 值：`MAX_TASK_NOTIFICATION_ATTEMPTS`、`FINAL_NOTIFICATION_UNKNOWN_ERROR`、
  `PENDING_NOTIFICATION_RETRY_ERROR`、`mergeTaskRunNotificationPayloads`、
  `notificationPayloadOwnsCancelledGroupWorkspaceRun`、
  `cancelledGroupWorkspaceRetryPayload`、`settleDiscardedGroupWorkspaceResults`、
  `subtractTaskRunNotificationPayload`、`notificationPayloadChannels`、
  `subtractNotificationSummary`、`subtractNotificationError`、
  `notificationStatusForSummary`、`mergeTaskRunNotificationReceipts`、
  `keepRetryWorkNonSuccessful`、`finalizeDeliveredGroupTaskRunInTransaction`。
- 类型：`TaskRunTextNotificationPayload`、`TaskRunNotificationPayload`、
  `TaskRunNotificationReceipt`、`ClaimedTaskRunNotification`；
  方案 A 另加 `TaskRunRow`。
- 过渡期新模块把这些内部 helper 导出给 `tasks.ts`；6b 搬完剩余通知函数后
  再收回私有。本批不改可见性（`finalizeDeliveredGroupTaskRunInTransaction`
  除外，按任务书改 export）。

## 8. `db.ts` 再导出变化

- 从 `export { … } from './db/tasks.js'` 移除（保持其余 47 个顺序）：
  `recordTaskRunNotificationReceipt`、
  `recordGroupWorkspaceProjectionFailureAndFinalize`、
  `replaceTaskRunNotificationReceipt`、`finalizeTaskRunNotificationIfPending`。
- 新增 `export { …四个函数… } from './db/task-notifications.js';`，顺序按
  原 `tasks.ts` 出现顺序。
- 从 `export type { … } from './db/tasks.js'` 移除 5 个类型；该 tasks.js
  类型导出块变空后删除。新增
  `export type { …五个类型… } from './db/task-notifications.js';`。
- 不改任何导出名、签名；`db.ts` 不定义通知符号。

## 9. 契约测试更新（`tests/thesis-32-db-split-tasks.test.ts`）

1. `TASK_FUNCTIONS`（51）拆为：
   - `REMAINING_TASK_FUNCTIONS`：47 个，断言 `export function` 仍在 tasks.ts；
   - `NOTIFICATION_FUNCTIONS`：4 个，断言在 task-notifications.ts；
   - 断言 tasks.ts 不再定义这 4 个函数。
2. `TASK_TYPES` 更名为 `NOTIFICATION_TYPES`（5 个），断言定义在
   task-notifications.ts，tasks.ts 不再定义。
3. `namesInExportBlock(source, kind, module)` 增加模块参数；对
   `'./db/tasks.js'` 与 `'./db/task-notifications.js'` 分别构造名称集合，
   逐名字断言命中正确模块；不允许「任一导出块出现即通过」。
4. 再导出恒等：moved 的 4 函数 + 5 类型断言
   `db[name] === notifications[name]`；47 个函数断言 `db[name] === tasks[name]`。
5. 依赖禁令：
   - 原「生产代码不绕过 src/db.ts」测试不动；
   - 原「tasks.ts 不以运行时值导入 ../db.js」测试不动；
   - 新增：task-notifications.ts 不含 `'./tasks.js'`（任何 import），且
     去掉 `typeof import('../db.js')` 类型查询后不含 `'../db.js'`。
6. 文件头注释的「51 个函数与 5 个类型由 tasks.ts 定义」改为按模块归属描述。
7. `tests/thesis-33-db-split-rest.test.ts` 不改。

## 10. 验证与门禁

1. grep 证据：
   - tasks.ts 不再定义 4 函数与 5 类型；
   - task-notifications.ts 无 `./tasks.js` / `../db.js`；
   - 全仓除 `db.ts` 外无直接 import `db/task-notifications.js`（tasks.ts
     回导 helper 除外，交付说明）。
2. 定向测试：
   `npx vitest run tests/thesis-32-db-split-tasks.test.ts tests/task-runs-v2.test.ts tests/task-scheduler-contract.test.ts tests/task-notification-wake.test.ts`
3. 全量 `npm run verify` + `node scripts/check-scope.mjs`。
4. `git diff --numstat`：生产净行数约 0；新增行只能是文件头、import、
   `const db = getDatabase();`（方案 A 另含搬走的 `TaskRunRow`），不得出现逻辑改写。

### 10a. 待用户裁决：净行预算

按最小写法估算，本批生产净增约 **+39 行**（新文件头 ~3、新模块 import ~8、
6 处 `const db` = 6、tasks.ts 回导 19 个符号 ~21、空行 ~1），略超任务书
「±30」。原因是 §4/§7 要求的 19 个回导符号与 6 处连接获取各占一行，属于
结构必需开销，无法在不改调用点/不压缩格式的前提下消除。请用户在确认
plan 时一并批准该预算（或指示压缩/放宽口径）。

## 11. 回滚与提交

- 回滚点：`7f0cb0c23573b5e45431a00a70b489ce3830927f`；本任务全程未 push、
  未合入 main。
- `.gatescope.json`：`base` = 回滚点；`allow` =
  `.gatescope.json`、`docs/SLIM-06a-plan.md`、`docs/审查记录.md`、
  `src/db/task-notifications.ts`、`src/db/tasks.ts`、`src/db.ts`、
  `tests/thesis-32-db-split-tasks.test.ts`（≤ 7 文件）。
- 完成后由两个不带实现上下文的独立子代理并行审查（规格符合性 / 代码质量），
  结论按 `docs/审查记录.md` 末尾格式追加；再跑最终 verify + check-scope。
- 一次提交，格式：
  `refactor: slim-batch6a - 拆出任务通知模块（类型与收据段）`。
