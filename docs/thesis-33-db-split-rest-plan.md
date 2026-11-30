# THESIS-33 db.ts 拆分（二）：其余领域 实施计划

> 来源：[THESIS-33](issues4/THESIS-33-db-split-rest.md)、personal-slim 方案 P7 与 §7.3。
> 依赖：THESIS-32 已合入 main（`f81ac03`），`src/db/tasks.ts` 已就位。
> 基线：`8beee34`（main tip，开工前 HEAD，回滚点）。
> 分支 / 工作树：`claude/thesis-33-db-split-rest` / `.claude/worktrees/thesis-33`。
> 版本：v1.0（2026-11-27）。

## 1. 目标与完成条件

把 `src/db.ts` 剩余的访问器按领域搬到 `src/db/` 下，`src/db.ts` 只保留连接与启动（`CURRENT_SCHEMA_VERSION`、语句缓存之外的 schema 辅助、迁移前备份、`initDatabase`、`closeDatabase`）与再导出。纯搬运，不改 SQL、事务边界、函数签名与行为。

完成条件：

1. 154 个函数与 2 个接口不再定义在 `src/db.ts`，改由 10 个领域模块定义；`src/db.ts` 再导出全部符号，名称与签名不变。
2. 生产代码继续 `import ... from './db.js'`；`git grep -n "from '\\./db/" -- src ':!src/db.ts' ':!src/db/'` 无结果。
3. 不改任何 SQL、事务边界、函数签名；不合并/简化任何状态机与校验。
4. 行为不变：既有 381 文件 / 3,181 用例全绿；新增契约测试锁定定义位置、再导出恒等与生产入口规则。
5. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`CLAUDE.md` 模块表同步。
6. 人工冒烟（用户）：登录、新建工作区、对话、绑定渠道群、新建与编辑 Agent、记忆页浏览各一次；重启后数据都在。

## 2. 执行前核实（base `8beee34`）

| 项           | 核实结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db.ts`  | 5,779 行；157 个唯一 `export function`（含 `initDatabase`/`closeDatabase`/`isDatabaseInitialized`；`computeAgentProfileIdentityHash` 有 3 个重载声明），7 个导出类型（5 个任务载荷类型再导出 + `WorkspaceRecord`/`AgentChannelMountRecord`）                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 任务域       | 已在 `src/db/tasks.ts`（3,375 行），`db.ts` 只再导出；本任务不碰                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 领域分布     | chats/messages/追问队列 `:593–1178`；router state + sessions `:1246–1475`、`:2827–2899`；agent profiles `:1477–2826`；workspaces 投影 `:3060–3507`；channel accounts `:3519–3800`；registered groups / mounts / IM bindings `:2901–3058`、`:3060–3079`、`:3802–4524`、`:4755–4797`；workspace 重建与删除 `:4533–4743`、`:4799–4891`；pins + Web 分页 `:4893–5085`；users/user sessions `:5087–5412`；sub-agents `:5414–5688`；messages 尾部 `:5690–5763`                                                                                                                                                                                                                                                |
| 跨域依赖     | sessions → workspaces（`syncWorkspaceRuntimeSessionProjection`）；agent-profiles → accounts（`getActiveAccount`）与 workspaces（`countAgentChannelMountsForProfile`、`syncAgentChannelMountsForWorkspaceFolder`）；workspaces → agent-profiles（`getWorkspaceAgentProfileId`）、group-registry（`getRegisteredGroup`/`parseGroupRow`/`parseChannelMountRow`）、sub-agents（`getAgent`）；group-registry → workspaces/agent-profiles/chats/sub-agents；accounts → agent-profiles（`getOrCreateDefaultAgentProfile`）；workspace-lifecycle → sessions/chats/group-registry；web-accessors → chats（`normalizeMessageRow`）；`initDatabase` 的迁移 ctx 需要 chats/agent-profiles/workspaces 的 8 个 helper |
| 引用面       | `src/` 48 个文件从 `./db.js` 导入；`tests/` 19 个 `vi.mock('../src/db.js')`，均按导出名拦截，不经内部函数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 源码文本测试 | `tests/thesis-14`、`thesis-18`、`thesis-19` 读 `src/db.ts` 并对本任务要搬的符号做正向断言；`issue26-scheduler-residue` 的任务符号断言已覆盖 `db.ts` + `db/tasks.ts`，无需再改                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 拆分先例     | THESIS-32 的 `bindTasksDatabase(db, deps)`；其余 store 用 `bind*Database(db)`；共享 helper 在 `src/db/shared.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 基线门禁     | `make install` 后 `npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过，46.2s；根目录单独 `npm ci` 缺 `web/` 依赖，typecheck 会失败）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## 3. 设计决定

**D1 十个领域模块，边界按 issue 表格。** 每个模块只搬同名领域，文件与符号：

| 模块                            | 职责                                                                  | 公开函数/类型 | 内部跨域导出（不进 `db.ts` 再导出）                                                                                                                                                                                                                                                                                                               |
| ------------------------------- | --------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db/chats.ts`               | 聊天元数据、消息读写、追问队列、消息删除/查询                         | 27            | `parseChannelTurnContext`、`normalizeMessageRow`、`resetChatStatementCaches`                                                                                                                                                                                                                                                                      |
| `src/db/sessions.ts`            | router state、sessions、provider 会话清理                             | 18            | `sessionChannelOwnerKey`                                                                                                                                                                                                                                                                                                                          |
| `src/db/agent-profiles.ts`      | 运行策略、身份 hash、Prompt 版本、档案 CRUD、Builder 草稿、工作区绑定 | 28            | `migrateAgentProfileEffortPolicy`、`parseAgentProfileRuntimePolicy`、`insertAgentProfilePromptVersionSnapshot`、`removeLegacyAgentToolPolicies`、`backfillAgentProfileDefaultsAndWorkspaceMappings`                                                                                                                                               |
| `src/db/workspaces.ts`          | 工作区记录、运行会话投影、Agent 挂载投影、全量对账                    | 6 + 2 类型    | `syncWorkspaceRuntimeSessionProjection`、`syncWorkspaceFromRegisteredGroup`、`syncWorkspaceRuntimeSessionsForFolder`、`syncAgentChannelMountFromMount`、`syncAgentChannelMountsForWorkspaceFolder`、`syncAgentChannelMountsForWorkspaceJid`、`countAgentChannelMountsForProfile`、`reconcileCanonicalRuntimeProjections`、`deleteWorkspaceMirror` |
| `src/db/channel-accounts.ts`    | 渠道账号 CRUD 与行映射                                                | 11            | —                                                                                                                                                                                                                                                                                                                                                 |
| `src/db/group-registry.ts`      | 注册群/白名单、渠道挂载、IM 上下文绑定、Home 组                       | 24 + 1 const  | `parseGroupRow`、`parseChannelMountRow`                                                                                                                                                                                                                                                                                                           |
| `src/db/workspace-lifecycle.ts` | `rebuildWorkspacePersistentState`、`deleteGroupData`                  | 2             | —                                                                                                                                                                                                                                                                                                                                                 |
| `src/db/web-accessors.ts`       | 用户置顶、Web 消息分页/增量/预览                                      | 8             | —                                                                                                                                                                                                                                                                                                                                                 |
| `src/db/accounts.ts`            | 账号 CRUD、用户会话                                                   | 15            | `resetUserStatementCaches`                                                                                                                                                                                                                                                                                                                        |
| `src/db/sub-agents.ts`          | 子 Agent CRUD 与状态迁移                                              | 15            | —（`deleteImContextBindingsByAgent` 随 `deleteAgent` 的私有依赖移入本模块）                                                                                                                                                                                                                                                                       |

`VALID_ACTIVATION_MODES` 随 `parseActivationMode` 放 `group-registry.ts`，由 `db.ts` 再导出（`src/routes/config.ts` 直接使用）。

**D2 连接集中在 `src/db/connection.ts`。** issue 允许“沿用 bind 先例”或“从 db.ts 取连接”，不允许各自开连接。本任务新增：

```ts
let database: DbHandle | null = null;
export function bindDatabase(db: DbHandle | null): void;
export function getDatabase(): DbHandle; // 未绑定/已关闭时保留原生 TypeError，不额外包装
```

`initDatabase()` 在 schema 辅助函数就绪后、`ensureCoreTables(ctx)` 前调用 `bindDatabase(db)`；`closeDatabase()` 调用 `bindDatabase(null)`。`tasks.ts` 的既有 `bindTasksDatabase` 不动。这样 10 个模块不需要各自重复 bind 参数，也不会反向 `import '../db.js'` 形成运行时环或被 `vi.mock` 替换。

**D3 模块间直接导入，`db.ts` 只做公开再导出。** 跨域 helper 在定义模块 `export`，但 `db.ts` 用显式名单再导出（不用 `export *`），保证公开面与 base 完全一致（154 函数 + 2 接口 + 1 常量 + 5 任务类型 + 4 启动符号）。模块环只允许“函数体内调用”：`agent-profiles ↔ accounts`、`agent-profiles ↔ workspaces ↔ group-registry`，全部为 ESM 函数声明提升，模块求值期不调用对方，无 TDZ。

**D4 语句缓存按领域拆分。** `stmts()` 的 9 条预编译语句按使用方拆到 `chats.ts`（messages 5 条）与 `users.ts`（user_sessions 4 条）；`getNewMessagesStmt` 的 LRU 缓存在 `chats.ts`。SQL 文本逐字不动。`closeDatabase()` 调用两个模块的 `reset*StatementCaches()`，保持“关闭后重新 init 不复用旧语句”的基线语义。

**D5 `initDatabase` 只留 shell。** 迁移 ctx 的 8 个 helper 改为从新模块导入；`ensureCoreTables` 等 `db-schema` 调用、PRAGMA、迁移前备份、schema 版本回写原样保留。

**D6 源码文本测试改读新模块。** 只改读取路径与扫描集合，断言字符串不变或加强：

- `thesis-14`：死表/死导出负向断言扫描 `src/db.ts` + `src/db/*.ts`；`updateLatestMessageTokenUsage` 正向断言改读 `chats.ts`；`CURRENT_SCHEMA_VERSION` 仍在 `db.ts`。
- `thesis-18`：空分节注释负向断言扫描 `src/db.ts` + `src/db/*.ts`；`deleteMessage` 改读 `chats.ts`，`closeDatabase` 仍在 `db.ts`。
- `thesis-19`：多用户死导出负向断言扫描 `src/db.ts` + `src/db/*.ts`；`forceActiveAdminRuntimesToHost` 改读 `group-registry.ts`。
- `issue26-scheduler-residue` 已经同时读 `db.ts` 与 `db/tasks.ts`，不动。

**D7 交付提交切片。** 循环依赖（workspaces ↔ group-registry ↔ agent-profiles ↔ accounts）无法按单领域独立成绿，故分三批：

1. 交付 A：`chats` / `channel-accounts` / `sub-agents`（叶子域，53 函数）。
2. 交付 B1：`workspaces` / `group-registry` / `agent-profiles` / `users` / `sessions`（92 函数 + 2 接口），一次搬完强连通分量。
3. 交付 B2：`workspace-lifecycle` / `web-accessors`（10 函数），`db.ts` 收尾。

契约测试随批次增量扩展，保证每个提交单独全绿。

## 4. 非目标

- 不动 `src/db-schema/`、迁移链与 `CURRENT_SCHEMA_VERSION`。
- 不改 SQL、事务边界、函数签名；不重构任何领域内部逻辑。
- 不重拆 `src/db/tasks.ts`、`src/db/shared.ts`。
- 不改 `src/store-helpers.ts`、`src/memory-store.ts`、`src/owner-profile-store.ts`、`src/channel-reliability-store.ts` 的绑定方式。
- 不新增依赖；不跑真实 Provider；不做实机验收。

## 5. 测试计划

新增 `tests/thesis-33-db-split-rest.test.ts`，按 D7 分三批扩展（每批先 Red 后 Green）：

1. 定义位置：每个符号在对应模块以 `export function` / `export interface` 定义；`src/db.ts` 不再定义。
2. 再导出恒等：`import * as db from '../src/db.js'` 与各模块命名空间逐一断言 `db[name] === module[name]`。
3. 入口规则：遍历 `src/**/*.ts`（排除 `src/db.ts`、`src/db/**`），断言无 `from './db/` 导入（含动态 import）。
4. 反向环：10 个新模块不得运行时导入 `../db.js`（允许 `typeof import` 类型查询）。
5. 连接纪律：新模块不得 `new Database(`（连接只由 `db.ts` 打开）。
6. 启动面：`db.ts` 仍定义 `CURRENT_SCHEMA_VERSION`、`isDatabaseInitialized`、`initDatabase`、`closeDatabase`，并保留 schema/备份 helper。

定向命令：

```bash
npx vitest run tests/thesis-33-db-split-rest.test.ts tests/thesis-14-drop-dead-tables.test.ts tests/thesis-18-dead-code-sweep.test.ts tests/thesis-19-single-account-gate.test.ts tests/db-upgrade-safety.test.ts
```

全量回归：`npm run verify`。

## 6. 范围声明

`.gatescope.json` 的 `base` 为 `8beee34`；`allow`：

- `.gatescope.json`
- `CLAUDE.md`
- `docs/thesis-33-db-split-rest-plan.md`
- `docs/issues4/THESIS-33-db-split-rest.md`
- `docs/issues4/README.md`
- `docs/审查记录.md`
- `src/db.ts`
- `src/db/**`
- `tests/**`

## 7. 风险与回滚

- 搬运保真：用 AST/行号脚本切出领域块，避免手工抄写；逐批 `npx tsc --noEmit` + 全量 verify + 契约恒等校验。
- 循环依赖：只允许函数体内调用，模块求值期零调用；`tsc` 与 vitest 双跑验证。
- `vi.mock`：生产入口仍为 `db.js`；新模块不运行时导入 `../db.js`。
- 语句缓存：SQL 文本不变，仅缓存归属拆分；close 时清空两个缓存。
- 源码断言弱化：只扩大扫描集合或改读新文件，不删断言。
- 回滚：按批次 `git revert <提交号>`；基线 `8beee34`。

## 8. 验收对照

| 验收条件                          | 证据                                                |
| --------------------------------- | --------------------------------------------------- |
| 1. 154 函数 + 2 接口 + 1 常量搬家 | 契约测试定义位置 + 恒等断言；`git grep` 定义位置    |
| 2. 生产不绕过入口                 | 契约测试入口扫描 + issue 的 `git grep`              |
| 3. SQL/事务/签名不变              | diff 只含搬移与 import/绑定；逐函数字节比对（脚本） |
| 4. 行为不变                       | 全量 verify（381 文件 / 3,181 用例基线）            |
| 5. 门禁                           | `npm run verify` 6/6、`check-scope`、`docs:check`   |
| 6. 人工冒烟                       | 用户执行；交付记录保留待办                          |
