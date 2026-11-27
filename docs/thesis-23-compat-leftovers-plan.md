# THESIS-23 兼容残留收口与 pre-V5 供应商配置迁移 实施计划

> 来源：[THESIS-23](issues4/THESIS-23-compat-leftovers.md)、[personal-slim 方案 §5](issues4/task-personal-slim-plan.md) 与台账 P3。方案定范围与裁决，本文件定怎么落地。
> 依赖：THESIS-20、22 已完成并合入 main（`efcf4ba`）。并行：THESIS-34（⚠️，矩阵第 23 行；共享 `CLAUDE.md`、`docs/ACL-MATRIX.md` 的不同小节，后合入方 rebase）。
> 基线：`efcf4ba`（main，开工前 HEAD，回滚点）。基线测试实测：372 文件，3059 通过 / 23 跳过（3082）。
> 版本：v1.1（2026-11-27；v1 立项，规格审查 M2 后升版）。用户决策：D-K1 已拍板 ①；D-K2 已定 ①（v1.1，2026-11-25）。

## 1. 目标与完成条件

删除为"旧客户端、旧部署、旧配置格式"保留的兼容代码；数据库迁移链与 `CURRENT_SCHEMA_VERSION` 不动。完成条件与 issue 验收一一对应：

1. 未签名旧 cookie 不再被接受（即使 `ALLOW_LEGACY_UNSIGNED_COOKIE=true`），签名 cookie 仍正常；不再读取重复的旧 cookie 名。
2. 旧环境变量名不再生效：只认 `CKQCLAW_ASSISTANT_NAME`、`CONTAINER_IMAGE`、`CKQCLAW_WEB_URL`（D-K1 ①）。
3. 6 个退役设置键不再被接受：按现有 `.strict()` 风格返回 400（与 billing 未知字段一致），不再"接收后丢弃"。
4. 3 组占位路由（groups MCP 410 ×2、memory 410 ×4、monitor switch-provider 409 ×1）删除后统一 404。
5. 前端 `LEGACY_TAB_ROUTES`、`automation` 特判、`/groups`、`/skills`、`/mcp-servers` 三个路由重定向全部不存在；旧地址由 `*` 兜底到 `/chat`，未知 `tab` 回落到 `claude`。
6. 供应商配置只读 V5：读到 V3/V4/无版本配置时记 `logger.error` 并按"未配置"处理，不改写磁盘文件。
7. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
8. 文档同步：`CLAUDE.md` §3.2/§4/§9、`README.md`、`docs/API.md`、`docs/ACL-MATRIX.md`，以及受影响的契约测试。
9. 人工冒烟（用户）：登录、刷新后保持登录；设置页各标签可切换；供应商列表正常、对话正常；飞书卡片 trace 链接（若配置 `CKQCLAW_WEB_URL`）正常。

## 2. 执行前核实（按符号名在 `efcf4ba` 重定位）

issue 的行号是 `248c7cb` 的；19、20、22、24、25、27 合入后已漂移。以下按符号重新定位并核实调用面。

### 2.1 逐项落点

| 项                 | 现状（`efcf4ba`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 交叉核实                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 未签名旧 cookie    | `src/auth.ts:49` `ALLOW_LEGACY_UNSIGNED_COOKIE`；`verifySessionToken` 的 `legacy` 分支 `:57-63`；`src/middleware/auth.ts:110-118` 升级分支                                                                                                                                                                                                                                                                                                                                         | `VerifiedToken.legacy` 只被 `middleware/auth.ts` 消费；无测试引用                                                      |
| 旧 cookie 名重复读 | `src/config.ts:69-70` `LEGACY_SESSION_COOKIE_NAME_*`（与 `SESSION_*` 同值）；读取点 `src/middleware/auth.ts:67-68`、`src/web.ts:1058-1059`                                                                                                                                                                                                                                                                                                                                         | `getAllCookieValues`/`tryVerifyAny` 由 middleware 与 web.ts 共用                                                       |
| 环境变量别名       | `src/config.ts:8-17`（`ASSISTANT_NAME`）、`:47-50`（`CKQCLAW_CONTAINER_IMAGE`）；`src/index.ts:604-611` `buildWebTraceUrl`                                                                                                                                                                                                                                                                                                                                                         | `git grep PUBLIC_BASE_URL\|WEB_BASE_URL` 只命中 `src/index.ts` 与文档；Makefile 导出 `CONTAINER_IMAGE`，与 D-K1 ① 一致 |
| 退役设置键         | `src/schemas.ts:588-600` 6 个可选键；`src/routes/config.ts:1253-1267` 删除循环                                                                                                                                                                                                                                                                                                                                                                                                     | `git grep` 6 个键名：`web/src`、`web/tests` 零命中；仅 schema、route、tests                                            |
| 占位路由           | `src/routes/groups.ts:2407-2425`（`MCP_LEGACY_ROUTE_GONE`，GET/PUT 410）；`src/routes/memory.ts:204-222`（4 条 `all` 410）；`src/routes/monitor.ts:313-328`（switch-provider 409）                                                                                                                                                                                                                                                                                                 | 410/409 之外无业务依赖；`tests/groups-mcp-legacy-route.test.ts` 锁 410                                                 |
| 前端旧地址         | `web/src/pages/SettingsPage.tsx:44-52` `LEGACY_TAB_ROUTES`、`:57-63` automation 特判、`:104-105` 重定向；`web/src/App.tsx:150`、`:198-205`、注释 `:11-12`                                                                                                                                                                                                                                                                                                                          | 内部链接零命中（只有 App.tsx 自身）；`tests/frontend-settings-information-architecture.test.ts:56-68` 锁旧映射         |
| pre-V5 迁移        | `src/runtime-config.ts`：类型 `:271-315`、`:345-351`；`readLegacyConfig:649`、`toStoredProfile:665`、`fromStoredProfile:692`、`makeDefaultThirdPartyProfile:711`、`normalizeOfficialSecrets:727`、`isOfficialClaudeMode:742`、`buildOfficialClaudeProviderConfig:746`（无调用）、`normalizeStoredState:763`、`readStoredState:864`、`migrateV3toV4:1010`、`readStoredStateV4` 的 V4 分支 `:1157-1179` 与 V3 分支 `:1181-1201`；`POOL_CONFIG_FILE:400`、`CLAUDE_CUSTOM_ENV_FILE:69` | 上述符号全部只在 `runtime-config.ts` 内；`readStoredStateV4` 有 17 处调用，改名成本高，保留函数名（见 D6）             |

### 2.2 测试引用核实

| 文件                                                             | 现状                                                    | 处置                        |
| ---------------------------------------------------------------- | ------------------------------------------------------- | --------------------------- |
| `tests/routes-system-settings-security.test.ts:134-153`          | 断言 6 个退役键被静默忽略                               | 改写为逐个键 400            |
| `tests/groups-mcp-legacy-route.test.ts`                          | 断言 GET/PUT 410                                        | 改写为 404                  |
| `tests/runtime-config-default-provider.test.ts:117-139`          | 断言 V4 自动迁到 V5                                     | 删除；pre-V5 行为移入新测试 |
| `tests/frontend-settings-information-architecture.test.ts:56-68` | 断言 `LEGACY_TAB_ROUTES` 全量映射与 automation 特判存在 | 改写为否定断言              |
| `tests/routes-workspace-memory.test.ts:455-466`                  | 断言 path/global/date 端点 410                          | 改写为 404                  |
| `tests/thesis-18-dead-code-sweep.test.ts:64-72`                  | 断言孤儿 `buildOfficialClaudeProviderConfig` 保留       | 改写为已删除                |
| cookie / env 别名 / memory 410 / monitor 409                     | 无测试                                                  | 新增 Red 用例               |

### 2.3 与 issue 的偏差

- issue "预计改动路径"未列 `web/src/components/settings/types.ts`：删除重定向后，若把 legacy-only tab 留在 `SettingsTab`/`VALID_TABS` 里会渲染空白页，因此一并从类型、`VALID_TABS`、`sectionTitle` 裁掉（见 D5）。
- 未列 `docs/ACL-MATRIX.md`：其中两处仍描述 410 例外与 legacy memory 410，须同步（见 D7）。
- 未列 `docs/issues4/task-personal-slim-plan.md`：按 issues4 README 交付规则，P3 的执行包 22、23 全部完成后在台账写提交号，因此交付提交会触碰该行（见 §7）。
- 未列 `tests/routes-workspace-memory.test.ts` 与 `tests/thesis-18-dead-code-sweep.test.ts`：Green 全量回归时发现两处旧行为断言（410、孤儿 helper 保留），随本包改写为 404 与已删除；均已加入 `.gatescope.json`。

## 3. 设计决定

**D1 未签名 cookie：彻底拒绝，`verifySessionToken` 返回 token 字符串。**
删除 `ALLOW_LEGACY_UNSIGNED_COOKIE`、`VerifiedToken` 接口与 `legacy` 标记；`verifySessionToken` 返回 `string | null`，`tryVerifyAny` 同步返回 `string | null`；middleware 删除升级分支与日志；web.ts 删除 "legacy 在下次 HTTP 升级" 注释与旧 cookie 名读取。签名校验、`Set-Cookie` 名称与属性不变。

**D2 环境变量：每组只留 D-K1 ① 的正式名。**
`ASSISTANT_NAME = process.env.CKQCLAW_ASSISTANT_NAME || 'CKQClaw'`；`CONTAINER_IMAGE = process.env.CONTAINER_IMAGE || 'ckq184/ckqclaw-agent:latest'`；`buildWebTraceUrl` 只读 `CKQCLAW_WEB_URL`。删除 `envWithLegacyAlias`、`ASSISTANT_NAME`、`CKQCLAW_CONTAINER_IMAGE`、`PUBLIC_BASE_URL`、`WEB_BASE_URL` 的读取。用户已确认部署环境未使用旧名。

**D3 退役设置键：按未知字段 400。**
从 `SystemSettingsSchema` 删除 6 个键与注释，删除 route 的删除循环。`.strict()` 已把未知键变成 zod 400，与同文件 billing 字段的行为一致；交付记录写明该口径。

**D4 占位路由：删除注册，由 Hono 返回 404。**
groups MCP GET/PUT、memory 的 4 条 `all`、monitor switch-provider 均删除；不保留到其他路径的跳转或 405。测试断言 404 且响应体无旧占位说明。

**D5 前端：旧地址与旧 tab 一起收口。**
删除 `LEGACY_TAB_ROUTES`、`automation` 特判、三处 `<Navigate>` 与文件头兼容注释。`SettingsTab` union、`VALID_TABS`、`sectionTitle` 删除 `groups`、`agent-profiles`、`memory`、`skills`、`mcp-servers`、`bindings` 六个 legacy-only 值；未知 `tab` 与 `automation` 均回落到 `claude`；`/groups`、`/skills`、`/mcp-servers` 由 `*` 兜底到 `/chat`。当前导航与渲染分支不变。

**D6 pre-V5：只读 V5，未知版本按未配置处理。**
`readStoredStateV4` 保留函数名（17 处调用，改名属无关重构），内部以 `parsed.version !== 5` 拒绝其余版本（4、3、2、无版本及其它），统一 `logger.error({ file, version }, 'Unsupported Claude model configuration version; treating as unconfigured')` 并返回 `null`，不迁移、不写盘。删除 V2/V3/V4/legacy 类型、读取器、`migrateV3toV4`、`provider-pool.json` 迁移与 legacy customEnv 懒迁移（均只在被删路径使用）。`getClaudeProviderConfig()` 已有的 `defaultsFromEnv()` 回落即为"未配置"语义。

**D7 文档口径。**
`CLAUDE.md` §3.2 不再声称两层兼容重定向；§4 改为"没有 `maxConcurrentHostProcesses`，提交按未知字段 400"；§9 删除 `ALLOW_LEGACY_UNSIGNED_COOKIE`、`ASSISTANT_NAME` 旧别名、`PUBLIC_BASE_URL`/`WEB_BASE_URL`。`README.md` 容器镜像只写 `CONTAINER_IMAGE`，MCP 入口写 `/capabilities/mcp`。`docs/API.md` 删除 MCP 410 条目与 switch-provider，legacy memory 段改为"已删除（404）"。`docs/ACL-MATRIX.md` 删除 "410 入口除外" 与 legacy memory 410 行。

## 4. TDD 用例清单（Red → Green）

新增：

- `tests/thesis-23-compat-leftovers.test.ts`
  - 签名 cookie 正常；64 位 hex 未签名 cookie 即使 `ALLOW_LEGACY_UNSIGNED_COOKIE=true` 也被拒。
  - `ASSISTANT_NAME` 旧名不再生效、`CKQCLAW_ASSISTANT_NAME` 生效；`CKQCLAW_CONTAINER_IMAGE` 旧名不再生效、`CONTAINER_IMAGE` 生效。
  - 源码契约：`src/auth.ts` 无 `ALLOW_LEGACY_UNSIGNED_COOKIE`；`src/config.ts` 无 `LEGACY_SESSION_COOKIE_NAME`；`src/index.ts` 无 `PUBLIC_BASE_URL`/`WEB_BASE_URL` 且保留 `CKQCLAW_WEB_URL`；`web/src` 无 `LEGACY_TAB_ROUTES`。
- `tests/thesis-23-provider-config-pre-v5.test.ts`
  - version 4 / version 3 / version 2 / 无版本：`getProviders()` 为空、`getDefaultProviderId()` 为 null、`logger.error` 被调用（含 `version`）、文件字节不变。
- `tests/thesis-23-retired-endpoints.test.ts`
  - `/sources`、`/search`、`/file`、`/global` → 404；`POST /api/status/groups/:folder/switch-provider` → 404。groups MCP 的 404 用例保留在 `tests/groups-mcp-legacy-route.test.ts`。

改写：

- `tests/routes-system-settings-security.test.ts`：6 个退役键逐个（或参数化）400。
- `tests/groups-mcp-legacy-route.test.ts`：GET/PUT 404，且不存在路径也不触发数据库（保持"任何 jid 都 404"）。
- `tests/frontend-settings-information-architecture.test.ts`：断言旧映射、automation 特判、三处旧路由均不存在；保留现行路由/导航映射断言。
- `tests/runtime-config-default-provider.test.ts`：删除 V4 迁移用例，其余用例不动。
- `tests/routes-workspace-memory.test.ts`：legacy 端点断言由 410 改为 404。
- `tests/thesis-18-dead-code-sweep.test.ts`：孤儿 helper 由"保留"改为"已删除"。

## 5. 改动清单

| 区域        | 文件                                                                                                                                                                                                | 动作      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 后端 cookie | `src/auth.ts`、`src/config.ts`、`src/middleware/auth.ts`、`src/web.ts`                                                                                                                              | D1        |
| 后端 env    | `src/config.ts`、`src/index.ts`                                                                                                                                                                     | D2        |
| 设置键      | `src/schemas.ts`、`src/routes/config.ts`                                                                                                                                                            | D3        |
| 占位路由    | `src/routes/groups.ts`、`src/routes/memory.ts`、`src/routes/monitor.ts`                                                                                                                             | D4        |
| 前端        | `web/src/App.tsx`、`web/src/pages/SettingsPage.tsx`、`web/src/components/settings/types.ts`                                                                                                         | D5        |
| 供应商配置  | `src/runtime-config.ts`                                                                                                                                                                             | D6        |
| 测试        | 上表 6 个改写 + 3 个新增                                                                                                                                                                            | §4        |
| 文档        | `CLAUDE.md`、`README.md`、`docs/API.md`、`docs/ACL-MATRIX.md`                                                                                                                                       | D7        |
| 簿记        | `docs/issues4/THESIS-23-compat-leftovers.md`、`docs/issues4/README.md`、`docs/issues4/task-personal-slim-plan.md`、`docs/thesis-23-compat-leftovers-plan.md`、`docs/审查记录.md`、`.gatescope.json` | 立项/交付 |

## 6. 非目标

- 不动数据库迁移链与 `CURRENT_SCHEMA_VERSION`。
- 不动 `channel_mounts` 双写、`/api/groups/:jid/agents` 命名。
- 不改供应商 V5 存储格式与 OAuth 闲置字段。
- 不重命名 `readStoredStateV4` 等既有函数；不重构无关代码。
- 不引入新依赖；不扩宽到其它"旧兼容"（如 `/api/messages`、`/api/follow-ups` 等现行入口）。
- 不做 THESIS-34 的归属检查/过滤改动；两者并行，后合入方解决冲突。

## 7. 验证与交付

1. Red：先提交/运行 §4 新增与改写用例，确认因目标能力仍存在而失败（或断言现行行为）。
2. Green：按 §5 删除实现，逐项跑对应测试。
3. `npm run verify` 六步全绿，记录文件/用例数与耗时；`node scripts/check-scope.mjs` 通过。
4. 独立会话两轮审查（规格符合性、代码质量），结论追加 `docs/审查记录.md` 并处置。
5. 三处状态同步：issue 元信息、issues4 README 索引、方案 §2 P3 台账（写 22、23 的交付提交号）。
6. 交付记录写提交号、验证输出、偏差与剩余风险；不推送、不合入 main（由用户执行）。

## 8. 风险与回滚

- 旧环境变量名部署升级后静默退回默认值；用户已确认无此用法。
- 若存在 V4 供应商配置文件，升级后按未配置处理（本机已核实 V5）。
- 旧书签/旧客户端访问占位路由会得到 404 而非 410/409；前端旧地址落到 `/chat`，属本 issue 的预期收口。
- 回滚：`git revert <提交号>`；本 issue 不含数据库与数据文件改动，回滚无数据风险。

## 9. 偏差记录

- **v1.1（2026-11-27，规格审查 M2）**：实现期全量回归发现两处旧行为断言——`tests/routes-workspace-memory.test.ts`（410）与 `tests/thesis-18-dead-code-sweep.test.ts`（保留孤儿 helper）。两者属 issue 预计的 `tests/**` 范围，但立项 allow 未预列；已补入 allow、改写断言，并在 §2.2/§4 登记。按审查意见在此升版，待用户交付验收时追认。
- **设置键口径**：退役设置键选 Zod 400（与同文件 billing 未知字段一致），不静默忽略。
- **计数更正**：实现提交信息写"8 条占位路由"，基线实为 7 条（groups MCP 2 + memory 4 + monitor 1）；交付记录以此为准。
- **规格审查处置**：M1 的 `docs/workspace-memory-v2.md` 410 残留已改 404；m1 孤儿 `normalizeProfileId` 已删；m2 补 404 响应体断言；m4 `rawTab` 别名已收；m5 `StoredProviderV4` 注释改为"V5 文件中的 provider 结构（字段命名沿用自 V4）"；m3 计数在本节更正。
- **测试补充**：pre-V5 增加 version 2；前端 IA 增加 `path="*"` 兜底断言。
- **质量审查处置（Minor）**：补 groups 测试临时目录清理；两个新测试在加载真实 config 前 stub `WEB_SESSION_SECRET`，避免写 `data/config/`；非 V5 配置的 error 日志按 file+version 进程内去重；删除错位注释；pre-V5 断言补 `version` 字段；`tests/runtime-config-env.test.ts` 的"可能懒迁移写盘"注释改为只读。未采纳项：404 仅做路由级断言（审查者已人工核对整链；补 app 级用例会引入较重依赖），`buildWebTraceUrl` 与 HTTP cookie 的整链用例登记为残余测试缺口。
- **文档债**：历史 plan `docs/docs-drift-and-regression-contracts-plan.md` 仍描述旧环境变量别名与未签名 cookie，不属现行契约，不在本包改动（m6）。
