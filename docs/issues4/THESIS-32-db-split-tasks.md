# THESIS-32 db.ts 拆分（一）：任务域

| 字段          | 值                                                                      |
| ------------- | ----------------------------------------------------------------------- |
| 状态          | 已完成                                                                  |
| 领取人 / 分支 | ckq184 / `claude/thesis-32-db-split-tasks`                              |
| 优先级        | P2                                                                      |
| 类型          | 结构重构（搬代码，不改行为）                                            |
| 依赖          | THESIS-19、20、26、34（都改 `src/db.ts`）；池外 ISSUE-26 已合入或已取消 |
| 阻塞          | 33                                                                      |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 32 行                         |
| 预计改动路径  | `src/db.ts`、`src/db/**`（新建）、`src/store-helpers.ts`、`tests/**`    |
| 需用户决策    | 否                                                                      |
| 来源          | 方案 P7、§7.3                                                           |

## 目标

把 `src/db.ts` 里最大的一个领域——定时任务、任务运行、运行通知、运行日志的访问器（约 3,430 行）——搬到 `src/db/tasks.ts`（可再按"任务定义 / 运行 / 通知"细分），`src/db.ts` 对它们再导出。

## 现状（`248c7cb`）

- `src/db.ts` 9,510 行；schema 与迁移已在 `src/db-schema/`，`initDatabase` 是 136 行的外壳。
- 任务域约 :1238–4670，其中运行通知的合并、认领、租约代码约 :3188–4512；`completeTaskRunNotificationAttempt`（:4307，205 行）是 `db.ts` 里唯一超过 200 行的函数。
- 拆分先例：`src/memory-store.ts`、`src/channel-reliability-store.ts`、`src/owner-profile-store.ts` 用 `bind*Database(db)` 绑定连接，共用 `src/store-helpers.ts`。
- 113 个测试 `import '../src/db.js'`，19 个 `vi.mock('../src/db.js')`。

## 约束（db 拆分包通用）

- **`src/db.ts` 保留为唯一入口**：新模块的导出全部经 `db.ts` 再导出；生产代码继续 `import ... from './db.js'`，不得改为直接导入新模块——否则 `vi.mock('../src/db.js')` 拦不到，测试会静默走真库。
- 新模块通过 `db.ts` 提供的连接与预编译语句缓存访问数据库，沿用 `bind*Database` 先例或从 `db.ts` 取连接，二选一写进立项计划；不得各自打开连接。
- 读 `src/db.ts` 源码文本的测试（如 `tests/thesis-14-drop-dead-tables.test.ts`、`tests/thesis-07-*.test.ts`）改读对应新文件，断言不变。
- 不改任何 SQL、事务边界与函数签名。

## 非目标

- 不动 `src/db-schema/` 与迁移链。
- 不合并或简化任务通知的状态机（只搬）。

## 实现步骤

1. 基线全量测试通过。
2. 建 `src/db/`，搬任务域访问器，`db.ts` 再导出；调整内部共享的私有 helper（若被多个领域共用，移到 `src/db/shared.ts` 或 `store-helpers.ts`）。
3. 交付记录给出 `src/db.ts` 改前改后行数。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. `git grep -n "from '\\./db/" -- src ':!src/db.ts' ':!src/db/'` 无结果（生产代码不绕过入口）。
3. **人工冒烟（用户）**：新建、手动运行、暂停、恢复一个定时任务；查看运行记录与日志；重启服务后错过的周期任务记为 missed。

## 风险与回滚

- 回滚：`git revert <提交号>`。

## 交付记录

- 分支 / 工作树：`claude/thesis-32-db-split-tasks` / `.claude/worktrees/thesis-32`。提交：立项 `039b937`、交付 `ffabbdd`、合入 `f81ac03`；基线 `e3aa7dc`；已合入 main，未推送。
- 符号搬迁：`src/db.ts` 任务域 51 函数 + 5 通知载荷类型原样搬入 `src/db/tasks.ts`；`toUtf8String` / `toUtf8StringOrNull` 移至 `src/db/shared.ts`；`src/db.ts` 9,081 → 5,778 行，只保留 `export { ... } from './db/tasks.js'` 与 `export type { ... }` 再导出。
- 连接与依赖：`initDatabase()` 在 `ensureTaskTableColumns(ctx)` 后调用 `bindTasksDatabase(db, { ensureChatExists, storeMessageDirect })`，`closeDatabase()` 调用 `bindTasksDatabase(null)`；任务域无反向运行时导入，`typeof import('../db.js')` 仅为类型查询并在编译时擦除。
- 测试：新增 `tests/thesis-32-db-split-tasks.test.ts` 7 用例（51 函数/5 类型定义、db.ts 不再定义并再导出、51 个 `db[name] === tasks[name]` 恒等、生产入口不直连 `src/db/**`、`src/db/tasks.ts` 无运行时 `../db.js` 导入、入口可用）；`tests/issue26-scheduler-residue.test.ts` 源码断言按 issue 约束改读 `src/db/tasks.ts`，负向断言同时覆盖两份文件，强度未降。
- 门禁（交付前）：`npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过）；`node scripts/check-scope.mjs` 8 路径通过；`docs:check` 171 个 Markdown 通过；`git grep -n "from '\\./db/" -- src ':!src/db.ts' ':!src/db/'` 无结果。
- 规模：11 个路径（生产 3、测试 2、文档与声明 6）；生产净 +123（`src/db.ts` −3,303；`src/db/tasks.ts` +3,375、`src/db/shared.ts` +50），测试净 +212（+215/−3）。
- 合入：main `f81ac03`（`--no-ff`，无冲突，未推送）；合并树 `npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过，39.9s）、`check-scope` 11 路径通过、`docs:check` 171 个 Markdown 通过。
- 审查：规格符合性有条件通过（Critical 0 / Major 1 / Minor 6）、代码质量通过（Critical 0 / Major 0 / Minor 5）；Major 与可修 Minor 已在交付前关闭，处置见 `docs/审查记录.md` 同名小节与计划 §9/§10。
- 已知差异：`closeDatabase()` 解绑后任务访问器抛 undefined TypeError，基线为 `connection is not open`；全仓无按错误文案分支的代码，详见计划 §9。
- 人工冒烟（用户）：新建、手动运行、暂停、恢复一个定时任务；查看运行记录与日志；重启服务后错过的周期任务记为 missed。
- 未实机验收。
