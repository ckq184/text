# THESIS-23 兼容残留收口与 pre-V5 供应商配置迁移

| 字段          | 值                                                                                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态          | 已完成                                                                                                                                                                                                                                                                                                                                |
| 领取人 / 分支 | `claude/thesis-23-compat-leftovers`（worktree `.claude/worktrees/thesis-23`）                                                                                                                                                                                                                                                         |
| 优先级        | P2                                                                                                                                                                                                                                                                                                                                    |
| 类型          | 兼容收窄                                                                                                                                                                                                                                                                                                                              |
| 依赖          | THESIS-20（`src/middleware/auth.ts` 相邻区域）、THESIS-22（`src/runtime-config.ts`、`src/index.ts`）                                                                                                                                                                                                                                  |
| 阻塞          | 28 至 31                                                                                                                                                                                                                                                                                                                              |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 23 行                                                                                                                                                                                                                                                                                       |
| 预计改动路径  | `src/auth.ts`、`src/config.ts`、`src/middleware/auth.ts`、`src/web.ts`、`src/index.ts`（:634 一带）、`src/schemas.ts`、`src/routes/{config,groups,memory,monitor}.ts`、`src/runtime-config.ts`（pre-V5 段）、`web/src/App.tsx`、`web/src/pages/SettingsPage.tsx`、`tests/**`、`web/tests/**`、`CLAUDE.md`、`docs/API.md`、`README.md` |
| 需用户决策    | **是**：D-K1（D-K2 已定 ①）                                                                                                                                                                                                                                                                                                           |
| 来源          | 方案 P3、§5                                                                                                                                                                                                                                                                                                                           |

## 目标

删掉为"旧客户端、旧部署、旧配置格式"保留的兼容代码。数据库迁移链不动（方案 §3 第 1 条）。

## 现状（`248c7cb`）

| 项                                                      | 位置                                                                                                                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 未签名旧 cookie 自动升级 `ALLOW_LEGACY_UNSIGNED_COOKIE` | `src/auth.ts:49` 起，`src/middleware/auth.ts` 的升级分支                                                                                                                           |
| 旧 cookie 名与现名相同，每个请求读两遍                  | `src/config.ts:69-70` `LEGACY_SESSION_COOKIE_NAME_*` 及其读取点                                                                                                                    |
| 环境变量别名链                                          | `src/config.ts:13-15`（`CKQCLAW_ASSISTANT_NAME`/`ASSISTANT_NAME`）、:47-49（`CONTAINER_IMAGE` 链）、`src/index.ts:634-635`（`CKQCLAW_WEB_URL`/`PUBLIC_BASE_URL`/`WEB_BASE_URL`）   |
| 已退役设置键：接收后丢弃                                | `src/schemas.ts:638` 起、`src/routes/config.ts:1330` 起（含 `maxConcurrentHostProcesses`、`maxTasksPerUser` 等 6 个）                                                              |
| 返回 410/409 的占位路由                                 | `src/routes/groups.ts:2565`、`src/routes/memory.ts:213`、`src/routes/monitor.ts:362`                                                                                               |
| 前端旧地址重定向                                        | `web/src/pages/SettingsPage.tsx:52` `LEGACY_TAB_ROUTES` 与 `automation` 特判；`web/src/App.tsx` 的 `/groups`、`/skills`、`/mcp-servers` 三个重定向                                 |
| pre-V5 供应商配置迁移                                   | `src/runtime-config.ts`：类型约 :304–357、`readLegacyConfig`（:732）、`readStoredState`（:947）、`migrateV3toV4`（:1093）、`readStoredStateV4`（:1209）里的 V3/V4 分支；测试无引用 |

`CLAUDE.md` §3.2 记录了两层重定向，§4 记录了 `maxConcurrentHostProcesses` 的兼容忽略，§9 记录了别名与 `ALLOW_LEGACY_UNSIGNED_COOKIE`；须同包改写。

## 非目标

- 不动数据库迁移链与 `CURRENT_SCHEMA_VERSION`。
- 不动 `channel_mounts` 双写、`/api/groups/:jid/agents` 命名（不是别名，返回内容更多）。
- 不改供应商 V5 存储格式与 OAuth 闲置字段（第二轮 D-4 ①）。

## 需用户决策（领取前拍板）

| #    | 问题              | 选项                                                                                                                             | 建议                                  |
| ---- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| D-K1 | 环境变量别名      | ① 每组只留一个正式名：`CKQCLAW_ASSISTANT_NAME`、`CONTAINER_IMAGE`、`CKQCLAW_WEB_URL`，旧名删除；② 只删 cookie 与设置键，别名保留 | ①（前提：用户确认自己的部署没用旧名） |
| D-K2 | pre-V5 供应商配置 | **已定 ①**（v1.1，2026-11-25）：删迁移代码，读到旧版本配置时记错误日志并按"未配置"处理。本机供应商配置已核实为 V5                | —                                     |

## 执行前核实

- 用户确认部署环境（`.env`、启动脚本、Docker 参数）里没有用到将删除的环境变量旧名。代理不读 `data/` 与用户的环境文件。
- 每个退役设置键：确认前端已不提交（`git grep -n <键名> -- web/src`）。旧客户端提交时后端行为改为 Zod 报错还是静默忽略，执行时选与现有 schema 风格一致的一种并写进交付记录。

## 实现步骤（TDD）

1. **Red**：未签名 cookie 被拒；旧环境变量名不再生效；退役设置键不再被接受；占位路由 404；三个前端重定向与 `LEGACY_TAB_ROUTES` 不存在；旧版本供应商配置按未配置处理并记日志。
2. **Green**：逐项删除。
3. 同步 `CLAUDE.md`、`docs/API.md`、`README.md`。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：登录、刷新后保持登录；设置页各标签可切换；供应商列表正常、对话正常；飞书卡片里的 trace 链接（若配置了 `CKQCLAW_WEB_URL`）正常。

## 风险与回滚

- 用了旧环境变量名的部署在升级后会退回默认值。README 第四节要求合入前确认。
- 回滚：`git revert <提交号>`。

## 交付记录

- 状态：已完成（2026-11-27）。
- 分支 / 提交：`claude/thesis-23-compat-leftovers`；立项 `91dd95b`、实现 `0b24c03`、规格审查处置 `b186ddd`、质量审查处置 `880b469`、交付记录（本记录所在提交）。
- 验收 1-8：满足；验收 9：待用户人工冒烟。`npm run verify` 6/6 全绿（375 文件，3082 通过 / 23 跳过；format、docs:check、三份 tsc、vitest、build:all、diff --check）；`node scripts/check-scope.mjs` 35 路径通过。相对基线 372 文件 / 3059 通过，新增 3 个测试文件、净增 23 条用例。
- D-K1 ①：保留 `CKQCLAW_ASSISTANT_NAME`、`CONTAINER_IMAGE`、`CKQCLAW_WEB_URL`；删除 `ASSISTANT_NAME`、`CKQCLAW_CONTAINER_IMAGE`、`PUBLIC_BASE_URL`、`WEB_BASE_URL`。
- D3 口径：6 个退役设置键按 Zod `.strict()` 未知字段返回 400（与同文件 billing 字段一致），不静默忽略。
- 占位路由实为 7 条（groups MCP 2 + memory 4 + monitor 1）；实现提交信息误写"8 条"，以本记录与 plan v1.1 §9 为准。
- 偏差：实现期全量回归补改 `tests/routes-workspace-memory.test.ts`、`tests/thesis-18-dead-code-sweep.test.ts` 并扩 `.gatescope.json`；两者属 issue 的 `tests/**` 范围，plan 已升 v1.1 登记，**待用户交付验收时追认**。前端同时收窄 `SettingsTab`/`VALID_TABS`（避免 legacy tab 空白页），并同步 `docs/ACL-MATRIX.md`、`docs/workspace-memory-v2.md`（issue 未逐条列出）。
- 审查：规格有条件通过（2 Major 已处置/待追认）；质量通过（Critical 0 / Major 0 / Minor 9，全部处置或登记），详见 `docs/审查记录.md`。
- 剩余风险：旧环境变量名部署会静默退回默认值（用户已确认未使用）；非 V5 供应商配置按未配置处理，首次保存会用 V5 覆盖旧文件且无备份，升级前建议备份 `data/config/`；非 V5 日志每版本首次 error、后续 debug；404 为路由级用例，整链已人工核对；`buildWebTraceUrl` 旧别名与 cookie HTTP 中间件无整链用例。
- 人工冒烟（用户）：登录、刷新后保持登录；设置页各标签可切换；供应商列表正常、对话正常；飞书卡片 trace 链接（若配置 `CKQCLAW_WEB_URL`）正常。
- 并行 / 合入：THESIS-34 同时进行中，本包先合入、34 rebase，合入后重跑本包 404 与 6 键 400 用例；未推送、未合入 main，由用户发起。
