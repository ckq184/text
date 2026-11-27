# ISSUE-26 调度器旧收尾残留：finalizeRecurringRun 恒早退与 pendingManualTaskIds 无写入方

| 字段          | 值                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 状态          | 已完成                                                                                                                   |
| 领取人 / 分支 | ZCode / `claude/issue-26-scheduler-residue`                                                                              |
| 优先级        | P3                                                                                                                       |
| 类型          | 死代码（可能涉及 `src/db.ts` 访问器）                                                                                    |
| 依赖          | ISSUE-25（`durableRun` 已改必填）                                                                                        |
| 阻塞          | 无                                                                                                                       |
| 预计改动路径  | `src/task-scheduler.ts`、`src/db.ts`、`tests/task-restart-recovery.test.ts`、`tests/task-continuation-scheduler.test.ts` |
| 需用户决策    | **是**：`updateTaskAfterRun`、`pauseTaskAfterRun` 有专门测试和设计注释，属意图信号；删除范围需用户确认                   |
| 来源          | ISSUE-25 需求采访中的范围外发现，用户 2026-11-24 拍板“登记为新 issue”                                                    |

## 现状（以 ISSUE-25 交付提交 `a4fb4a0` 为准）

- `finalizeRecurringRun`（`src/task-scheduler.ts:788`）在 `preserveDefinitionCursor` 为真或任务在 `activeDurableTaskIds` 中时直接返回（`:796`）。ISSUE-25 之后三个 runner 只能带 `durableRun` 进入，`preserveDefinitionCursor` 恒为 `!!durableRun === true`，因此其后的 `updateTaskAfterRun` / `pauseTaskAfterRun` 在生产中永远不执行；V2 在物化 occurrence 时自行推进定义游标（`materializeDueOccurrences`）。
- 7 处调用点（`:889`、`:952`、`:1396`、`:1586`、`:1619`、`:1738`、`:1995`）连同它们前面的 `safeComputeNextRun` 计算都成了无效功。
- `updateTaskAfterRun`、`pauseTaskAfterRun`（`src/db.ts`）因此没有生效的生产调用方，只有 `tests/task-restart-recovery.test.ts`、`tests/task-continuation-scheduler.test.ts`（用来模拟“运行后收尾”）在用；`src/task-scheduler.ts` 中多处日志文案与注释（如 `:898`、`:1092`、`:1383`、continuation 清扫注释）以及 `src/db.ts` 一处注释仍以它为前提描述行为，需一并核实。
- `pendingManualTaskIds`（`:618`）从未被 `add`，只被 `isTaskReserved`、`getRunningTaskIds` 读取和 `startSchedulerLoop` 清空。

## 建议范围（待用户拍板）

1. 先核实 V2 下“周期任务无法计算下次时间时暂停而不是标记完成”这一设计意图（`finalizeRecurringRun` 注释）是否已由 `materializeDueOccurrences` 的 `Invalid schedule` 分支覆盖；若有缺口属于掉线逻辑，先请用户决定。
2. 视拍板：删除 `finalizeRecurringRun` 与各调用点的 `safeComputeNextRun` 计算，或保留并补注释。
3. 视拍板：删除 `updateTaskAfterRun`、`pauseTaskAfterRun` 并改写依赖它们的测试夹具与注释。
4. 删除 `pendingManualTaskIds` 及其读取点。
5. 删除前用 `git grep -w` 交叉核实，范围含 `tests/`、`docs/`。

## 交付记录

- 状态：已完成（2026-11-27），已合入 main `a6cd82a`（未推送）。分支 `claude/issue-26-scheduler-residue`；原提交 `2cadee2`/`4ba8f78`/`dee7e28`/`49e0a1c`/`950b7ae`，变基到含 THESIS-28 的 main `26aade6` 后为 `15f9c74`/`bf3e879`/`2462a00`/`2f3c347`/`157c437`；合入前分支 verify 6/6（380 文件，3174 通过 / 23 跳过，40.1s）。
- 范围：全删 `finalizeRecurringRun` / `safeComputeNextRun` / `preserveDefinitionCursor` / `activeDurableTaskIds`（恒早退链）、`pendingManualTaskIds` / `isTaskReserved`（无写入方/无调用方）、`updateTaskAfterRun` / `pauseTaskAfterRun`（删调用方后生产零引用）；改写 `task-restart-recovery`、`task-continuation-scheduler` 夹具；新增 `tests/issue26-scheduler-residue.test.ts` 契约与 V2 行为锚点。
- 设计意图核实：`materializeDueOccurrences()` 对损坏 schedule 物化 `missed` 记录并置 `paused`、`next_run = null`；`completeTaskRun()` 写 `last_run`/`last_result` 并完成 `once + next_run IS NULL → completed` 翻转。原 `finalizeRecurringRun` 分支在生产中不可达，删除不改变 V2 行为；无需先修掉线逻辑。
- 数据/接口：无 schema、迁移、SQL、事务边界、路由或对外函数签名变更；删除的仅为内部参数（`runScriptTask` 的 `durableRun`、`runGroupModeTask` 的 `manualRun`）。
- 门禁：`npm run verify` 6/6 全绿（379 文件，3169 通过 / 23 跳过）；`node scripts/check-scope.mjs` 7 路径通过；定向 65 用例（issue26 4 + restart 6 + continuation 15 + issue25 1 + scheduler-contract 39）通过。
- 审查：规格符合性“有条件通过”（Critical 0 / Major 1 / Minor 3，Major 为文档同步，随本提交闭合）；代码质量“通过”（Critical 0 / Major 0 / Minor 4）；复核“有条件通过”（Critical 0 / Major 1 / Minor 2，已在 `49e0a1c` 处置）。详见 `docs/审查记录.md`。
- 剩余风险/边界：`runningTaskIds` 释放点由 `runTaskInner` 内层后移到 `runTask` 外层 finally，处置后先释放再 `cleanupIsolatedTaskRun`；结果投影期间任务仍被 API/UI 视为 running，`PATCH /api/tasks/:id` 的不安全字段守卫可能更早返回 409，V2 调度准入走 `task_runs` 租约不受影响。两条防御性早退（workspace 缺失、`script_command` 为空）无直接用例，释放由外层 finally 结构性保证。
- 人工冒烟（用户）：新建、手动运行、暂停、恢复一个定时任务；查看运行记录与日志；重启服务后错过的周期任务记为 missed。
