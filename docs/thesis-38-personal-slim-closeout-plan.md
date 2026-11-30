# THESIS-38 personal-slim 收尾 实施计划

> 来源：[THESIS-38](issues4/THESIS-38-personal-slim-closeout.md)、[personal-slim 方案 P1、P2](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-19 至 37 已全部合入 main。
> 基线：`df2c8a1`（main tip，开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（385 文件，3,215 通过 / 23 跳过，40.2s）。
> 分支 / 工作树：`claude/thesis-38-personal-slim-closeout` / `.claude/worktrees/thesis-38`。
> 版本：v1.1（2026-11-30，补 §8 审查处置与执行偏差）。
> 合入：main `5b15df5`（`--no-ff`），对应提交 `5cff289` / `09e9ae7` / `26997f9`。
> 用户拍板（2026-11-30）：宿主机开关改看唯一账号；删 `agentProfilePromptsFromLegacy`，常量改由 schema 引用；THESIS-34、35 的可选建议不做；新建 THESIS-38 并写进 issues4 索引。

## 1. 目标与完成条件

THESIS-19 至 37 交付后剩下的多用户残留与文档漂移一次收掉。

完成条件：

1. `resolveEffectiveAgentProfile` 不再按档案的 `owner_user_id` 查账号，改为 `canExecuteOnHost(getActiveAccount())`：唯一账号 active 时宿主机上下文与宿主机 Skills 按档案配置生效；没有 active 账号时回落 `managed`，宿主机 Skills 置 `disabled` 并保留 ids（原有的失败关闭语义）。
2. `resolveFeishuCliRuntimeBinding` 删除 `ownerUserId` 输入与归属比对；`src/container-runner.ts` 不再读 `group.created_by`。其余失败关闭条件不变。
3. `AgentSkillsPolicyEditor` 删除 `hostAvailable` 属性与不可达的"当前无法查看和授权宿主机 Skills"分支，两处调用方同步。
4. `web/src/pages/MonitorPage.tsx` 注释不再提角色守卫。
5. e2e 夹具按 `UserPublic` 当前字段书写，删除 `member` 角色、`role` 查询参数与 `disable_reason`、`notes`、`deleted_at` 及已不存在的 `ai_*` 字段。
6. 删除 `agentProfilePromptsFromLegacy` 及其测试；`src/schemas.ts` 的 `AgentPromptTextSchema` 改用 `AGENT_PROMPT_SECTION_MAX_LENGTH`。
7. `CLAUDE.md` §8、`docs/ACL-MATRIX.md` 开头与代码一致；方案文件头与 §2 台账补齐；THESIS-23 元信息与 README 索引的"需用户决策"改为已决。
8. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。

## 2. 执行前核实（base `df2c8a1`）

| 项                                         | 结果                                                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveEffectiveAgentProfile` 调用方      | `src/index.ts` 4 处、`src/task-scheduler.ts` 2 处、`src/routes/agent-profiles.ts` 2 处、`src/routes/config.ts` 1 处；签名不变，只改函数体                                   |
| `getActiveAccount` / `canExecuteOnHost`    | `src/db/accounts.ts:63`（最早创建的 active 账号，无则 `undefined`）、`src/host-execution-policy.ts:9`；Host 工作区启动前复查已用同一口径                                    |
| `resolveFeishuCliRuntimeBinding` 的 owner  | 只有 `src/container-runner.ts:1141` 传 `ownerUserId: group.created_by`；`ownerId` 在该文件别无他用                                                                          |
| `hostAvailable`                            | `AgentCapabilitiesSection.tsx:114`、`MainAgentCapabilitiesSection.tsx:325` 都写裸 `hostAvailable`（恒真）；测试无引用                                                       |
| `agentProfilePromptsFromLegacy`            | 生产零引用，只有 `tests/agent-profile-prompts.test.ts`；`promptModeFromLegacyPreset` 另有 DB 与路由在用，保留                                                               |
| `AGENT_PROMPT_SECTION_MAX_LENGTH`          | 生产零引用；`src/schemas.ts:324` 写死 `z.string().max(20000)`，两者数值相同，改引用不改行为                                                                                 |
| e2e                                        | `web/tests/e2e/**` 不在 `web/tsconfig.json` 与 verify 覆盖内；`UserPublic`（`web/src/stores/auth.ts`）只剩 `role: 'admin'`，无 `disable_reason`/`notes`/`deleted_at`/`ai_*` |
| `agent-builder-turn-auth.ts` 的 owner 判断 | 区分 IM 群主人与其他成员（IM 侧访问控制），不是 Web 归属，保留                                                                                                              |

## 3. 设计决定

**D1 宿主机开关看唯一账号。** 把 `getUserById(profile.owner_user_id)` 与 `owner?.status === 'active'` 换成 `canExecuteOnHost(getActiveAccount())`，其余计算（身份 hash、`effectiveSkills` 保留 ids）原样。注释由"owner status changes"改为"账号状态变化"。

**D2 飞书 CLI 绑定去归属比对。** `ResolveFeishuCliRuntimeBindingInput` 删 `ownerUserId`；删除对应 `if`。渠道账号存在、渠道为飞书、已启用、凭据完整无非法字符、当轮 App ID 一致这五条失败关闭保留。

**D3 前端删死分支。** `AgentSkillsPolicyEditorProps` 删 `hostAvailable`，组件直接渲染原 `hostAvailable ? (...)` 的真分支；两个调用方删除该属性。

**D4 零引用导出。** 删 `agentProfilePromptsFromLegacy` 与其测试用例；`src/schemas.ts` 从 `./agent-profile-prompts.js` 引入常量。`agent-profile-prompts.ts` 只依赖类型，不引入循环依赖。

**D5 e2e 夹具。** harness 固定唯一账号（`id: 'admin-user'`、`role: 'admin'`），删 `role` 查询参数；spec 删 `role` 选项与可见性用例里的 `role` 字段，用例标题去掉 "admin"。

**D6 文档。** `CLAUDE.md` §8 与 `docs/ACL-MATRIX.md` 改为：按用户存储已全部收口（Skills `data/skills/`、MCP `data/mcp-servers/`、feishu-cli `data/config/user-cli/feishu-cli/`），宿主机能力按唯一账号状态判断。方案文件头写"THESIS-19 至 37 已全部完成，THESIS-38 收尾"；§2 台账按合入提交号补齐；§11 加 v1.2 记录。

## 4. 非目标

见 issue"非目标"一节：可选建议不做；IM 侧访问控制、归属列、schema、对外 API 字段不动；不清理 worktree、分支与 stash。

## 5. 改动范围（`.gatescope.json` allow）

`.gatescope.json`、`CLAUDE.md`、`docs/ACL-MATRIX.md`、`docs/issues4/README.md`、`docs/issues4/THESIS-23-compat-leftovers.md`、`docs/issues4/THESIS-38-personal-slim-closeout.md`、`docs/issues4/task-personal-slim-plan.md`、`docs/thesis-38-personal-slim-closeout-plan.md`、`docs/审查记录.md`、`src/agent-profile-runtime.ts`、`src/feishu-cli-runtime.ts`、`src/container-runner.ts`、`src/agent-profile-prompts.ts`、`src/schemas.ts`、`web/src/components/agents/AgentSkillsPolicyEditor.tsx`、`web/src/components/agents/AgentCapabilitiesSection.tsx`、`web/src/components/settings/MainAgentCapabilitiesSection.tsx`、`web/src/pages/MonitorPage.tsx`、`web/tests/e2e/mobile-chat-harness.tsx`、`web/tests/e2e/mobile-chat.spec.ts`、`tests/**`。

预计约 25 个文件、净减 50 至 100 行，不需要拆包。

## 6. 测试计划

| 用例                                                                                  | 位置                                             |
| ------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 归属账号已停用或不存在、唯一账号 active：宿主机上下文与宿主机 Skills 照常             | `tests/agent-profile-runtime.test.ts`            |
| 没有 active 账号：回落 `managed`，宿主机 Skills `disabled` 且保留 ids，身份 hash 变化 | `tests/agent-profile-runtime.test.ts`            |
| 渠道账号 `owner_user_id` 与工作区不同仍绑定；其余失败关闭用例保留                     | `tests/feishu-cli-runtime.test.ts`               |
| 源码与文档契约（完成条件 2 至 7）                                                     | `tests/thesis-38-personal-slim-closeout.test.ts` |
| 删 `agentProfilePromptsFromLegacy` 用例；超长保留用例继续用常量                       | `tests/agent-profile-prompts.test.ts`            |

## 7. 风险与回滚

- 遗留多账号库里，归属于已停用账号的档案重新获得宿主机能力；飞书 CLI 不再拒绝归属于其他账号 id 的渠道账号。单账号下两者都等价，方案 v1.1 已接受同类变化（THESIS-34、35）。
- e2e 能否在本机跑取决于 Playwright 浏览器是否已安装；跑不了时只做静态核对并在交付记录说明。
- 回滚：`git revert <提交号>`。

## 8. 审查处置与执行偏差（v1.1）

- 规格审查通过（Minor 2）、质量审查通过（Minor 3），见 `docs/审查记录.md`。
- 已修：`src/routes/agent-profiles.ts:84` 注释改为账号状态（范围扩一个路径，待用户追认）；契约改为扫描任意 `group.created_by`、方案文件头位置先断言；方案 §2 台账 P3、P4、P5、P9 追加合入号。
- 登记为后续项：`src/im-commands/change.ts`、`spawn.ts` 与 `src/ipc/{file,image,message}-delivery.ts` 仍以 `created_by` 为前提，超出 §5 范围，不在本包处理。
