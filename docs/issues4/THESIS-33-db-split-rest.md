# THESIS-33 db.ts 拆分（二）：其余领域

| 字段          | 值                                              |
| ------------- | ----------------------------------------------- |
| 状态          | 已完成                                          |
| 领取人 / 分支 | ckq184 / `claude/thesis-33-db-split-rest`       |
| 优先级        | P3                                              |
| 类型          | 结构重构（搬代码，不改行为）                    |
| 依赖          | THESIS-32                                       |
| 阻塞          | 无                                              |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 33 行 |
| 预计改动路径  | `src/db.ts`、`src/db/**`、`tests/**`            |
| 需用户决策    | 否                                              |
| 来源          | 方案 P7、§7.3                                   |

## 目标

按领域把 `src/db.ts` 剩余的访问器搬到 `src/db/` 下，`src/db.ts` 只留连接与启动（`initDatabase`、语句缓存、迁移前备份）和再导出。

## 范围（`248c7cb` 的分布，THESIS-19、20、26、32 合入后会变）

| 领域                                                                                              | 约行数 |
| ------------------------------------------------------------------------------------------------- | ------ |
| 聊天、消息、排队跟进                                                                              | 640    |
| 路由状态与会话（`// --- Router state accessors ---` :4671、`// --- Session accessors ---` :4722） | 290    |
| Agent 档案（运行策略、身份 hash、Prompt 版本、Builder 草稿、工作区绑定）                          | 1,370  |
| 工作区、运行会话、Agent 挂载投影                                                                  | 570    |
| 渠道账号                                                                                          | 400    |
| 注册群写入与白名单、渠道挂载、IM 上下文绑定（`// --- Registered group accessors ---` :6377 起）   | 690    |
| 工作区重建与删除（`rebuildWorkspacePersistentState`、`deleteGroupData`）                          | 450    |
| 置顶与 Web 消息分页（:8437、:8462）                                                               | 220    |
| 用户与用户会话（:8721、:9062）                                                                    | 480    |
| 子 Agent                                                                                          | 340    |

可以分两到三个提交，每个提交单独全绿。分节注释风格统一（现有 `// --- X ---` 与 `// ===== X =====` 混用）。

## 约束

同 [THESIS-32 的 db 拆分包通用约束](THESIS-32-db-split-tasks.md#约束db-拆分包通用)。

## 实现步骤

1. 基线全量测试通过。
2. 逐领域搬迁、再导出，每个领域一个提交。
3. 交付记录给出 `src/db.ts` 改前改后行数与 `src/db/` 各文件行数。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. 同 THESIS-32 验收 2（生产代码不绕过 `db.ts` 入口）。
3. **人工冒烟（用户）**：登录、新建工作区、对话、绑定渠道群、新建与编辑 Agent、记忆页浏览各一次；重启后数据都在。

## 风险与回滚

- 回滚：按领域提交逐个 `git revert`。

## 交付记录

- 分支 / 工作树：`claude/thesis-33-db-split-rest` / `.claude/worktrees/thesis-33`。提交：立项 `c9812fa`、批次 A `ddf6595`、B1+B2 `4437f31`、审查处置 `c7aba16`、交付文档本次提交；基线 `8beee34`；已合入 main `4177a40`（`--no-ff`），未推送。
- 符号搬迁：154 个函数 + 2 个接口（`WorkspaceRecord`、`AgentChannelMountRecord`）+ `VALID_ACTIVATION_MODES` 从 `src/db.ts` 搬到 10 个领域模块：`chats` 27、`sessions` 18、`agent-profiles` 28、`workspaces` 6+2 类型、`channel-accounts` 11、`group-registry` 24+常量、`workspace-lifecycle` 2、`web-accessors` 8、`accounts` 15、`sub-agents` 15；新增 `src/db/connection.ts` 承载共享连接。`src/db.ts` 5,779 → 716 行（B1+B2 时 717，审查处置删除一行解绑调用），只剩 schema/迁移前备份/`initDatabase`/`closeDatabase`/`isDatabaseInitialized`/`CURRENT_SCHEMA_VERSION` 与再导出。
- 连接与依赖：`initDatabase()` 在 PRAGMA/外键修复后、迁移 ctx 与 `ensureCoreTables` 前调用 `bindDatabase(db)`；`closeDatabase()` 不解绑（保留已关闭句柄，复现基线 better-sqlite3 错误文案），并清空 chats/accounts 两个语句缓存；`tasks.ts` 的 `bindTasksDatabase` 未动。领域模块只经 `getDatabase()` 取用，不各自开连接，也不运行时导入 `../db.js`。
- 语句缓存：`stmts()` 9 条 SQL 按使用方拆为 `chats.ts` 5 条 + `accounts.ts` 4 条，文本逐字一致；`getNewMessagesStmt` 的 LRU 原样随 `chats.ts`。
- 测试：新增 `tests/thesis-33-db-split-rest.test.ts` 15 用例（定义位置、再导出恒等、入口 from/副作用/动态 import、反向环 from/动态/require、连接纪律、启动面、bind 先于 ctx、close 清缓存且不解绑）；`thesis-14/18/19` 的负向断言扫描扩到 `src/db.ts + src/db/*.ts`、正向断言改读新模块，未删断言；逐符号 AST 打印比对 231 声明 0 差异；SQL 字面量多重集 0 增删；运行时导出 159 个基线符号 0 缺失。
- 门禁：基线 `8beee34` verify 6/6（381 文件 3,181 通过 / 23 跳过，46.2s）；批次 A `ddf6595` verify 6/6（382 文件 3,188 通过 / 23 跳过，40.8s，契约 7 用例）；B1+B2 干净树 verify 6/6（382 文件 3,195 通过 / 23 跳过，33.0s）；最终干净树 verify 6/6（382 文件 3,196 通过 / 23 跳过，33.9s）；`check-scope` 22 路径、`docs:check` 172 个 Markdown。
- 规模：22 个路径（生产 12、测试 4、文档与声明 6）；生产 +5,841/−5,273（净 +568，搬迁约 5.6k 行），测试 +417/−6（净 +411）。
- 过程偏差：B1/B2 首次提交漏掉 `src/db.ts`（`git add -A src/db` 不匹配 `src/db.ts`），审查判定不通过后压缩为 `4437f31` 并在干净树重验；`users.ts`/`registered-groups.ts` 改名 `accounts.ts`/`group-registry.ts` 以避开文档禁用路由子串。详见计划 §9。
- 审查：规格符合性首轮不通过（Critical 2：漏提交、日志归因），修复后复核通过（Critical 0 / Major 0 / Minor 11）；代码质量审查通过（Critical 0 / Major 0 / Minor 6），可修 Minor 已在 `c7aba16` 关闭；处置见 `docs/审查记录.md` 同名小节与计划 §10。
- 已知差异：`closeDatabase()` 不解绑，访问器关闭后错误文案与基线一致；`db.ts` 保留私有 `getRouterStateInternal`（迁移前备份专用，不导出）。
- 合入：main `4177a40`（`--no-ff`；冲突仅 `.gatescope.json` 与审查记录，保留 THESIS-29/30/31 全部小节并追加 THESIS-33；合并树 `npm run verify` 6/6 全绿（385 文件 3,215 通过 / 23 跳过，34.5s）、`check-scope` 22 路径、`docs:check` 172 个 Markdown；未推送）。
- 人工冒烟（用户）：登录、新建工作区、对话、绑定渠道群、新建与编辑 Agent、记忆页浏览各一次；重启后数据都在。
- 未实机验收。
