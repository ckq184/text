# 清理 B：删除裁减期契约测试 实施计划

> 来源：`docs/cleanup-a-web-share-and-icons-plan.md` 头部"清理 B（BUG-05 诊断与 13 个裁减期契约测试）在本任务验收后另行立项"；
> 清理 A 已合入 main。2026-12-03 会话由用户要求起草本计划。
> 基线：`4fb8a18`（main 开工前 HEAD，回滚点）。
> 版本：v0.1（2026-12-03，草案）。v0.2（2026-12-03）：用户拍板 D1 取 ③，BUG-05 诊断移出本任务；§2.2 待核实项全部核实完毕，
> 迁移目标落定。v1.0（2026-12-03）：用户批准 D2 不拆、§2.2 两处接受丢失；分支 `claude/cleanup-b-contract-tests` / 工作树 `.claude/worktrees/cleanup-b`。
> v1.1（2026-12-03，独立审查后，用户批准）：§2.2 补漏——thesis-03 的 ProviderEditor 提交路径断言改为迁移；新增接受丢失 thesis-09 气泡 Tooltip token 明细、thesis-16 SetupPage"创建账号"措辞；更正 thesis-09 覆盖来源；补全 thesis-13 描述与零散存在性守卫说明。
> 档位：完整档（删除测试）。不分配 THESIS 编号；需要入任务池由用户登记。

## 1. 目标与完成条件

目标：删掉裁减期（THESIS-03～38）留下的、以"断言某功能已不存在"为主的契约测试。
这类测试的使命是防止被删功能回流；裁减已全部收口，它们现在主要的作用是在每次重构时制造需要重接的源码切片
（THESIS-31 一次改了 13 个此类测试）。

完成条件：

1. §4 列出的 13 个 `tests/thesis-*.test.ts` 删除。
2. §2.2 中处置为"迁移"的 5 组正向断言迁入指定的既有测试文件，断言原文不变；处置为"删"的有别处覆盖或仅为本文件对照组。
3. `tests/message-bubble-duration-only.test.tsx` 头注释不再指向已删的 `thesis-09` 文件。
4. BUG-05 诊断代码与 `tests/pi-lifecycle-diagnostics.test.ts` 不变（D1）。
5. `npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。

## 2. 执行前核实（base `4fb8a18`）

### 2.1 选定标准与清单

`tests/` 下共 37 个 `thesis-*.test.ts`。按以下标准筛出 13 个：
文件内的用例**以"已删除 / 不再出现 / 已下线"为主**，且不承担 HTTP 行为回归或模块拆分边界守护。

| 保留类别                         | 文件                                         | 保留理由                                                            |
| -------------------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| 行为回归（真实 HTTP / 函数调用） | 02、04、05、10、11、12、19、20、21、23×3、37 | 断言的是仍然存在的接口行为（400/404/401、凭据注入、reset:admin 等） |
| 模块拆分边界                     | 26×2、29、30、31、32、33                     | 守护 index/db 拆分后的边界，删掉会失去结构约束                      |
| 体量大、正负混合                 | 34、35、36、39                               | 正向断言比例高，逐条拆分的成本接近重写，本任务不碰                  |

**说明**：先前会话口头估算"测试约 2,270 行"，仓库内没有对应清单。按本标准实测：13 个文件合计 **1,709 行**。
D1 取 ③ 后诊断测试（185 行）不在本任务。若用户手上有另一份清单，以用户清单为准并升版本计划。

### 2.2 13 个文件中的正向断言及处置

| 文件           | 正向断言                                                                                                                   | 别处覆盖（已核实）                                                                                                                                                          | 处置                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| thesis-03      | `SetupProvidersPage` 第三方三必填仍在（`third_party`、`ANTHROPIC_BASE_URL`/`AUTH_TOKEN`、"第三方渠道必须填写"、POST 路径） | 无。`issue24-provider-multi-custom-headers` 虽读该页面，只断言请求头编辑器                                                                                                  | **迁移** → `tests/issue24-provider-multi-custom-headers.test.ts`                                        |
| thesis-03      | `ProviderEditor` 创建走 POST、编辑走 PATCH，`clearAnthropicAuthToken`、"自定义请求头"、`contextWindow` 仍在                | 无。后端路由测试（`unified-provider-third-party-baseurl` 等）只覆盖服务端；v1.0 漏列，审查发现                                                                              | **迁移** → `tests/issue24-provider-multi-custom-headers.test.ts` 既有 `ProviderEditor 接线（源码契约）` |
| thesis-06 / 08 | 已知受保护路由仍返回 401                                                                                                   | 不需要：这是本文件 404 断言的正控制，随文件一起失去意义                                                                                                                     | 删                                                                                                      |
| thesis-07      | `src/index.ts` 两条回复路径都用 `replyUsageAccumulator` 累加并写回；累加器模块无副作用                                     | 纯函数行为由 `tests/usage-accumulator.test.ts` 覆盖；**index 接线无覆盖**                                                                                                   | **迁移**（接线 + 无副作用两条）→ `tests/usage-accumulator.test.ts`                                      |
| thesis-09      | 聊天 store 只序列化 `durationMs`/`numTurns`                                                                                | `tests/chat-agent-messages.test.ts`（:290、:353 两条 usage 用例断言 token_usage 只剩 durationMs/numTurns）                                                                  | 删                                                                                                      |
| thesis-09      | 气泡 Tooltip 不再出现 token 明细（`TooltipContent` 等）                                                                    | 无。`tests/message-bubble-duration-only.test.tsx` 在 happy-dom 中不展开 Tooltip                                                                                             | **接受丢失（用户已批准，v1.1）**；该文件头注释写明不覆盖                                                |
| thesis-13      | README/CLAUDE/AGENTS 的"个人 Agent 工作台"定位措辞；README/API 链到访问边界文档；访问边界文档保留的边界 token 清单         | 无。`npm run docs:check` 只校验链接路径，不校验措辞                                                                                                                         | **接受丢失（用户已批准）**：纯文档措辞，无运行时影响                                                    |
| thesis-14      | v78→v79 删五表；`CURRENT_SCHEMA_VERSION = 79`                                                                              | `tests/db-upgrade-safety.test.ts:494` 实测 v79 升级删表并保留备份；head pin 也在该文件                                                                                      | 删（这里的 `= 79` 硬编码下次迁移必然变红，删掉少一处维护点）                                            |
| thesis-16      | IM 侧"成员"措辞保留                                                                                                        | 不需要：仅为本文件正则的对照组                                                                                                                                              | 删                                                                                                      |
| thesis-16      | SetupPage 含"创建账号"；SystemSettingsSection 含"纯宿主机模式"；mcp-servers 路由含 `memberAccess is no longer supported`   | "纯宿主机模式"由 `frontend-settings-information-architecture` 覆盖；`memberAccess` 由 `thesis-37-single-scope-mcp:346` 按行为覆盖（拒绝 400，不断言报错原文）；"创建账号"无 | "创建账号"**接受丢失（用户已批准，v1.1）**：UI 措辞；其余删                                             |
| thesis-18      | 子 Agent 继承扩展无条件挂载                                                                                                | `tests/pi-subagent-custom-provider.test.ts`                                                                                                                                 | 删                                                                                                      |
| thesis-18      | 冒烟脚本 `scripts/test-real-model-smoke.ts` 的 `providerConfigured` 只看 apiKey/authToken                                  | 无，且没有同主题测试文件可迁（D3 不新建文件）                                                                                                                               | **接受丢失（用户已批准）**：脚本只在 `npm run test:real-model` 手动运行，不在 verify 路径               |
| thesis-22      | `setupStatus` 由渠道账号推导飞书已配置；`/allow` 回填与未知成员入群判定从渠道账号 secret 读 `ownerOpenId`                  | `feishu-channel-account-owner` 只覆盖配对路径的 `ownerOpenId`，`feishu-allowlist-backfill` 只覆盖回填函数本身；三处接线均无覆盖                                             | **迁移**（三条）→ `tests/feishu-channel-account-owner.test.ts`                                          |
| thesis-24      | 无正向断言                                                                                                                 | —                                                                                                                                                                           | 删                                                                                                      |
| thesis-25      | 手写四段 Prompt、版本历史、Agent Builder 仍在                                                                              | `tests/agent-profiles-page-dom.test.tsx`（`AgentPromptEditor`、`AgentPromptVersionHistory`）、`tests/agent-builder.test.ts`                                                 | 删                                                                                                      |
| thesis-38      | `resolveEffectiveAgentProfile` 按唯一账号是否 active 放行 Host 资源                                                        | `tests/agent-profile-runtime.test.ts`                                                                                                                                       | 删                                                                                                      |
| thesis-38      | prompt schema 使用共享长度常量                                                                                             | `tests/agent-profile-prompts.test.ts:46` 用 `AGENT_PROMPT_SECTION_MAX_LENGTH + 1` 做超长校验                                                                                | 删                                                                                                      |

合计：迁移 5 组（03 两组、07 两条、22 三条），接受丢失 4 处（13 文档措辞、18 冒烟脚本、09 Tooltip、16"创建账号"），其余删除。

零散存在性守卫（不单列）：thesis-14 的 `updateLatestMessageTokenUsage` 导出、thesis-18 的 `deleteMessage`/`closeDatabase` 导出由 typecheck 与迁入断言间接覆盖；thesis-25 的"一键填入推荐模板"由 `tests/frontend-agent-capability-experience.test.ts:87` 覆盖。

### 2.3 引用核查

- 13 个文件均**未被任何代码、脚本或其他测试按文件名引用**（`docs/` 历史记录除外）；
  唯一例外是 `tests/message-bubble-duration-only.test.tsx:12` 的注释提到 `thesis-09`。
- `verify` 步骤清单与 `tests/load-sensitive-budget-contract.test.ts` 不按名单列测试文件，删文件不影响门禁契约。

## 3. 设计决定

**D1 BUG-05 诊断日志（已拍板：③ 本任务不动）**：`describePiLifecycleEvent` 一族（`pi-session.ts`）、`pi-runner.ts` 三条日志与
`tests/pi-lifecycle-diagnostics.test.ts` 保留。理由：NEW-05 的 10:57 时间线就是靠这组日志还原的，BUG-05 根因 3 与
"首次运行未定稿即被重放"仍未关闭。诊断随这两个问题关闭时一并删除，届时另行立项。

**D2 是否拆成两个任务（已拍板：不拆）**：AGENTS.md §3 规定预计 diff 超过约 1000 行要拆。本任务约 1,709 行删除，
几乎全是整文件删除，审查只需对照 §4 文件清单与 §2.2 迁移表，建议**不拆**，在审查记录里注明理由。若用户坚持按行数拆：
B1 = thesis-03/06/07/08/09/13/14（约 930 行），B2 = 其余 6 个（约 780 行）。

**D3 正向断言迁移原则**：只迁 §2.2 判定"迁移"的断言；迁入既有的同主题测试文件，不新建测试文件；
断言写法与原文一致（读取路径与切片锚点照搬），不顺手加强或改写。

## 4. 改动范围

- 删除：
  `tests/thesis-03-provider-ui.test.ts`、`tests/thesis-06-usage-page-removal.test.ts`、`tests/thesis-07-usage-ledger-stop.test.ts`、
  `tests/thesis-08-model-pricing-removal.test.ts`、`tests/thesis-09-bubble-duration-only.test.ts`、`tests/thesis-13-personal-docs.test.ts`、
  `tests/thesis-14-drop-dead-tables.test.ts`、`tests/thesis-16-personal-ui-wording.test.ts`、`tests/thesis-18-dead-code-sweep.test.ts`、
  `tests/thesis-22-im-config-single-source.test.ts`、`tests/thesis-24-drop-bug-report.test.ts`、
  `tests/thesis-25-drop-profile-generator.test.ts`、`tests/thesis-38-personal-slim-closeout.test.ts`
- 编辑（迁入断言 / 改注释）：
  `tests/issue24-provider-multi-custom-headers.test.ts`、`tests/usage-accumulator.test.ts`、
  `tests/feishu-channel-account-owner.test.ts`、`tests/message-bubble-duration-only.test.tsx`
- 计划与记录：`.gatescope.json`、本文件、`docs/审查记录.md`

## 5. 非目标

- 不动 BUG-05 诊断（`pi-session.ts`、`pi-runner.ts`、`tests/pi-lifecycle-diagnostics.test.ts`）。
- 不碰 §2.1 表中保留的 24 个 THESIS 测试，不改其他测试的既有断言。
- 不改任何业务代码。
- 不修 BUG-05 根因 3、首次运行未定稿、NEW-04。
- 不改历史文档（`docs/thesis-*-plan.md`、`docs/审查记录.md` 既有段落、`smoke-test-bugs.md`）。
- 不改 CI、hooks、Makefile、`verify` 步骤。

## 6. 测试计划

- 基线：立项后在未改代码的分支上跑一次 `npm run verify`，记录文件数 / 通过数 / 跳过数。
- 实现后：`npm run verify`、`node scripts/check-scope.mjs`。预期测试文件数减 13；
  用例数变化 = −(13 个文件的用例数) + (迁入的新用例数)，交付时给出算式。
- 对每条迁入的断言做一次反证：临时破坏被测源码确认断言变红，再恢复（记录在交付中，不提交）。

## 7. 风险

- **回流风险**：删掉"不存在"断言后，被删功能（订阅用量条、定价、问题反馈、Profile 生成器、旧 IM 配置文件等）
  若被误加回，不再有测试拦截。裁减已收口、仓库为个人项目，接受该风险。
- **接受丢失的四处**（§2.2）：访问边界文档措辞、冒烟脚本的 provider 判定、气泡 Tooltip 的 token 明细、SetupPage"创建账号"措辞改坏时无测试拦截。
- **漏迁正向断言**：由 §2.2 表 + 规格审查兜底。
