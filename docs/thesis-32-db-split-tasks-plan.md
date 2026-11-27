# THESIS-32 db.ts 拆分（一）：任务域 实施计划

> 来源：[THESIS-32](issues4/THESIS-32-db-split-tasks.md)、personal-slim 方案 P7 与 §7.3。
> 依赖：THESIS-19、20、26、34 已完成；池外 ISSUE-26 已合入 main（`a6cd82a`）。
> 基线：`e3aa7dc`（main tip，含 THESIS-28 与 ISSUE-26；开工前 HEAD，回滚点）。基线实测：`npm run verify` 6/6 全绿（380 文件，3174 通过 / 23 跳过，39.6s）。
> 分支 / 工作树：`claude/thesis-32-db-split-tasks` / `.claude/worktrees/thesis-32`。
> 版本：v1.1（2026-11-27；v1.0 实施后按审查结论修正 §2/§5 事实并补 §9/§10）。

## 1. 目标与完成条件

把 `src/db.ts` 中最大的领域——定时任务定义、任务运行、运行通知、运行日志的访问器——搬到 `src/db/tasks.ts`，`src/db.ts` 作为唯一入口再导出全部符号。纯搬运，不改 SQL、事务边界、函数签名与行为。

完成条件：

1. 任务域 51 个函数与 5 个通知载荷类型不再定义在 `src/db.ts`，改由 `src/db/tasks.ts` 定义；`src/db.ts` 再导出全部 56 个符号，名称与签名不变。
2. 生产代码继续 `import ... from './db.js'`；`git grep -n "from '\\./db/" -- src ':!src/db.ts' ':!src/db/'` 无结果。
3. 不改任何 SQL、事务边界、函数签名；任务状态机只搬不简化。
4. 行为不变：既有 380 文件 / 3174 用例全绿；新增契约测试锁定再导出恒等与生产入口规则。
5. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`CLAUDE.md` 模块表同步。
6. 人工冒烟（用户）：新建、手动运行、暂停、恢复一个定时任务；查看运行记录与日志；重启服务后错过的周期任务记为 missed。

## 2. 执行前核实（base `e3aa7dc`，按符号重定位）

| 项           | 核实结果                                                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db.ts`  | 9,081 行；schema/迁移在 `src/db-schema/`，`initDatabase` 为外壳                                                                                                                                                                                                |
| 任务域范围   | 任务定义/运行/通知 `:1227`（`type CreateTaskInput`）至 `:4530`（`cleanupOldTaskRunLogs` 结束），`getTaskRunLogs` 单独位于 `:8373–8388`；合计 3,320 行                                                                                                          |
| 导出符号     | 56 个：51 个函数 + 5 个通知载荷类型（`TaskRunTextNotificationPayload`、`TaskRunAtomicNotificationPayload`、`TaskRunNotificationPayload`、`TaskRunNotificationReceipt`、`ClaimedTaskRunNotification`）                                                          |
| 数据库访问   | `db.prepare` 90 处、`db.transaction` 23 处、`crypto` 3 处；`stmts()` 与 `logger` 在任务域零使用                                                                                                                                                                |
| 跨域依赖     | `toUtf8String` / `toUtf8StringOrNull`（任务域与 messages 域共用）；`ensureChatExists` ×2、`storeMessageDirect` ×2（任务域调用 messages 域）                                                                                                                    |
| 引用面       | 117 个测试文件提到 `src/db.js`，其中 19 个 `vi.mock('../src/db.js')`；`src/` 23 个文件从 `./db.js` 导入                                                                                                                                                        |
| 源码文本测试 | `thesis-14`、`thesis-18`、`thesis-19` 读 `src/db.ts`，断言对象均为 schema 版本、用户访问器与非任务符号，无需改读新文件；`issue26-scheduler-residue` 也读 `src/db.ts` 并断言 `createTask`/`completeTaskRun` 存在，须改读 `src/db/tasks.ts`（实施时发现，见 §9） |
| 拆分先例     | `memory-store.ts`、`channel-reliability-store.ts`、`owner-profile-store.ts` 用 `bind*Database(db)` 绑定连接，共用 `src/store-helpers.ts`                                                                                                                       |

## 3. 设计决定

**D1 单一 `src/db/tasks.ts`。** issue 允许再按“任务定义 / 运行 / 通知”细分；本次不细分：三者互调密集（定义 ↔ 运行、运行 ↔ 通知、wake ↔ 通知），拆成多文件会引入模块环。单文件约 3,320 行，领域边界单一，后续可在 THESIS-33 之后按需再拆。

**D2 共享文本 helper 移到 `src/db/shared.ts`。** 把 `toUtf8String` / `toUtf8StringOrNull` 连同文档注释原样移入，`db.ts` 与 `db/tasks.ts` 都从 `./db/shared.js` 导入。不导出给生产其它模块，保持私有。

**D3 连接与依赖用 bind 注入。** `src/db/tasks.ts` 声明模块级连接与依赖：

```ts
type DbHandle = InstanceType<typeof Database>;
let db: DbHandle;
let helpers: TaskStoreDependencies;

export interface TaskStoreDependencies {
  ensureChatExists(chatJid: string): void;
  storeMessageDirect: typeof import('../db.js').storeMessageDirect;
}

export function bindTasksDatabase(
  database: DbHandle | null,
  dependencies?: TaskStoreDependencies,
): void;
```

`initDatabase()` 在 `ensureTaskTableColumns(ctx)` 之后调用 `bindTasksDatabase(db, { ensureChatExists, storeMessageDirect })`；`closeDatabase()` 调用 `bindTasksDatabase(null)`。理由：任务域是 `db.ts` 的“下游领域”，反向 `import { ensureChatExists } from '../db.js'` 会形成运行时环，且 `vi.mock('../src/db.js')` 会把内部依赖一起替换；注入避免两类问题。`db` 未绑定时访问器的失败方式与基线一致（`db.prepare` 抛 TypeError）。

**D4 `src/db.ts` 再导出。** 函数与类型分别 `export { ... } from './db/tasks.js'` 与 `export type { ... } from './db/tasks.js'`；所有名称保持原样。`src/db.ts` 不再定义任务函数。

**D5 `getTaskRunLogs` 一并搬走。** 它虽位于 Web API 分区，但属于任务日志域；`src/db.ts` 再导出。

**D6 `CLAUDE.md` 模块表。** `src/db.ts` 行改为“Schema、迁移与再导出入口”，新增 `src/db/tasks.ts` 行“定时任务定义 / 运行 / 通知 / 日志访问器”。

## 4. 非目标

- 不动 `src/db-schema/`、迁移链与 `CURRENT_SCHEMA_VERSION`。
- 不改 SQL、事务边界、函数签名、任务通知状态机。
- 不拆任务域以外的领域（THESIS-33）。
- 不改 `src/store-helpers.ts`（本次用 `src/db/shared.ts`）。
- 不重跑真实 Provider，不做实机验收。

## 5. 测试计划

新增 `tests/thesis-32-db-split-tasks.test.ts`（Red 初始失败）：

1. 源码契约：`src/db/tasks.ts` 定义 51 个任务函数与 5 个类型；`src/db.ts` 不再定义其中任一函数；`src/db.ts` 含 `from './db/tasks.js'` 再导出。
2. 再导出恒等：`import * as db from '../src/db.js'` 与 `import * as tasks from '../src/db/tasks.js'`，对 51 个函数逐一断言 `db[name] === tasks[name]`。
3. 入口规则：遍历 `src/**/*.ts`（排除 `src/db.ts`、`src/db/**`），断言无 `from './db/` 导入。
4. 生产入口仍可用：`db.initDatabase`、`db.createTask` 等通过 `db.js` 暴露（由既有 3,174 用例兜底行为）。

既有测试不改：全部经 `src/db.js` 再导出继续工作；读源码文本的 `thesis-14`/`thesis-18`/`thesis-19` 断言不涉及任务符号。唯一例外是 `issue26-scheduler-residue` 的任务入口源码断言，按 issue 约束改读 `src/db/tasks.ts`（见 §9）。

定向命令：

```bash
npx vitest run tests/thesis-32-db-split-tasks.test.ts tests/task-scheduler-contract.test.ts tests/task-runs-v2.test.ts tests/task-continuation-scheduler.test.ts tests/task-notification-wake.test.ts
```

## 6. 范围声明

`.gatescope.json` 的 `base` 为 `e3aa7dc`；`allow`：

- `.gatescope.json`
- `CLAUDE.md`
- `docs/thesis-32-db-split-tasks-plan.md`
- `docs/issues4/THESIS-32-db-split-tasks.md`
- `docs/issues4/README.md`
- `docs/审查记录.md`
- `src/db.ts`
- `src/db/**`
- `tests/**`

## 7. 风险与回滚

- 搬运保真：用脚本按行切出任务域，避免手工抄写；`tsc --noEmit`、全量测试与新增恒等契约校验。
- 循环依赖：只允许 `db.ts → db/tasks.ts → db/shared.ts`；任务域对 messages 域的两个函数用注入，不反向导入。
- `vi.mock` 拦截：生产入口保持 `db.js`，内部模块不再从 `db.js` 运行时导入。
- 回滚：`git revert <提交号>`；任务基线 `e3aa7dc`。

## 8. 验收对照

| 验收条件                | 证据                                            |
| ----------------------- | ----------------------------------------------- |
| 1. 56 符号搬家 + 再导出 | `git grep` 定义位置、契约测试恒等断言           |
| 2. 生产不绕过入口       | 契约测试入口扫描 + issue 的 `git grep`          |
| 3. SQL/事务/签名不变    | diff 只含搬移与 import/绑定；`git diff -M` 审阅 |
| 4. 行为不变             | 全量 verify 380+ 文件                           |
| 5. 门禁                 | verify 6/6、check-scope、docs:check             |
| 6. 冒烟                 | 用户执行                                        |

## 9. 执行偏差

1. **ISSUE-26 源码测试改读新文件（修正 §2/§5 事实）。** 计划写“源码文本测试只有 thesis-14/18/19，无需改读”，实际 `tests/issue26-scheduler-residue.test.ts` 也读 `src/db.ts` 并断言 `export function createTask(` / `completeTaskRun(` 存在。按 issue 约束“读 `src/db.ts` 源码文本的测试改读对应新文件，断言不变”，该测试改为：删除断言同时覆盖 `src/db.ts` 与 `src/db/tasks.ts`，入口存在断言改读 `src/db/tasks.ts`。断言强度未降（负向覆盖面更广，正向由新增契约测试的再导出断言补位）。
2. **规模。** `src/db.ts` 9,081 → 5,778 行（净 −3,303）；新增 `src/db/tasks.ts` 3,375 行、`src/db/shared.ts` 50 行、`tests/thesis-32-db-split-tasks.test.ts` 209 行；生产净 +123，测试净 +212。变更 11 个路径（生产 3、测试 2、文档与声明 6），低于约 30 文件拆分阈值；本任务以搬运为主，净增行阈值不适用。
3. **绑定生命周期与失败方式。** `initDatabase()` 在 `ensureTaskTableColumns(ctx)` 后绑定；`closeDatabase()` 先解绑再关闭连接。从未 init 时任务访问器在 `db.prepare` 抛 TypeError，与基线一致；close 之后访问器抛 `Cannot read properties of undefined (reading 'prepare')`，基线则为 better-sqlite3 的 `connection is not open`。两者同为 TypeError，全仓无按错误文案分支的代码；这是 D3 “close 解绑”的固有结果，记录为已知差异。
4. **新模块导出面。** 按 D2/D3，`bindTasksDatabase`、`TaskStoreDependencies` 与 `db/shared.ts` 的两个 helper 不再导出；issue 约束“新模块的导出全部经 db.ts 再导出”落实为 56 个被搬符号全部再导出，基础设施符号保持内部。生产直连由契约测试与 `git grep` 双门禁锁定。
5. **测试与门禁。** 基线 380 文件 / 3,174 通过 / 23 跳过 → 381 文件 / 3,181 通过 / 23 跳过（+1 文件 7 用例）。期间一次全量复跑出现 1 个未捕获名称的瞬时失败（输出被摘要过滤），立即复测连续两次全绿；按 `tests/load-sensitive-budget-contract.test.ts` 的负载敏感预算定性，未定位到具体用例，证据按“未定位、两次复跑全绿”记录。

## 10. 审查与复核

- 审查对象：`e3aa7dc..工作树`（立项 `039b937` 之后）。两轮独立代理审查并行：规格符合性、代码质量。
- 规格符合性：**有条件通过**（Critical 0 / Major 1 / Minor 6）。Major 为计划 §2/§5 与 ISSUE-26 测试实际改动不符、§9 未填；已在本文 §2、§5、§9 与交付记录关闭。Minor 处置：入口测试补动态 import 与 `../db.js` 反向环断言（已修）；源码正则可命中注释/字符串留待后续 AST 化（登记）；`dependencies` 可选（登记，签名按 D3 锁定）；close 后错误文案差异（§9 记录）；行数与瞬时失败证据（§9/交付记录补齐）；内部符号不再导出（§9 记录）。
- 代码质量：**通过**（Critical 0 / Major 0 / Minor 5）。已修：`db.ts` 未使用的 `toUtf8StringOrNull` 导入、文件头“定时任务”分区描述、入口测试动态 import/反向环缺口。登记：`bindTasksDatabase` 依赖可选（同规格 m3）、close 后错误文案（同规格 m4）、源码正则匹配注释/字符串（同规格 m2）。
- 修复后定向：`tests/thesis-32-db-split-tasks.test.ts` + `tests/issue26-scheduler-residue.test.ts` 共 11 用例通过；`npx tsc --noEmit` 通过。
- 终验：`npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过，40.2s）；`node scripts/check-scope.mjs` 8 路径通过；`docs:check` 171 个 Markdown 通过。
- 合入：main `f81ac03`（`--no-ff`，无冲突，未推送）；合并树 `npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过，39.9s）、`check-scope` 11 路径通过、`docs:check` 171 个 Markdown 通过。
