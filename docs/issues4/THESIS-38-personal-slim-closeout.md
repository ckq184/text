# THESIS-38 personal-slim 收尾：残留归属判断与文档漂移

| 字段          | 值                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态          | 已完成                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 领取人 / 分支 | Claude / `claude/thesis-38-personal-slim-closeout`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 优先级        | P3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 类型          | 收尾（THESIS-19 至 37 交付后的残留）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 依赖          | THESIS-19 至 37（全部已合入 main）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 阻塞          | 无                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 38 行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 预计改动路径  | `src/agent-profile-runtime.ts`、`src/feishu-cli-runtime.ts`、`src/container-runner.ts`、`src/agent-profile-prompts.ts`、`src/schemas.ts`、`web/src/components/agents/AgentSkillsPolicyEditor.tsx`、`web/src/components/agents/AgentCapabilitiesSection.tsx`、`web/src/components/settings/MainAgentCapabilitiesSection.tsx`、`web/src/pages/MonitorPage.tsx`、`web/tests/e2e/mobile-chat-harness.tsx`、`web/tests/e2e/mobile-chat.spec.ts`、`tests/**`、`CLAUDE.md`、`docs/ACL-MATRIX.md`、`docs/issues4/README.md`、`docs/issues4/task-personal-slim-plan.md`、`docs/issues4/THESIS-23-compat-leftovers.md` |
| 需用户决策    | 已拍板（2026-11-30）：宿主机开关看唯一账号；删 `agentProfilePromptsFromLegacy`、常量改由 schema 引用；可选建议都不做                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 来源          | THESIS-19 至 37 交付记录里登记的遗留与 2026-11-30 收尾检查                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 目标

把 THESIS-19 至 37 交付后剩下的多用户残留和文档漂移一次收掉：代码里不再按 Agent 档案或工作区的归属账号做判断，前端和 e2e 不再出现角色分支，方案、索引与 `CLAUDE.md`、`docs/ACL-MATRIX.md` 的描述与已交付的代码一致。

## 现状（`df2c8a1`）

代码残留：

- `src/agent-profile-runtime.ts:51`：`resolveEffectiveAgentProfile` 用 `getUserById(profile.owner_user_id)` 查档案归属账号，不是 active 就把上下文改成 `managed`、关掉宿主机 Skills。THESIS-34 交付记录写"归 THESIS-35/36/37"，三个包都没处理。
- `src/feishu-cli-runtime.ts:106`：飞书渠道账号的 `owner_user_id` 与 `ownerUserId` 不一致就报 "does not belong to the workspace owner"；`src/container-runner.ts:999` 用 `group.created_by` 传入。
- `web/src/components/agents/AgentSkillsPolicyEditor.tsx`：`hostAvailable` 两处调用都恒传 `true`，"当前无法查看和授权宿主机 Skills"分支执行不到（THESIS-21 登记）。
- `web/src/pages/MonitorPage.tsx:48`：注释仍写"由 admin 角色守卫"（THESIS-21 登记）。
- `web/tests/e2e/mobile-chat-harness.tsx`、`mobile-chat.spec.ts`：仍有 `member` 角色与 `disable_reason`、`notes`、`deleted_at` 等已删除字段（THESIS-21 登记；e2e 不在 verify 覆盖内）。
- `src/agent-profile-prompts.ts`：`agentProfilePromptsFromLegacy` 只剩测试引用；`AGENT_PROMPT_SECTION_MAX_LENGTH` 无生产引用，`src/schemas.ts:324` 另写死 `20000`（THESIS-25 登记给 28，28 未吸收）。

文档漂移：

- `CLAUDE.md` §8 与 `docs/ACL-MATRIX.md` 开头仍写"按用户存储（Skills、容器上下文目录）……仍按这些列取值，归后续存储包收口"，THESIS-36 已交付。
- `docs/issues4/task-personal-slim-plan.md` 文件头仍是"尚未立项"；§2 台账 P1、P2、P7、P8、P10 的"执行包"一栏缺提交号（README 第一节第 3 条要求）。
- `docs/issues4/THESIS-23-compat-leftovers.md` 元信息表与 README 索引仍写"需用户决策：**是**（D-K1）"，交付记录已按 ① 定。

## 非目标

- 不做 THESIS-34、35 留下的两条可选建议（启动时多账号告警、`active_run_snapshot` 断线重连用例），用户 2026-11-30 决定不做。
- 不改 IM 侧访问控制：`src/agent-builder-turn-auth.ts` 的"Only the actual workspace owner may use Owner Profile"区分的是 IM 群里的主人与其他成员，保留。
- 不删归属列，不改 schema，不改对外 API 字段（`/api/workspaces` 响应里的 `owner_user_id` 投影保留）。
- 不清理 worktree、分支与 stash，不推送。

## 实现步骤（TDD）

1. **Red**：
   - 档案归属账号不存在或已停用、但唯一账号 active 时，宿主机上下文与宿主机 Skills 照常生效；没有 active 账号时回落 `managed` 并关掉宿主机 Skills。
   - 飞书渠道账号 `owner_user_id` 与工作区 `created_by` 不同时照常绑定；其余失败关闭条件（账号不存在、渠道不对、已停用、凭据不全、App ID 不匹配、非法字符）不变。
   - 源码契约：`src/feishu-cli-runtime.ts` 无 `ownerUserId`；`src/container-runner.ts` 不再读 `group.created_by`；`AgentSkillsPolicyEditor` 无 `hostAvailable`；`MonitorPage` 无"角色守卫"；e2e 无 `member`、`disable_reason`、`notes`、`deleted_at`；`agentProfilePromptsFromLegacy` 零出现；`src/schemas.ts` 引用 `AGENT_PROMPT_SECTION_MAX_LENGTH`、不再写死 `20000`；`CLAUDE.md` 与 `docs/ACL-MATRIX.md` 不再出现"后续存储包"类描述。
2. **Green**：按"现状"逐项改。
3. 文档：同步 `CLAUDE.md` §8、`docs/ACL-MATRIX.md`、方案文件头与 §2 台账、THESIS-23 元信息与 README 索引。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. `git grep -n -E "getUserById\(profile\.owner_user_id\)|ownerUserId|hostAvailable|agentProfilePromptsFromLegacy" -- src/agent-profile-runtime.ts src/feishu-cli-runtime.ts src/container-runner.ts web/src src/agent-profile-prompts.ts` 无命中。
3. e2e 两个文件按 `UserPublic` 当前字段书写；能跑 Playwright 时跑一次，跑不了在交付记录里说明。
4. **人工冒烟（用户）**：给一个自定义 Agent 选上宿主机 Skills 并对话调用；在飞书群里让 Agent 调一次 feishu-cli（容器模式）。

## 风险与回滚

- 行为变化：宿主机上下文与宿主机 Skills 由"档案归属账号是否 active"改为"唯一账号是否 active"。遗留多账号库里，归属于已停用账号的档案会重新获得宿主机能力（单账号下等价）。
- 行为变化：飞书 CLI 不再拒绝归属于其他账号 id 的渠道账号（单账号下等价）。
- 回滚：`git revert <提交号>`。

## 交付记录

- 状态：已完成（2026-11-30）；合入 main `5b15df5`（`--no-ff`，无冲突，合并树与分支树一致；合并树 `npm run verify` 6/6 全绿（386 文件 3,225 通过 / 23 跳过，34.0s）、`check-scope` 25 路径、`docs:check` 177 个 Markdown）；未推送。
- 分支 / 提交：`claude/thesis-38-personal-slim-closeout`（工作树 `.claude/worktrees/thesis-38`，基线 `df2c8a1`）；立项 `5cff289`、实现 `09e9ae7`、审查处置与交付记录（本记录所在提交）。
- 验收 1：`npm run verify` 6/6 全绿、`node scripts/check-scope.mjs` 通过（终验数字见本记录所在提交的提交信息）。基线 385 文件 / 3,215 通过；新增 `tests/thesis-38-personal-slim-closeout.test.ts`，`agent-profile-runtime` 用例拆为两条，飞书 CLI 增 1 删 1，删 legacy 映射 1 条。
- 验收 2：issue 列出的 `git grep` 零命中。
- 验收 3：e2e 夹具按 `UserPublic` 现字段书写；本机 `cd web && npx playwright test` 7/7 通过（8.5s）。临时把两个 e2e 文件纳入 tsc 检查，`UserPublic` 相关错误为 0；另有 `FileEntry.type` 字面量收窄与 `Buffer` 类型两类报错，改动前就有，不在本包范围。
- 验收 4（人工冒烟，待用户）：给一个自定义 Agent 选上宿主机 Skills 并对话调用；在飞书群里让 Agent 调一次 feishu-cli（容器模式）。
- Red 说明：12 条新断言初始失败；"没有 active 账号回落 managed"一条初始即通过，它锁定的是保留下来的失败关闭语义，属回归保护。
- 范围偏差：质量审查 Minor 1 修 `src/routes/agent-profiles.ts:84` 注释，`.gatescope.json` 扩一个路径（只改注释），**待用户追认**。
- 审查：规格通过（Minor 2）、质量通过（Minor 3），已修 4 条，登记 1 条，详见 `docs/审查记录.md`。
- 后续项（登记，不在本包）：`src/im-commands/change.ts`、`spawn.ts` 在 `created_by` 为空时拒绝 `/new`、`/sw` 并按 `created_by` 取显示名；`src/ipc/{file,image,message}-delivery.ts` 广播回落以 `created_by` 存在为前提。单账号下影响很小，是否另立任务由用户决定。
- 剩余风险：遗留多账号库里，归属于已停用账号的 Agent 档案重新获得宿主机能力（身份 hash 一次性变化，旧暖 Runner 失效一次）；飞书 CLI 不再拒绝归属于其他账号 id 的渠道账号。单账号下两者等价。
