# THESIS-37 MCP 单一作用域 实施计划

> 来源：[THESIS-37](issues4/THESIS-37-single-scope-mcp.md)、[personal-slim 方案 P2、P8、P9、§8.3](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-19、20 已完成并合入 main。
> 基线：`340520b`（main tip，开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（43.5s）。
> 分支 / 工作树：`claude/thesis-37-single-scope-mcp` / `.claude/worktrees/thesis-37`。
> 版本：v1.1（2026-11-27，补 §10 执行偏差与审查处置）。
> 变基：合入前变基到含 THESIS-36 的 `fcc93aa`；对应提交 `23e4292` / `1acdb8d` / `ebe7f92` / `35a7909` / `6e608c1`，合入 `5dbf759`。

## 1. 目标与完成条件

MCP 只有一个列表、一份存储：`data/mcp-servers/servers.json` 与 `data/mcp-servers/secrets.json`。"系统 MCP / 个人 MCP"两个作用域、成员可见性（`memberAccess`）、伪用户 `system` 全部删除；旧的两份存储不再读取，不写搬迁（方案 P8、P9）。

完成条件：

1. `src/` 不再构造 `data/mcp-servers/{userId}/` 或 `data/mcp-servers/system/`；固定路径成为唯一读写位置。旧目录不读取、不删除、不搬迁。
2. 路由 `GET /api/mcp-servers` 只返回一个列表，元素不含 `source`、`sourceKey`、`readonly`、`memberAccess`、`runtimeAvailable`、`unavailableReason`；详情/更新/删除不再接受 `source` 作用域；POST 的 `scope`、`memberAccess` 以 400 明确拒绝，不做静默改写。
3. 运行时与 Agent 档案校验只读单一存储：`agent_profiles.runtime_policy.mcp.ids` 只认不带前缀的 id；`system:` / `user:` 旧前缀按"缺失能力"失败并进入 `invalid_runtime_policy.mcp`，不做前缀剥离或静默替换（CLAUDE.md §5）。
4. 能力预览把托管 MCP 收敛为一个 `managed` 层（宿主机、工作区两层保留），不再出现 `system` / `user` MCP 层与"仅管理员可用"提示。
5. `src/capability-lock.ts` 删除 `SYSTEM_CAPABILITY_LOCK_KEY`；能力变更与 Agent 档案写入统一使用 `ACCOUNT_CAPABILITY_LOCK_KEY`。
6. 前端 MCP 页只有一个列表，按 id 选择/更新/删除；添加对话框删除归属范围选择；宿主机导入按钮与后端管理员校验保留（非目标）。
7. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`docs/API.md`、`docs/ACL-MATRIX.md`、`CLAUDE.md` §7 同步。
8. 人工冒烟（用户）：添加一个 MCP，给某个 Agent 选上并对话调用；从宿主机 `~/.claude` 导入一次；编辑与删除。

## 2. 执行前核实（base `340520b`）

### 2.1 本机数据（只读）

| 项                  | 核实结果                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `data/mcp-servers/` | **不存在**。没有旧的按用户或 `system` 存储，本机没有"旧数据不再读取"的实际影响                                      |
| `agent_profiles`    | 1 行（内置 `CKQClaw`）；`runtime_policy.mcp` 为 `{"mode":"inherit","ids":[]}`，带 `system:` / `user:` 前缀引用 0 条 |
| 查询方式            | `sqlite3 "file:data/db/messages.db?immutable=1"`，服务未运行，只读；未读取消息内容、密钥或环境变量                  |

结论：issue 的两项执行前核实均满足；本机无需重新添加/重新选择，冒烟仍按验收条件执行。

### 2.2 唯一性

单一存储是 `servers` JSON 对象，键天然唯一；新建重名沿用现有 `Server "<id>" already exists` 409。旧的两份存储不读取，因此不存在"同 id 跨作用域"的合并问题。

### 2.3 代码现状（按符号重定位，issue 行号基于 `607d1b6` 已漂移）

| 文件                                 | 现状                                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/mcp-utils.ts`                   | 474 行；`getUserMcpServersDir/FilePath/SecretsFilePath`、`ManagedMcpScope`、`ManagedMcpLayers`、`loadManagedMcpLayers`、`parseManagedMcpReference`、`resolveManagedMcpPolicy`；`system` 的 `memberAccess` fail-closed 迁移在 :330–340 |
| `src/routes/mcp-servers.ts`          | 903 行；`requestedScope`/`scopeOwnerId`/`canMutateScope`/`memberAccess` 校验、按作用域读两份存储、合并 GET、只读成员视图、`system:` 引用识别                                                                                          |
| `src/capability-runtime-mutation.ts` | MCP impact 带 `scope`，按 `system:` / `user:` 前缀匹配策略 ids                                                                                                                                                                        |
| `src/capability-lock.ts`             | `SYSTEM_CAPABILITY_LOCK_KEY` 与 `ACCOUNT_CAPABILITY_LOCK_KEY` 双键                                                                                                                                                                    |
| `src/agent-capability-preview.ts`    | 托管 MCP 拆 `system` / `user` 两层，`ownerRole` 决定 admin-only 是否可见，`restricted_system_mcp` 提示                                                                                                                                |
| `src/agent-profile-policy.ts`        | `validateRuntimePolicyReferences(userId, policy, allowAdminOnlySystemMcp)`，返回 `restricted_system_mcp`                                                                                                                              |
| `src/agent-builder.ts`               | 能力目录返回 `{ reference: 'system:'+id / 'user:'+id, scope }`                                                                                                                                                                        |
| `src/container-runner.ts`            | 按 `group.created_by` 查角色后加载 system+user 两层；缺失报 `agent_profile_unavailable`                                                                                                                                               |
| `web/src/**`                         | 页面分"我的/系统"两组，store 与组件全程 `sourceKey`/`scope`/`readonly`/`memberAccess`；策略引用加载时把裸 id 归一为 `user:<id>`                                                                                                       |

受影响测试：`routes-mcp-server-isolation`、`routes-mcp-server-secrets`、`mcp-runtime-secret-boundary`、`mcp-servers-frontend`、`agent-capability-preview`、`routes-agent-profiles`、`capability-runtime-mutation`、`capability-lock`、`frontend-capability-labels`、`thesis-16-personal-ui-wording`、`thesis-21-drop-role-frontend`（仅注释）。

## 3. 设计决定

**D1 固定路径与工具 API（`src/mcp-utils.ts`）。**

```ts
export function getMcpServersDir(): string {
  return path.join(DATA_DIR, 'mcp-servers');
}
// servers.json / secrets.json 由 getMcpServersFilePath / getMcpSecretsFilePath 派生
export function readStoredMcpServers(): { definitions; secrets };
export function loadMcpServers(): Record<string, Record<string, unknown>>; // 只含 enabled
export function resolveMcpPolicy(
  servers: Record<string, Record<string, unknown>>,
  policy: { mode: 'inherit' | 'custom' | 'disabled'; ids: string[] },
): { servers; missing: string[] };
```

删除 `McpMemberAccess`、`memberAccess` 字段、`ManagedMcpScope`、`ManagedMcpLayers`、`loadManagedMcpLayers`、`parseManagedMcpReference`。`resolveMcpPolicy`：`inherit` = 全部托管 MCP；`custom` = `ids` 中能命中的 id，其余进 `missing`；不做任何前缀解析。保留密钥迁移锁、临时文件 + rename、0600 权限与旧 `env`/`headers` 内嵌迁移（存储加固，非多用户）。

**D2 路由单一存储（`src/routes/mcp-servers.ts`）。**

- `readMcpServersFile()` / `writeMcpServersFile(definitions, secrets)` 无 owner 参数。
- 响应 summary 只含 `id` + 定义字段（`enabled`、`command`、`args`、`type`、`url`、`description`、`importedFromHost`、`syncedFromHost`、`addedAt`）+ `envKeys`、`headerKeys`、`hasEnvSecrets`、`hasHeaderSecrets`。
- POST/PATCH 收到 `scope` 或 `memberAccess` 返回 400（明确废弃），不静默写入；GET 的 `?source=` 不再参与存储选择（未知查询参数忽略）。
- 禁用/删除前仍检查 `runtime_policy.mcp.mode === 'custom' && ids.includes(id)` 的档案并返回 `referencedByProfiles`；旧前缀引用不再算作命中（它已不识别该 MCP）。
- `sync-host` 导入写入单一存储；管理导出的 `{ getUserMcpServersDir, readMcpServersFile }` 无调用方，删除。

**D3 锁与运行时失效（`capability-lock.ts`、`capability-runtime-mutation.ts`）。**

- 删除 `SYSTEM_CAPABILITY_LOCK_KEY`；MCP、Skills、Agent 档案、系统设置/工作区发布统一用 `ACCOUNT_CAPABILITY_LOCK_KEY`。`withCapabilityScopeLocks` 保留（仍要按字典序取键，防止未来多键死锁）。
- MCP impact 变为 `{ kind: 'mcp'; ids?: string[] }`；策略命中改为 `ids.includes(id)` 的普通集合匹配。

**D4 校验、预览与运行时。**

- `validateRuntimePolicyReferences(userId, policy)` 去掉第三参；MCP 部分 `resolveMcpPolicy(loadMcpServers(), policy.mcp).missing`；删除 `restricted_system_mcp`。`userId` 继续只服务 Skills 校验（THESIS-36 范围）。
- `buildAgentCapabilityPreview({ profile, workspace })` 删除 `ownerRole`；托管 MCP 为单一 `managed` 层；`CapabilityLayerSource` 删除 `'system' | 'user'`，保留 `'managed'`；删除 `EffectiveCapabilityEntry.unavailableReason`。
- `container-runner` 直接 `resolveMcpPolicy(loadMcpServers(), policy)`；删除 `ownerCanUseAdminOnlySystemMcp` 与 `getUserById` 导入。缺失仍抛 `agent_profile_unavailable: ... requires unavailable MCP server(s): ...`。
- `agent-builder` 能力目录改为 `mcp: Array<{ reference: string }>`，`reference` 即裸 id。

**D5 前端单列表。**

- store/组件 API 从 `sourceKey` 改为 `id`；`McpServer` 删除 `source`、`sourceKey`、`readonly`、`conflictSources`、`effective`、`memberAccess`、`runtimeAvailable`、`unavailableReason`；`McpServerCreate` 删除 `scope`、`memberAccess`。
- `web/src/utils/mcp-servers.ts` 删除 `parseMcpSourceKey`、`normalizeMcpServers`、`normalizeMcpPolicyReferences`、`McpServerSource`；保留 `mcpServerEndpoint(id)` 与 `buildMcpPolicyOptions(servers)`（`id` = 裸 id，名称 = id）。
- Agent 策略表单直接使用 `runtime_policy.mcp.ids`，不再把裸 id 归一成 `user:<id>`；这样旧前缀引用会以 unavailable 选项显示，用户必须重新选择。
- MCP 页只保留一个列表与一个详情；宿主机导入按钮仍按 `isAdmin` 显隐（路由仍校验管理员），添加对话框不再收 `isAdmin`。

**D6 兼容范围（须写进交付记录）。**

- 旧 `data/mcp-servers/{userId}/` 与 `data/mcp-servers/system/` 合入后不再显示；需要重新添加（方案 P8 已接受；本机无此目录）。
- `agent_profiles.runtime_policy.mcp.ids` 中的 `system:` / `user:` 前缀不再识别；档案校验失败并列出缺失 id，需要在档案里重新选择。本机档案为 `inherit`，无实际影响。
- Agent 档案存储格式、工作区 `.mcp.json`、宿主机 `~/.claude` 导入、密钥文件格式与迁移锁均不变。

## 4. 改动范围

| 区域 | 文件                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后端 | `src/mcp-utils.ts`、`src/routes/mcp-servers.ts`、`src/capability-runtime-mutation.ts`、`src/capability-lock.ts`、`src/agent-capability-preview.ts`、`src/agent-profile-policy.ts`、`src/agent-builder.ts`、`src/container-runner.ts`、`src/routes/agent-profiles.ts`、`src/routes/config.ts`、`src/routes/groups.ts`                                                                                                                                 |
| 前端 | `web/src/pages/McpServersPage.tsx`、`web/src/components/mcp-servers/{AddMcpServerDialog,McpServerCard,McpServerDetail}.tsx`、`web/src/utils/mcp-servers.ts`、`web/src/stores/mcp-servers.ts`、`web/src/hooks/useAgentRuntimePolicy.ts`、`web/src/components/settings/MainAgentCapabilitiesSection.tsx`、`web/src/types.ts`、`web/src/utils/capability-sources.ts`                                                                                    |
| 测试 | 新增 `tests/thesis-37-single-scope-mcp.test.ts`；改写/重命名 `tests/routes-mcp-server-isolation.test.ts` → `routes-mcp-servers.test.ts`；改写 `routes-mcp-server-secrets`、`mcp-runtime-secret-boundary`、`mcp-servers-frontend`、`agent-capability-preview`、`routes-agent-profiles`、`capability-runtime-mutation`、`capability-lock`、`frontend-capability-labels`、`thesis-16-personal-ui-wording`、`thesis-21-drop-role-frontend`（仅豁免注释） |
| 文档 | 本 plan、issue 状态与交付记录、`docs/issues4/README.md`、`docs/issues4/task-personal-slim-plan.md`（P9 执行包）、`docs/审查记录.md`、`docs/API.md`、`docs/ACL-MATRIX.md`、`CLAUDE.md` §7                                                                                                                                                                                                                                                             |

预计生产净减约 450–550 行、测试净减约 600–750 行。

## 5. 非目标

- 保留宿主机 `~/.claude` MCP 导入（含 `sync-host` 路由与管理员校验）与工作区 `.mcp.json` 层。
- 保留密钥迁移锁、`secrets.json` 格式、0600 权限与旧内嵌密钥的迁移逻辑。
- 不改 Agent 档案存储格式（`runtime_policy.mcp.ids` 仍为字符串数组）。
- 不改 Skills 的按用户路径与锁语义（THESIS-36）；不改 IM 侧访问控制；不改数据库 schema；不写数据搬迁；不删磁盘旧目录。
- 不改 `src/index.ts`、`src/db.ts`（THESIS-28 至 33 范围）；不新增依赖。

## 6. TDD 用例

先写新契约测试并确认失败（Red），再改实现（Green）。

`tests/thesis-37-single-scope-mcp.test.ts`：

1. **存储路径**：`loadMcpServers()` 读取 `data/mcp-servers/servers.json` + `secrets.json`；预置 `data/mcp-servers/legacy-user/servers.json` 与 `data/mcp-servers/system/servers.json` 时结果只含固定路径内容。
2. **路由单一作用域**：POST 一个不带 scope 的 MCP → 200，响应不含 `source`/`sourceKey`/`readonly`/`memberAccess`；列表只有一个数组；同名再 POST → 409；PATCH/DELETE 按 id 生效；POST/PATCH 带 `scope` 或 `memberAccess` → 400；`secrets.json` 与 `servers.json` 分离且响应不含密钥。
3. **档案校验**：`validateRuntimePolicyReferences` 对 `['github']` 通过；对 `['system:github']`、`['user:github']` 返回 `mcp` 缺失且无 `restricted_system_mcp` 字段；`buildAgentCapabilityPreview` 的 MCP 条目只有 `managed`/`host`/`workspace` 来源。
4. **运行时**：`resolveMcpPolicy` 的 `inherit` 返回全部 enabled、`custom` 只返回命中的裸 id、缺失 id 进 `missing`；`buildVolumeMounts` 在单一存储下把 enabled MCP 写入会话 `settings.json`，不再按 `created_by` 过滤；带前缀的 custom 策略抛 `agent_profile_unavailable`。
5. **宿主导入**：`POST /api/mcp-servers/sync-host` 写入 `data/mcp-servers/servers.json`，重复导入跳过，不覆盖已有定义。

既有测试同步改写，断言强度不降：多用户隔离、成员只读视图、admin-only 用例删除；密钥边界、宿主机导入、引用保护、重复名、运行时失效、Agent 档案重选提示保留或改写为单作用域版本。

## 7. 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. `git grep -n -E "memberAccess|requestedScope|scopeOwnerId|'system'" -- src/mcp-utils.ts src/routes/mcp-servers.ts web/src` 只剩与 MCP 无关或否定断言命中。
3. `git grep -n "mcp-servers', 'system\|mcp-servers', userId\|getUserMcpServersDir" -- src` 无命中；旧路径只出现在测试的负向断言。
4. Agent 档案里带前缀引用为 0 条（本机只读核对），新建/编辑重名仍按 409 报错。
5. **人工冒烟（用户）**：添加 MCP → Agent 选上并对话调用；宿主机导入一次；编辑与删除。

## 8. 规模说明（请用户追认）

预计触及约 35–40 个文件、总 diff 约 1,100–1,300 行（生产约 −500、测试约 −700），超过 AGENTS.md §3 "约 30 个文件或 1,000 行"的拆分阈值。建议仍按单个任务交付：后端响应契约与前端调用契约同一次改动，若拆成两包，中间态要么保留临时 scope 兼容代码，要么让 `verify` 在前端类型检查/测试处长期翻红，违背最小范围与"每个提交前后全绿"。如用户要求拆分，则拆为"后端单一存储 + 临时兼容层"与"前端切换 + 删兼容层"两包，需另行立项。

## 9. 风险与回滚

- 合入后本机原有系统/个人 MCP 都不再显示，需要重新添加（方案 P8 已接受；本机当前无该目录）。
- 带前缀的旧档案引用会让 Agent 配置校验失败，用户需在档案里重新选择；本机档案无此情况。
- 回滚：`git revert <提交号>`。
- 并行：THESIS-36 与本包共享 `agent-profile-policy`、`agent-builder`、`agent-capability-preview`、`container-runner` 四个文件的不同区域（Skills vs MCP），后合入方按本 plan 的单一作用域语义合并；`capability-lock.ts` 两者都改锁键，THESIS-36 若先合入，本包保留单一 `ACCOUNT_CAPABILITY_LOCK_KEY`。
- 前向风险：MCP 写操作现在只要求登录，不区分角色（单账号恒为管理员）。若将来恢复多账号，需要重新加管理员门禁；已登记到 `docs/ACL-MATRIX.md` §1.4。

## 10. 执行偏差与审查处置

- Red：新增契约测试首次运行 6/6 失败（`loadMcpServers`/`resolveMcpPolicy` 未实现，路由仍双作用域）；实现后通过。
- 测试文件：未采用 plan §4 的 `routes-mcp-server-isolation.test.ts → routes-mcp-servers.test.ts` 重命名，而是删除 389 行多用户文件，把宿主导入、引用保护等保留用例并入 `tests/thesis-37-single-scope-mcp.test.ts`；新增契约与回归用例 10 条。
- 行数：生产 +630/−1265（净 −635）、测试 +775/−840（净 −65）；测试净减低于 plan 预计 −700，因新增单作用域、运行时、Builder、白名单投影与锁并发用例。
- 额外加固：读取时剥离并回写存量 `memberAccess`（同旧 env/headers 迁移路径）；summary 改为按定义字段白名单投影、`id` 恒为存储键，防止手工拷贝旧文件回显 `source`/`memberAccess` 等；补 GET 列表被删字段断言、未知 id 404、DELETE 只清目标 secrets、定义注入 shadow id、preview 来源集合、无 `created_by` 工作区加载、多键并发防死锁用例。
- 已知低概率边界：`memberAccess` 剥离沿用的同步回写不持能力锁，与基线 env/headers 迁移同类；仅当手工拷贝旧文件且与写路由并发时可能最后写入者获胜。
- 规模：实现触及 36 个文件、总 42 个路径（含立项与交付文档），超过 AGENTS.md §3 约 30 文件阈值；按 plan §8 单包交付，待用户追认。
- 审查（2026-11-27，两个独立代理 + 一次修复复核）：
  - 规格：有条件通过（Critical 0 / Major 1 / Minor 6）。Major 为 `docs/ACL-MATRIX.md` 残留按用户 MCP、`system` 作用域与 `memberAccess` 表述，已修；Minor 的 GET 列表字段断言、preview 来源集合、无 `created_by` 用例、CLAUDE §8 文案与测试重命名偏差已处置；规模追认待用户。
  - 质量：有条件通过（Critical 0 / Major 2 / Minor 6）。Major M1 存量 `memberAccess` 回显、M2 审查期间工作树未提交导致门禁证据失配，分别由本处置提交的剥离/白名单投影与重跑门禁处置；Minor 的 `id` 覆盖、死类型字段、未用变量、陈旧注释、ACL/CLAUDE 文案、测试收窄已修；前向角色门禁风险登记于 ACL §1.4 与 §9。
  - 复核：有条件通过（Critical 0 / Major 1 / Minor 5）。Major 为交付文档未提交与审查记录未追加（交付提交一并处理）；Minor 的多键锁用例无鉴别力、`id` 覆盖无测试、DELETE secrets 只测单条目、读取回写竞争、summary 黑名单投影，除回写竞争登记为低概率边界外均已修。

## 11. 审查

两轮独立会话审查（规格符合性 / 代码质量），输入限本 plan、`git diff 340520b..HEAD` 与门禁输出；结论追加到 `docs/审查记录.md`。
