# ISSUE-26 调度器旧收尾残留 实施计划

> 来源：[ISSUE-26](../issues/ISSUE-26-scheduler-legacy-finalize-and-manual-reservation.md)。
> 依赖：ISSUE-25 已合入（`durableRun` 改必填）。
> 基线：`c8509ce`（main tip，开工前 HEAD，回滚点）。基线实测：`npm run verify` 6/6 全绿（378 文件，3166 通过 / 23 跳过，39.4s）。
> 分支 / 工作树：`claude/issue-26-scheduler-residue` / `.claude/worktrees/issue-26`。
> 版本：v1.0（2026-11-27）。

## 1. 目标与完成条件

删除 V2 调度下不生效的旧定义级收尾链：`finalizeRecurringRun` 及 5 处调用点、其引用的 `safeComputeNextRun`、`preserveDefinitionCursor` / `activeDurableTaskIds` 早退机制，以及从未写入的 `pendingManualTaskIds`（及其唯一读取点 `isTaskReserved`）。同时删除因此失去生产调用方的 `updateTaskAfterRun`、`pauseTaskAfterRun`，改写只服务它们的测试夹具与注释。

完成条件：

1. `src/task-scheduler.ts` 不再出现 `finalizeRecurringRun`、`safeComputeNextRun`、`preserveDefinitionCursor`、`activeDurableTaskIds`、`pendingManualTaskIds`、`isTaskReserved`。
2. `src/db.ts` 删除 `updateTaskAfterRun`、`pauseTaskAfterRun`；`src/` 无任何引用。
3. 行为不变，由现有与新增用例锁定：
   - V2 `materializeDueOccurrences` 遇到损坏 schedule 仍物化 `missed` 记录并把任务置 `paused`、`next_run = null`；
   - `completeTaskRun` 仍写 `last_run` / `last_result`，并把 `once + next_run IS NULL` 置 `completed`；
   - 重启策略（离线周期任务 `missed` 推进、一次性任务 `backfill`）不变。
4. 测试只删除直接测试被删访问器的用例；其余依赖该访问器模拟“运行后收尾”的夹具改为依赖 V2 的 `completeTaskRun`。
5. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；issue 状态、池索引、审查记录同步。
6. 人工冒烟（用户）：新建、手动运行、暂停、恢复一个定时任务；查看运行记录与日志；重启服务后错过的周期任务记为 missed。

## 2. 执行前核实（base `c8509ce`，按符号重定位）

### 2.1 设计意图是否已由 V2 覆盖

| 项                                      | 核实结果                                                                                                                                                                                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 周期任务算不出下次时间                  | `materializeDueOccurrences()`（`src/task-scheduler.ts:2671`）在 `computeNextRun` 抛错时调用 `materializeTaskOccurrence({ nextRun: null, missedReason: 'Invalid schedule: …' })`，随后 `updateTask(id, { status: 'paused', next_run: null })`。暂停而非完成的设计意图已成立 |
| 运行结束后的 `last_run` / `last_result` | `completeTaskRun()`（`src/db.ts:2523`）在终态事务内写 `scheduled_tasks.last_run/last_result`，并把 `once + next_run IS NULL` 置 `completed`；`completeIsolatedTaskRunWithWorkspaceResultIntent` 与 group 收尾路径同样写                                                    |
| 一次性任务完成翻转                      | `materializeTaskOccurrence`（`src/db.ts:2047`）对 missed once、`completeTaskRun`（`src/db.ts:2596`）、group 收尾（`src/db.ts:2742`、`:2851`）、cancel（`:3052`、`:3163`）均使用同一条件翻转                                                                                |
| 三 runner 入口                          | `runTask` 的唯一生产入口传 `durableRun: claim`（`src/task-scheduler.ts:2648`）；`runScriptTask` 与 `runGroupModeTask` 的唯一入口在 claim 后调用（`:2493`、`:2541`），且调用前已 `activeDurableTaskIds.add(task.id)`                                                        |
| 早退条件                                | `finalizeRecurringRun` 的 `preserveDefinitionCursor                                                                                                                                                                                                                        |     | activeDurableTaskIds.has(task.id)`（`:792`）对三 runner 恒真：`preserveDefinitionCursor = !!options?.durableRun`（`:860`），script/group 传入 `!!durableRun`（`:1431`、`:1858`）；`activeDurableTaskIds` 由三个入口在运行期间持有 |

结论：`finalizeRecurringRun` 之后的 `pauseTaskAfterRun` / `updateTaskAfterRun` 分支在生产中不可达；删除不改变 V2 行为，设计意图已有 V2 覆盖。无掉线缺口，无需先修掉线逻辑。

### 2.2 引用面（`git grep -w`，排除历史文档）

| 符号                       | 生产引用                                                        | 测试引用                                                                                                   | 处置                                                                                      |
| -------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `finalizeRecurringRun`     | 仅 `src/task-scheduler.ts`（定义 + 5 调用点）                   | 无                                                                                                         | 删除                                                                                      |
| `safeComputeNextRun`       | 仅 `src/task-scheduler.ts`（定义 + 5 调用点）                   | 无                                                                                                         | 删除                                                                                      |
| `preserveDefinitionCursor` | 仅 `src/task-scheduler.ts`                                      | 无                                                                                                         | 删除（参数与局部变量）                                                                    |
| `activeDurableTaskIds`     | 仅 `src/task-scheduler.ts`（唯一读者是 `finalizeRecurringRun`） | 无                                                                                                         | 删除（写点随之清掉）                                                                      |
| `pendingManualTaskIds`     | 仅 `src/task-scheduler.ts`（从未 add）                          | 无                                                                                                         | 删除                                                                                      |
| `isTaskReserved`           | 仅 `src/task-scheduler.ts`（无调用方）                          | 无                                                                                                         | 删除                                                                                      |
| `pauseTaskAfterRun`        | `src/task-scheduler.ts`、`src/db.ts`                            | 无                                                                                                         | 删除                                                                                      |
| `updateTaskAfterRun`       | `src/task-scheduler.ts`、`src/db.ts`                            | `tests/task-restart-recovery.test.ts`（专测）、`tests/task-continuation-scheduler.test.ts`（4 处模拟收尾） | 删除访问器；专测删除，4 处夹具删除（`runToTerminal` 的 `completeTaskRun` 已完成同一翻转） |

### 2.3 游离参数

删除调用点后 `runScriptTask` 的 `durableRun`、`runScriptTaskInner` / `runGroupModeTask` 的 `manualRun` 失去用途；`runTaskInner` 的 `options.manualRun` 仍在 `:1385` 使用，保留。`runGroupModeTask` 的 `durableRun` 仍用于 `storeGroupPromptAndDeliverRun` / legacy 分支，保留。

## 3. 用户决策

| 日期       | 决策                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------ |
| 2026-11-27 | **全删**：调度器死代码与 `updateTaskAfterRun` / `pauseTaskAfterRun` 一并删除，改写测试夹具与注释 |

## 4. 设计决定

**D1 调度器侧删除（`src/task-scheduler.ts`）。**

- 删除 `safeComputeNextRun`、`finalizeRecurringRun` 及其文档注释。
- 删除 5 处调用块：workspace 缺失早退（`:884–897`）、主路径收尾（`:1292–1317`）、script 无 `script_command`（`:1486–1501`）、script 主路径（`:1593–1615`）、group 模式 `finally`（`:1856–1867`）。`runningTaskIds.delete` 在 `runTask` / `runScriptTask` 的外层 `finally`、`runGroupModeTask` 自身的 `finally` 保留。
- 删除 `pendingManualTaskIds`、`isTaskReserved`；`getRunningTaskIds` 不再并入该空集合。
- 删除 `activeDurableTaskIds` 声明与 6 个读写点；`activeDurableExecutions`（另一集合）不动。
- 删除 `runScriptTask` 的 `durableRun` 参数、`runScriptTaskInner` 与 `runGroupModeTask` 的 `manualRun` 参数及实参。
- 注释收敛：`:1032` 的 #363 注释改为“V2 在物化时推进 next_run，运行结束由 `runTask` 的 finally 释放屏障”；`:1577` 只保留 `updateTaskRunLog` 兜底说明；`:3001` 的协议说明改为 `completeTaskRun` 的 once 翻转。

**D2 DB 访问器删除（`src/db.ts`）。**

- 删除 `updateTaskAfterRun`、`pauseTaskAfterRun` 及注释。
- `createContinuationTaskRun` 的注释（`:2230`）改为 `completeTaskRun` 的 once 翻转。

**D3 测试收敛。**

- `tests/task-restart-recovery.test.ts`：删 import 与“updateTaskAfterRun sets last_run and last_result”专测；其余重启决策用例保留。
- `tests/task-continuation-scheduler.test.ts`：删 4 处 `db.updateTaskAfterRun(task.id, null, 'done')` 与相关注释；`completed` 断言保留（由 `runToTerminal` 内的 `completeTaskRun` 产生）。
- 新增 `tests/issue26-scheduler-residue.test.ts`：
  - 源码契约：`src/task-scheduler.ts` 零出现 D1 符号，`src/db.ts` 零出现 D2 符号；
  - 行为锚点：损坏 cron 的到期任务经 `startSchedulerLoop` 后状态 `paused`、`next_run = null`、恰有一条 `missed` run 且 `error` 含 `Invalid schedule`。

## 5. 非目标

- 不改 V2 调度状态机、`task_runs` 表结构、SQL、事务边界、路由接口与 schema。
- 不动 `runGroupModeTask` 中 `durableRun` 为假时的 legacy 分支（类型已必填，分支早已不可达；不在本 issue 范围）。
- 不改 `docs/issues/ISSUE-25-*`、`docs/issue25-*` 等历史记载。
- 不重跑真实 Provider，不做实机冒烟（由用户执行）。

## 6. 测试计划

| 测试                                                | 目的                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------ |
| `tests/issue26-scheduler-residue.test.ts`（新）     | 删除契约 + 损坏 schedule 的 V2 暂停/ missed 行为锚点；Red 初始由契约失败 |
| `tests/task-restart-recovery.test.ts`               | 保留 cron 最小间隔与重启决策；删除被删访问器专测                         |
| `tests/task-continuation-scheduler.test.ts`         | 确认 once 任务由 `completeTaskRun` 翻转，continuation 链不变             |
| `tests/issue25-scheduler-retained-behavior.test.ts` | 重启 missed/backfill 回归锚点                                            |
| `tests/task-scheduler-contract.test.ts`             | 调度器契约与运行路径                                                     |

定向命令：

```bash
npx vitest run tests/issue26-scheduler-residue.test.ts tests/task-restart-recovery.test.ts tests/task-continuation-scheduler.test.ts tests/issue25-scheduler-retained-behavior.test.ts tests/task-scheduler-contract.test.ts
```

## 7. 范围声明

`.gatescope.json` 的 `base` 为 `c8509ce`；`allow`：

- `.gatescope.json`
- `docs/issue26-scheduler-legacy-residue-plan.md`
- `docs/issues/ISSUE-26-scheduler-legacy-finalize-and-manual-reservation.md`
- `docs/issues/README.md`
- `docs/审查记录.md`
- `src/task-scheduler.ts`
- `src/db.ts`
- `tests/**`

## 8. 风险与回滚

- `runningTaskIds` 释放：删除内层 `finally` 依赖外层 `runTask` / `runScriptTask` 的兜底与 `runGroupModeTask` 自身 `finally`；定向用例与全量 verify 覆盖。
- continuation 夹具：4 处手动翻转删除后，`completed` 断言依赖 `completeTaskRun` 的 once 翻转；若不成立改用 `updateTask` 夹具并记录偏差。
- 回滚：`git revert <提交号>`；任务基线 `c8509ce`。

## 9. 执行偏差

（交付时填写）

## 10. 审查与复核

（交付时填写）
