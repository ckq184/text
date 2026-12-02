# SLIM-07 拆出调度器通知追踪与投递段（审计 #8）实施计划

> 来源：用户任务书（2026-12-02），接 SLIM-06b（已合入 main `da0ba16`）。
> 基线 / 回滚点：`da0ba1688749db4c456aa35b22d933a59985ed08`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-07-scheduler-notification` / `.claude/worktrees/slim-07`。
> 版本：v1.1（2026-12-02）。v1.1 处置：目标文件 `src/task-notification.ts`
> 在基线已存在（143 行，任务图片通知辅助函数，6 处调用方），经用户批准
> 采用方案 A——在其末尾追加搬运段，不覆盖、不新建（见 §4e）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（44.3s）；
> `npx vitest run` 403 文件 / 3,324 通过 / 23 跳过（3,347）。
> 锚点：审计报告行号 @ `1c07bf7`；`src/task-scheduler.ts` 自该 commit 未被
> SLIM-01~06b 改动，行号有效。开工前已按符号名逐个复核，见 §4。

## 1. 目标

把 `src/task-scheduler.ts` 中通知追踪与投递的 5 个函数原样追加到已存在的
`src/task-notification.ts` 末尾（方案 A），`src/task-scheduler.ts` 保留调度、
执行与通知队列编排。本批是纯搬运：行为、SQL、事务边界、错误文案、日志、
重试节奏全部不变。依赖方向收敛为 `task-scheduler.ts → task-notification.ts`；
新模块只以 `import type` 反向引用 `SchedulerDependencies`。

## 2. 验收条件

1. 5 个函数定义在 `src/task-notification.ts`，函数体与旧文件逐字一致；
   仅 `trackTaskRunNotifications` 由私有改为 `export`，其余可见性不变
   （`mergeNotificationReceipts` / `failedNotificationReceipt` /
   `retryPayloadForReceipt` 保持私有，`deliverPersistedNotificationPayload`
   保持 `export`）。
2. `src/task-scheduler.ts` 不再定义这 5 个函数，原位置不留占位、注释或
   re-export；新增 `deliverPersistedNotificationPayload` /
   `trackTaskRunNotifications` 的运行时 import。
3. 新模块对 `./task-scheduler.js` 只有一行 `import type`；不存在运行时
   import，依赖方向为 `task-scheduler → task-notification`。
4. `trackTaskRunNotifications`（`executeClaimedTaskRun` 内）与
   `deliverPersistedNotificationPayload`（`processClaimedTaskRunNotification`
   内）的调用点保持原样。
5. `tests/task-scheduler-contract.test.ts` 只把
   `deliverPersistedNotificationPayload` 的 import 源改为
   `../src/task-notification.js`；断言、fixture、调用参数逐字不变。
6. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；全量测试数与
   基线一致（403 / 3,324 / 23）。
7. 生产净行数在 ±30 内（本批预计 +7，见 §7），改动文件数 ≤ 6。

## 3. 非目标（用户任务书 §5 逐条）

- 不搬 `processClaimedTaskRunNotification`、`pumpTaskNotificationRetries`、
  `notifyTaskRunNeedsHuman`、`executeClaimedTaskRun`、
  `finishDurableRunFromLegacyLog`。
- 不改任何 SQL、事务边界、返回结构、错误文案、日志、重试间隔。
- 不改 `SchedulerDependencies` 的定义与位置（新模块只用 `import type`）。
- 不改 `src/types.ts`、`src/db.ts`、`src/index.ts`。
- 不做格式化、不重命名、不调整 scheduler 内其余函数顺序。
- 不新增依赖、不新增抽象层。
- 不新增/删除测试用例；测试数不变。

## 4. 锚点核对（开工前已 grep 核实）

### 4a. 搬运边界（`src/task-scheduler.ts`，3,160 行 @ `da0ba16`）

| 函数                                  | 旧行号（含） | 行数 | 可见性变化          |
| ------------------------------------- | ------------ | ---- | ------------------- |
| `mergeNotificationReceipts`           | 1881–1911    | 31   | 私有 → 私有         |
| `failedNotificationReceipt`           | 1913–1927    | 15   | 私有 → 私有         |
| `trackTaskRunNotifications`           | 1929–2153    | 225  | 私有 → `export`     |
| `retryPayloadForReceipt`              | 2517–2548    | 32   | 私有 → 私有         |
| `deliverPersistedNotificationPayload` | 2550–2684    | 135  | `export` → `export` |

- 函数间空行随块搬走：scheduler 删除 1881–2154 与 2517–2685（各含一个
  尾部空行），共 443 行；剩余函数之间仍保持一个空行。
- 新模块内顺序 1→5：1–3 在前、4–5 在后，中间不拼接额外逻辑。
- `finishDurableRunFromLegacyLog`（2155–2207）不搬；它与
  `processClaimedTaskRunNotification`（2686）等保留函数继续留在 scheduler。

### 4b. 搬运段实际消费的符号（已逐符号 grep）

| 符号                                | 搬运段内用途                                 | 新模块保留  |
| ----------------------------------- | -------------------------------------------- | ----------- |
| `ClaimedTaskRun`                    | `trackTaskRunNotifications` / `deliver` 签名 | 是          |
| `TaskRunNotificationSummary`        | `mergeNotificationReceipts` 汇总对象         | 是          |
| `ContainerOutput`                   | `sourceKind` 类型断言                        | 是          |
| `finalizeDeliveredGroupTaskRun`     | workspace 结果最终化                         | 是          |
| `recordTaskRunNotificationReceipt`  | 失败收据持久化                               | 是          |
| `replaceTaskRunNotificationReceipt` | 原子替换临时失败收据                         | 是          |
| `TaskRunAtomicNotificationPayload`  | 重试载荷类型                                 | 是          |
| `TaskRunNotificationPayload`        | 通知载荷类型                                 | 是          |
| `TaskRunNotificationReceipt`        | 收据类型                                     | 是          |
| `logger`                            | `trackTaskRunNotifications` 内 `logger.warn` | 是          |
| `SchedulerDependencies`             | 两个入口的依赖参数类型                       | 是，仅 type |

搬运段未引用 scheduler 的其它运行时符号；`trackTaskRunNotifications` 返回的
`trackedDeps` 只包装 `deps` 自带方法，不依赖 scheduler 内部 helper。

### 4c. 区间外仍被 scheduler 使用的 import（搬运后保留）

`ContainerOutput`（1038、1535）、`recordTaskRunNotificationReceipt`
（2171、2205）、`TaskRunAtomicNotificationPayload`（527）、
`TaskRunNotificationReceipt`（524、528、2158、2159）、`logger`（多处）、
`ClaimedTaskRun`（多处）。仅以下 4 个名字在删除搬运段后零引用，随 import
一并删除：`finalizeDeliveredGroupTaskRun`、`replaceTaskRunNotificationReceipt`、
`TaskRunNotificationPayload`、`TaskRunNotificationSummary`。

### 4d. 调用方（已全仓 grep）

`deliverPersistedNotificationPayload`：仅 `tests/task-scheduler-contract.test.ts`
（131 行 import、2221 行调用）。`trackTaskRunNotifications`：仅 scheduler 内部
2243 行调用，无外部引用。`mergeNotificationReceipts` /
`failedNotificationReceipt` / `retryPayloadForReceipt` 均为私有。

### 4e. 目标文件已存在（v1.1，用户已拍板）

`src/task-notification.ts` 自建仓提交起被跟踪，143 行，导出
`buildFailedTaskImageNotification`、`settleTaskNotificationDeliveries`、
`TaskNotificationDeliveryAttempt`。现有调用方：

| 文件                                      | 引用                                      |
| ----------------------------------------- | ----------------------------------------- |
| `src/index.ts`                            | `settleTaskNotificationDeliveries`        |
| `src/ipc/message-delivery.ts`             | `TaskNotificationDeliveryAttempt`（type） |
| `src/ipc/image-delivery.ts`               | 图片通知辅助函数                          |
| `src/ipc/delivery-deps.ts`                | `TaskNotificationDeliveryAttempt`（type） |
| `src/ipc/file-delivery.ts`                | `TaskNotificationDeliveryAttempt`（type） |
| `tests/task-notification-receipt.test.ts` | 现有两个导出                              |

处置：追加搬运段，现有 143 行与导出不动；仅扩充顶部 `./db.js` import 块
并新增 4 行 import。无循环依赖：`db.ts` / `container-runner.ts` /
`logger.ts` / `types.ts` 均不导入本模块。

## 5. 目标模块 `src/task-notification.ts`（追加）

现有 143 行保持不动，顶部 import 由 5 行扩为 12 行（+7），末尾加 1 个分隔
空行后追加 442 行函数体，预计 593 行：

| 函数                                  | 新模块行（预计） | 对应旧行  |
| ------------------------------------- | ---------------- | --------- |
| `mergeNotificationReceipts`           | 152–182          | 1881–1911 |
| `failedNotificationReceipt`           | 184–198          | 1913–1927 |
| `trackTaskRunNotifications`（export） | 200–424          | 1929–2153 |
| `retryPayloadForReceipt`              | 426–457          | 2517–2548 |
| `deliverPersistedNotificationPayload` | 459–593          | 2550–2684 |

顶部 import（现有 `./db.js` 类型导入扩为值导入，再增 4 行）：

```ts
import {
  finalizeDeliveredGroupTaskRun,
  recordTaskRunNotificationReceipt,
  replaceTaskRunNotificationReceipt,
  TaskRunAtomicNotificationPayload,
  TaskRunNotificationPayload,
  TaskRunNotificationReceipt,
} from './db.js';
import { ContainerOutput } from './container-runner.js';
import { logger } from './logger.js';
import { ClaimedTaskRun, TaskRunNotificationSummary } from './types.js';
import type { SchedulerDependencies } from './task-scheduler.js';
```

方向约束证据：`grep -n "from './task-scheduler.js'" src/task-notification.ts`
只命中 1 行 `import type`；无运行时 import。

## 6. `src/task-scheduler.ts` 接线

1. 删除 §4a 的 5 个函数及 4 个零引用 import 名字。
2. 在 `./task-continuation.js` import 块之后新增：

```ts
import {
  deliverPersistedNotificationPayload,
  trackTaskRunNotifications,
} from './task-notification.js';
```

3. `executeClaimedTaskRun` 内 `trackTaskRunNotifications(claim, deps)`
   （旧 2243）与 `processClaimedTaskRunNotification` 内
   `deliverPersistedNotificationPayload(...)`（旧 2710）调用原样保留。
4. 不保留任何 re-export；scheduler 中其余函数顺序与内容不动。

删除 / 新增合计：−443（函数块）−4（import 名字）+4（新 import 块）
= −443 行，scheduler 预计 3,160 → 2,717 行。

## 7. 净行数与文件数

- 生产改动：目标模块 143 → 593（+450）；scheduler −443 → 生产净 **+7**
  （±30 内）。
- 新增行只含 import、函数间空行与函数体逐字搬入；现有 143 行不动。
- 改动文件：`.gatescope.json`、本 plan、`src/task-notification.ts`、
  `src/task-scheduler.ts`、`tests/task-scheduler-contract.test.ts`，共 5 个；
  审查阶段追加 `docs/审查记录.md`，共 6 个，均在 allow 内。
- 纯搬运不受「diff 1000 行」阈值限制。

## 8. 测试处理

`tests/task-scheduler-contract.test.ts`：

- 在现有 `await import('../src/task-scheduler.js')` 解构块中移除
  `deliverPersistedNotificationPayload`；
- 新增一行 `const { deliverPersistedNotificationPayload } = await import('../src/task-notification.js');`；
- `processClaimedTaskRunNotification` 仍从 `../src/task-scheduler.js` 导入；
- 其余断言、fixture、调用参数逐字不变。
- 其它 `tests/task-*.test.ts` 已核实不导入被搬符号，不改。

源码文本契约测试说明（5 个 + 额外确认 1 个）：

- `agent-effort-runtime-contract.test.ts`：断言 `resolveAgentSdkEffort` /
  `toRunnerAgentProfile`，不在搬运段。
- `provider-model-fallback-contract.test.ts`：断言 provider 失败处置与
  `applyProviderFailureDisposition`，不在搬运段。
- `thesis-07-usage-ledger-stop.test.ts`：断言 scheduler 无
  `recordIsolatedTaskUsage` / `task-usage.js`，不在搬运段。
- `issue26-scheduler-residue.test.ts`：断言旧 finalize 链符号不存在，与
  通知段无交集。
- `pi-runtime-settings-and-credentials.test.ts`：断言 scheduler 含
  `effort: resolveAgentSdkEffort(`，不在搬运段。
- 另：`thesis-19-single-account-gate.test.ts` 也读取 scheduler 源码，断言
  `ownerHomeFolder` 不存在，与搬运段无关。
- 以上测试均不引用 5 个被搬函数名；实现后实际跑一遍确认。

## 9. 验证与门禁

1. 静态 grep：

   ```
   grep -n "function mergeNotificationReceipts\|function failedNotificationReceipt\|function trackTaskRunNotifications\|function retryPayloadForReceipt\|function deliverPersistedNotificationPayload" src/task-scheduler.ts   # 应为空
   grep -n "from './task-scheduler.js'" src/task-notification.ts   # 仅 1 行 import type
   grep -n "processClaimedTaskRunNotification\|pumpTaskNotificationRetries\|notifyTaskRunNeedsHuman\|executeClaimedTaskRun\|finishDurableRunFromLegacyLog" src/task-scheduler.ts   # 定义仍在
   ```

2. 定向测试：

   ```
   npx vitest run tests/task-scheduler-contract.test.ts \
     tests/task-scheduler-startup.test.ts tests/task-scheduler-shutdown.test.ts \
     tests/task-notification-wake.test.ts tests/task-runs-v2.test.ts
   npx vitest run tests/agent-effort-runtime-contract.test.ts \
     tests/provider-model-fallback-contract.test.ts tests/thesis-07-usage-ledger-stop.test.ts \
     tests/issue26-scheduler-residue.test.ts tests/pi-runtime-settings-and-credentials.test.ts \
     tests/thesis-19-single-account-gate.test.ts
   ```

3. 全批结束：`npm run verify` + `node scripts/check-scope.mjs`。
4. `git diff --numstat`：生产净行数预计 +7；新增行仅 import、必要空行与
   逐字搬入的函数体；测试文件仅 1 行 import 源变化。

## 10. 回滚与提交

- 回滚点：`da0ba1688749db4c456aa35b22d933a59985ed08`；全程不 push、
  不合入 main、不删工作树；不跑 `make dev` / `make start`。
- `.gatescope.json`：`base` = 回滚点；`allow` = `.gatescope.json`、
  `docs/SLIM-07-plan.md`、`docs/审查记录.md`、`src/task-notification.ts`、
  `src/task-scheduler.ts`、`tests/task-scheduler-contract.test.ts`。
- 实现后由本会话开两个不带实现上下文的独立子代理并行审查：规格符合性
  （遗漏验收、越过非目标、范围外修改、测试未覆盖）与代码质量
  （Critical 必修 / Major 下一任务前修 / Minor 可延后）；结论按
  `docs/审查记录.md` 末尾格式追加。
- 一次提交，格式：`refactor: slim-batch7 - 拆出调度器通知段`。
