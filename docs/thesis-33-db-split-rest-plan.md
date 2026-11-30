# THESIS-33 db.ts 拆分（二）：其余领域 实施计划

> 来源：[THESIS-33](issues4/THESIS-33-db-split-rest.md)、personal-slim 方案 P7 与 §7.3。
> 依赖：THESIS-32 已合入 main（`f81ac03`），`src/db/tasks.ts` 已就位。
> 基线：`8beee34`（main tip，开工前 HEAD，回滚点）。
> 分支 / 工作树：`claude/thesis-33-db-split-rest` / `.claude/worktrees/thesis-33`。
> 版本：v1.1（2026-11-30；v1.0 实施后按两轮审查与干净树重验修正事实，补 §9/§10）。
> 合入：main `4177a40`（`--no-ff`，未推送）。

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
| 引用面       | `src/` 45 个文件从 `./db.js` 导入；`tests/` 19 个 `vi.mock('../src/db.js')`，均按导出名拦截，不经内部函数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 源码文本测试 | `tests/thesis-14`、`thesis-18`、`thesis-19` 读 `src/db.ts` 并对本任务要搬的符号做正向断言；`issue26-scheduler-residue` 的任务符号断言已覆盖 `db.ts` + `db/tasks.ts`，无需再改                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 拆分先例     | THESIS-32 的 `bindTasksDatabase(db, deps)`；其余 store 用 `bind*Database(db)`；共享 helper 在 `src/db/shared.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 基线门禁     | `make install` 后 `npm run verify` 6/6 全绿（381 文件 3,181 通过 / 23 跳过，46.2s；根目录单独 `npm ci` 缺 `web/` 依赖，typecheck 会失败）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## 3. 设计决定

**D1 十个领域模块，边界按 issue 表格。** 每个模块只搬同名领域，文件与符号：

| 模块                            | 职责                                                                  | 公开函数/类型 | 内部跨域导出（不进 `db.ts` 再导出）                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------- | --------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db/chats.ts`               | 聊天元数据、消息读写、追问队列、消息删除/查询                         | 27            | `parseChannelTurnContext`、`normalizeMessageRow`、`resetChatStatementCaches`                                                                                                                                                                                                                                                                                                  |
| `src/db/sessions.ts`            | router state、sessions、provider 会话清理                             | 18            | `sessionChannelOwnerKey`                                                                                                                                                                                                                                                                                                                                                      |
| `src/db/agent-profiles.ts`      | 运行策略、身份 hash、Prompt 版本、档案 CRUD、Builder 草稿、工作区绑定 | 28            | `migrateAgentProfileEffortPolicy`、`parseAgentProfileRuntimePolicy`、`insertAgentProfilePromptVersionSnapshot`、`removeLegacyAgentToolPolicies`、`backfillAgentProfileDefaultsAndWorkspaceMappings`                                                                                                                                                                           |
| `src/db/workspaces.ts`          | 工作区记录、运行会话投影、Agent 挂载投影、全量对账                    | 6 + 2 类型    | `syncWorkspaceRuntimeSessionProjection`、`syncWorkspaceFromRegisteredGroup`、`syncWorkspaceRuntimeSessionsForFolder`、`syncAgentChannelMountFromMount`、`syncAgentChannelMountsForWorkspaceFolder`、`syncAgentChannelMountsForWorkspaceJid`、`countAgentChannelMountsForProfile`、`reconcileCanonicalRuntimeProjections`、`deleteWorkspaceMirror`、`getWorkspaceJidForFolder` |
| `src/db/channel-accounts.ts`    | 渠道账号 CRUD 与行映射                                                | 11            | —                                                                                                                                                                                                                                                                                                                                                                             |
| `src/db/group-registry.ts`      | 注册群/白名单、渠道挂载、IM 上下文绑定、Home 组                       | 24 + 1 const  | `parseGroupRow`、`parseChannelMountRow`、`syncAllChannelMountsFromRegisteredGroups`、`RegisteredGroupRow`、`ChannelMountRow`                                                                                                                                                                                                                                                  |
| `src/db/workspace-lifecycle.ts` | `rebuildWorkspacePersistentState`、`deleteGroupData`                  | 2             | —                                                                                                                                                                                                                                                                                                                                                                             |
| `src/db/web-accessors.ts`       | 用户置顶、Web 消息分页/增量/预览                                      | 8             | —                                                                                                                                                                                                                                                                                                                                                                             |
| `src/db/accounts.ts`            | 账号 CRUD、用户会话                                                   | 15            | `resetUserStatementCaches`                                                                                                                                                                                                                                                                                                                                                    |
| `src/db/sub-agents.ts`          | 子 Agent CRUD 与状态迁移                                              | 15            | —（`deleteImContextBindingsByAgent` 随 `deleteAgent` 的私有依赖移入本模块）                                                                                                                                                                                                                                                                                                   |

`VALID_ACTIVATION_MODES` 随 `parseActivationMode` 放 `group-registry.ts`，由 `db.ts` 再导出（`src/routes/config.ts` 直接使用）。表中的“公开函数”按唯一名称计；`chats.ts`/`agent-profiles.ts` 含重载声明，源码 `export function` 行数会多出 3/7 行。`db.ts` 保留的第 13 个私有 helper 是 `getRouterStateInternal`（迁移前备份读取 `schema_version`，不导出）。

**D2 连接集中在 `src/db/connection.ts`。** issue 允许“沿用 bind 先例”或“从 db.ts 取连接”，不允许各自开连接。本任务新增：

```ts
let database: DbHandle | undefined;
export function bindDatabase(db: DbHandle | null): void;
export function getDatabase(): DbHandle; // 未初始化/已关闭时保留原生 TypeError，不额外包装
```

`initDatabase()` 在 schema 辅助函数就绪后、`ensureCoreTables(ctx)` 前调用 `bindDatabase(db)`；`closeDatabase()` **不解绑**：保留已关闭句柄，使访问器复现基线的 better-sqlite3 “database connection is not open”；重新 `initDatabase()` 时绑定新句柄。`tasks.ts` 的既有 `bindTasksDatabase` 不动。这样 10 个模块不需要各自重复 bind 参数，也不会反向 `import '../db.js'` 形成运行时环或被 `vi.mock` 替换。

**D3 模块间直接导入，`db.ts` 只做公开再导出。** 跨域 helper 在定义模块 `export`，但 `db.ts` 用显式名单再导出（不用 `export *`），保证公开面与 base 完全一致（154 函数 + 2 接口 + 1 常量 + 5 任务类型 + 4 启动符号）。模块环只允许“函数体内调用”：`agent-profiles ↔ accounts`、`agent-profiles ↔ workspaces ↔ group-registry`，全部为 ESM 函数声明提升，模块求值期不调用对方，无 TDZ。

**D4 语句缓存按领域拆分。** `stmts()` 的 9 条预编译语句按使用方拆到 `chats.ts`（messages 5 条）与 `accounts.ts`（user_sessions 4 条）；`getNewMessagesStmt` 的 LRU 缓存在 `chats.ts`。SQL 文本逐字不动。`closeDatabase()` 调用两个模块的 `reset*StatementCaches()`，保持“关闭后重新 init 不复用旧语句”的基线语义。

**D5 `initDatabase` 只留 shell。** 迁移 ctx 的 8 个 helper 改为从新模块导入；`ensureCoreTables` 等 `db-schema` 调用、PRAGMA、迁移前备份、schema 版本回写原样保留。

**D6 源码文本测试改读新模块。** 只改读取路径与扫描集合，断言字符串不变或加强：

- `thesis-14`：死表/死导出负向断言扫描 `src/db.ts` + `src/db/*.ts`；`updateLatestMessageTokenUsage` 正向断言改读 `chats.ts`；`CURRENT_SCHEMA_VERSION` 仍在 `db.ts`。
- `thesis-18`：空分节注释负向断言扫描 `src/db.ts` + `src/db/*.ts`；`deleteMessage` 改读 `chats.ts`，`closeDatabase` 仍在 `db.ts`。
- `thesis-19`：多用户死导出负向断言扫描 `src/db.ts` + `src/db/*.ts`；`forceActiveAdminRuntimesToHost` 改为在合并后的 db 层中断言存在（未定向读取 `group-registry.ts`，比计划更强）。
- `issue26-scheduler-residue` 已经同时读 `db.ts` 与 `db/tasks.ts`，不动。

**D7 交付提交切片。** 循环依赖（workspaces ↔ group-registry ↔ agent-profiles ↔ accounts）无法按单领域独立成绿，v1.0 计划分三批，实际落为两笔交付提交（issue 允许两到三笔）：

1. 交付 A：`chats` / `channel-accounts` / `sub-agents`（叶子域，53 函数），提交 `ddf6595`。
2. 交付 B1+B2：`sessions` / `agent-profiles` / `workspaces` / `group-registry` / `accounts`（91 函数 + 2 接口）与 `workspace-lifecycle` / `web-accessors`（10 函数）合并为一笔，`db.ts` 同步收尾，提交 `4437f31`。

合并原因见 §9：B1/B2 首次提交漏掉 `src/db.ts`，发现后压缩为一笔并在干净树重跑 verify。契约测试随批次增量扩展（7 → 14 → 15 用例）。

## 4. 非目标

- 不动 `src/db-schema/`、迁移链与 `CURRENT_SCHEMA_VERSION`。
- 不改 SQL、事务边界、函数签名；不重构任何领域内部逻辑。
- 不重拆 `src/db/tasks.ts`、`src/db/shared.ts`。
- 不改 `src/store-helpers.ts`、`src/memory-store.ts`、`src/owner-profile-store.ts`、`src/channel-reliability-store.ts` 的绑定方式。
- 不新增依赖；不跑真实 Provider；不做实机验收。

## 5. 测试计划

新增 `tests/thesis-33-db-split-rest.test.ts`，按 D7 分三批扩展（每批先 Red 后 Green）：

1. 定义位置：每个符号在对应模块以 `export function` / `export interface` / `export const` 定义；`src/db.ts` 不再定义。
2. 再导出恒等：`import * as db from '../src/db.js'` 与各模块命名空间逐一断言 `db[name] === module[name]`。
3. 入口规则：遍历 `src/**/*.ts`（排除 `src/db.ts`、`src/db/**`），断言无 `from './db/`、副作用 `import './db/…'` 或动态 `import('./db/…')`。
4. 反向环：10 个新模块不得运行时导入 `../db.js`（`from` / 动态 import / `require` 三种写法；允许 `typeof import` 类型查询）。
5. 连接纪律：新模块不得 `new Database(`（连接只由 `db.ts` 打开）。
6. 启动面：`db.ts` 仍定义 `CURRENT_SCHEMA_VERSION`、`isDatabaseInitialized`、`initDatabase`、`closeDatabase`，并保留 schema/备份 helper。
7. 绑定时机与缓存：`bindDatabase(db)` 位于 `ensureCoreTables(ctx)` 之前；`closeDatabase()` 调用两个 `reset*StatementCaches()` 且不解绑。
8. 最终 15 用例（7 个领域分组 + 启动面 + 绑定/缓存 + 入口 + 反向环 + 连接纪律）。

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
- 关闭语义：close 不解绑，保留已关闭句柄以复现基线错误文案；不新增 `if (!db)` 类早退。
- 源码断言弱化：只扩大扫描集合或改读新文件，不删断言。
- 回滚：`git revert c7aba16`、`4437f31`、`ddf6595`（或整体回到基线 `8beee34`）。

## 8. 验收对照

| 验收条件                          | 证据                                                                       |
| --------------------------------- | -------------------------------------------------------------------------- |
| 1. 154 函数 + 2 接口 + 1 常量搬家 | 契约测试 15 用例；运行时导出 159 个基线符号 0 缺失；db.ts 716 行（处置后） |
| 2. 生产不绕过入口                 | 契约测试入口扫描（from/副作用/动态）+ issue 的 `git grep` 0 结果           |
| 3. SQL/事务/签名不变              | 231 声明 AST 打印 0 差异；9 条语句 SQL 多重集一致；SQL 字面量 0 增删       |
| 4. 行为不变                       | 干净树 verify 6/6（382 文件 3,196 通过 / 23 跳过，33.9s）                  |
| 5. 门禁                           | `npm run verify` 6/6、`check-scope` 22 路径、`docs:check` 172 个           |
| 6. 人工冒烟                       | 用户执行；交付记录保留待办                                                 |

## 9. 执行偏差与已知差异

1. **提交切分与漏文件（已修复）。** v1.0 D7 计划三批；B1/B2 首次提交使用 `git add -A src/db`，该 pathspec 只匹配 `src/db/` 目录，未包含 `src/db.ts`。结果 `402d96e`/`82db8e5` 的树里 B1/B2 模块存在但入口未更新，HEAD 契约测试红（7/14），提交信息中的 verify 数字来自含未提交 `src/db.ts` 的脏工作树。规格审查 C1/C2 发现后：把 B1+B2 压缩为 `4437f31`（旧树→新树仅多 `src/db.ts`，194+/4,011−），在干净树重跑 `npm run verify` 6/6（382 文件 3,195 通过 / 23 跳过，33.0s）与 `check-scope` 21 路径；批次 A `ddf6595` 用独立 worktree 复核契约测试 7/7 + `tsc --noEmit` 通过。教训：`src/db` 不覆盖 `src/db.ts`，提交时显式列文件或 `git add -A src/db.ts src/db`；verify 日志应落盘 HEAD 与 `git status --porcelain`（门禁增强待办）。
2. **模块改名。** `users.ts` → `accounts.ts`、`registered-groups.ts` → `group-registry.ts`：`tests/thesis-10` 断言 CLAUDE.md 不含 `/users`、`/register` 子串，而模块表路径会命中。符号、SQL、行为不变。
3. **关闭语义。** v1.0 D2 原计划 `closeDatabase()` 解绑；审查发现解绑会让访问器报 `Cannot read properties of null`，并让 `deleteChannelMount` 的 `if (!db)` 从“继续并抛错”变成“静默早退”。改为 close 不解绑，保留已关闭句柄，复现基线 better-sqlite3 `database connection is not open`；`thesis-33` 用源码断言锁定该决定。
4. **语句缓存拆分口径。** 9 条 SQL 多重集与基线一致（chats 5 + accounts 4）；`stmts()` 是唯一有意改写的函数，`getNewMessagesStmt` 与 LRU 原样。
5. **`getRouterStateInternal` 保留在 `db.ts`。** 它是第 13 个私有 helper，供迁移前备份读取 `schema_version`，不导出、不进入公开面。
6. **保真证据口径。** 231 个顶层声明（154 公开函数 + 内部 helper + 类型 + 常量）按 AST 打印、去注释、`getDatabase()`→`db` 归一后 0 差异；未覆盖 import 语句本身（由 `tsc` 与契约测试覆盖），语句缓存另行比对。独立审查用不同脚本复核了 154 个公开函数签名与 SQL 字面量多重集，结论一致。
7. **数字修正。** 155→154、157（唯一导出函数）与 159（含重载行）口径、B1 92→91、引用面 48→45；立项提交 `c9812fa` 信息中的“155/三批”为历史提交，不重写。
8. **未实机验收。** 人工冒烟待用户执行。

## 10. 审查处置

- **规格符合性审查（首轮）：不通过（Critical 2 / Major 0 / Minor 8）。** C1/C2 为上述漏提交与门禁归因问题，恢复方式见 §9.1；Minor（48→45、D4 命名、D7 92→91、D1 清单、D6 表述、`getRouterStateInternal`、交付记录/README/审查记录、D7 批次数）已在 v1.1 修正或随交付提交闭合。
- **规格复核（第二轮）：通过（Critical 0 / Major 0 / Minor 11）。** 确认 HEAD 717 行（复核时点；处置后 716） `db.ts`、154 符号定义/再导出闭合、HEAD 契约测试 14/14（复核时点）、干净树门禁可高置信归因、批次 A 树 7/7 + tsc、压缩仅补 `db.ts`。剩余 Minor 均为文档/证据口径，见 §9；日志自证缺口登记为门禁增强待办。
- **代码质量审查：通过（Critical 0 / Major 0 / Minor 6）。** 已修：sessions 的 `path` 与 workspace-lifecycle 的 `AgentProfile` 死导入、`accounts` 旧名残留、连接关闭语义与注释、agent-profiles 常量位置、契约测试入口/反向环/bind 时机断言。未修（登记）：入口正则保守误报、私有 helper 未做负向断言、`dist/` 旧命名产物（gitignored）、门禁日志自证增强。
- 两轮审查输入均限定为 plan、`git diff 8beee34..HEAD` 与门禁输出，未重跑全量 verify；复核方定向用例 47/47 通过。
- 处置后：`npm run verify` 6/6（382 文件 3,196 通过 / 23 跳过，33.9s）、`check-scope` 22 路径。
