# THESIS-29 index.ts 拆分（二）：IM 斜杠命令实施计划

> 来源：[THESIS-29](issues4/THESIS-29-index-split-im-commands.md)、[personal-slim 方案 P7、§7.2](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-28 已完成并合入 main（`4a2a185`）；THESIS-19 至 37 中所有会改 `src/index.ts` 的包均已合入。
> 基线：`e3aa7dc`（main tip，开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（1m22s）。
> 分支 / 工作树：`claude/thesis-29-index-split-im-commands` / `.claude/worktrees/thesis-29`。
> 版本：v1.1（2026-11-27，交付：补执行偏差、审查处置与交付记录）。

## 1. 目标与完成条件

把 IM 斜杠命令整簇从 `src/index.ts` 搬到 `src/im-commands/**`，只搬代码，不改行为。

完成条件：

1. `handleCommand` 及 15 个被分发的 `handle*Command`（issue 写的 17 个为旧调查口径；基线共 16 个 `handle*Command`，含 `handleCommand` 本身）、`/recall`（`handleRecallCommand` + `summarizeWithClaude`）、对话标题 `generateAndApplyLLMTitle`、`/spawn`（`resolveSpawnWorkspace` + `handleSpawnCommand`）全部从 `src/index.ts` 移除，改由 `src/im-commands/**` 定义。
2. 被搬函数体、日志文案、错误码逐字不变；仅依赖注入带来的 `runtime.` 前缀、`queue` 实例化位置和 import 组织发生变化。
3. 新模块不反向 import `src/index.ts`；所需的宿主动作经 `ImCommandRuntime` 显式传入。
4. 读源码文本的契约测试改读新文件，断言内容不变；新增结构契约测试锁定拆分边界与分发命令集。
5. `CLAUDE.md` §6.4 与 `src/index.ts` 顶部职责导览同步新路径。
6. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`docs:check` 通过。
7. **人工冒烟（用户）**：在飞书（或任一 IM）里执行 `/status`、`/list`、`/recall`、`/new`；新对话自动生成标题。

## 2. 执行前核实（base `e3aa7dc`）

| 项              | 核实结果                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 基线门禁        | `npm run verify` 6/6 全绿，1m22s                                                                                                                                                                                                                                                                                                                                           |
| 簇位置          | `src/index.ts:2661-3799`（连续块）：`handleCommand` 到 `handleSpawnCommand`，约 1,139 行；issue 的 `248c7cb` 行号已漂移，按符号定位                                                                                                                                                                                                                                        |
| 命令集          | 分发 switch 15 个 handler、18 个 case 标签（`list`/`ls`、`recall`/`rc`、`sw`/`spawn` 为别名）                                                                                                                                                                                                                                                                              |
| 宿主内部依赖    | 12 项：`queue`（`getStatus`/`enqueueTask`/`stopGroup`）、`isAdminHostOnlyPolicyActive`、`setCursors`、`resolveRegisteredWorkspaceJid`、`markThreadMapWorkspace`、`persistActivationAwareGroupUpdate`、`unbindImGroup`、`registerGroup`、`imSendFailCounts`/`imHealthCheckFailCounts`、`createAutoImConversationAgent`、`resolveEffectiveGroup`、`processAgentConversation` |
| 簇内私有 helper | `collectWorkspaces`、`resolveBindingTarget`、`findWebJidForFolder`、`findGroupNameByFolder`、`getConversationContext`、`readChannelAccountOwnerOpenId`、`resolveFeishuOwnerOpenIdForGroup`、`recallCooldowns`、`SpawnWorkspace`、`resolveSpawnWorkspace`                                                                                                                   |
| 读源码文本测试  | `tests/im-owner-gate.test.ts`（`handleCommand` 切片）、`tests/group-created-ws.test.ts`（`handleNewCommand` 切片）、`tests/thesis-22-im-config-single-source.test.ts`（`readChannelAccountOwnerOpenId` 切片）、`tests/channel-unbind-default-contract.test.ts`（`/unbind` 返回文案）                                                                                       |
| 其它契约测试    | `tests/no-duplicate-helpers-contract.test.ts` 钉死的 helper 均不在本簇；`tests/ipc-type-bidirectional-contract.test.ts` 的 `indexSource` 未参与断言                                                                                                                                                                                                                        |
| `CLAUDE.md`     | §6.4 写"命令由 `src/index.ts` 的 `handleCommand()` 分发"，需同步改为新路径                                                                                                                                                                                                                                                                                                 |
| 基线未用局部    | `npx tsc --noEmit --noUnusedLocals` 共 9 条，全部在 `feishu.ts`、`qq-streaming-card.ts`、`routes/agent-profiles.ts`、`wechat-poller.ts`；`src/index.ts` 为 0                                                                                                                                                                                                               |

## 3. 设计决定

**D1 文件切分（`src/im-commands/`）。** 按 issue 建议的目录组织，分发与命令族分开：

| 文件            | 内容                                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`      | `ImCommandRuntime`（宿主动作注入面）、`ImMention`                                                                           |
| `index.ts`      | `handleCommand` 分发 switch                                                                                                 |
| `read.ts`       | `/list` `/ls` `/status` `/where` `/allowlist`                                                                               |
| `change.ts`     | `/clear` `/bind` `/unbind` `/new`                                                                                           |
| `activation.ts` | `/require_mention`                                                                                                          |
| `owner.ts`      | `readChannelAccountOwnerOpenId`、`resolveFeishuOwnerOpenIdForGroup`、`/owner_mention` `/release_owner` `/allow` `/disallow` |
| `recall.ts`     | `recallCooldowns`、`/recall`、`summarizeWithClaude`、`getConversationContext`                                               |
| `title.ts`      | `generateAndApplyLLMTitle`                                                                                                  |
| `spawn.ts`      | `SpawnWorkspace`、`resolveSpawnWorkspace`、`/spawn`                                                                         |
| `shared.ts`     | `collectWorkspaces`、`resolveBindingTarget`、`findWebJidForFolder`、`findGroupNameByFolder`                                 |

**D2 宿主依赖显式注入。** 新模块不 import `src/index.ts`。`handleCommand(runtime, ...)` 与需要宿主动作的 7 个 handler（`/clear` `/status` `/unbind` `/bind` `/new` `/require_mention` `/spawn`）及 `resolveSpawnWorkspace` 增加 `runtime: ImCommandRuntime` 首参；`/list` `/where` `/recall` 与 owner 类 handler 不触宿主内部函数，保持原签名。原函数体只做机械替换：

- `queue` → `runtime.queue`；`setCursors` → `runtime.setCursors`；
- `unbindImGroup` / `registerGroup` / `markThreadMapWorkspace` / `persistActivationAwareGroupUpdate` / `resolveRegisteredWorkspaceJid` / `isAdminHostOnlyPolicyActive` / `createAutoImConversationAgent` / `resolveEffectiveGroup` / `processAgentConversation` 加 `runtime.` 前缀；
- `imSendFailCounts.delete(x); imHealthCheckFailCounts.delete(x);` → `runtime.resetImFailureCounters(x)`（避免把两张 Map 迁出后再迁回）；
- 其余 db、host-state、web、channel-mount、commands 的 import 直接进入新模块，依赖方向为 `index.ts → im-commands → 领域模块`。

**D3 留在 `index.ts` 的部分。** `queue` 实例、`isAdminHostOnlyPolicyActive`（其它 5 处宿主代码在用）、`setCursors`、群绑定/mount 收尾 helper、`registerGroup`、`createAutoImConversationAgent`（THESIS-31 范围）、`resolveEffectiveGroup`、`processAgentConversation` 均原地保留，只通过 runtime 暴露给命令模块；本包不搬这些函数。

**D4 契约测试改读新路径。** 四处源码断言按新文件重接，断言内容逐字保留：

- `tests/im-owner-gate.test.ts`：`handleCommand` 切片改读 `src/im-commands/index.ts`，owner_mention 切片改读 `src/im-commands/owner.ts`；
- `tests/group-created-ws.test.ts`：`handleNewCommand` 切片改读 `src/im-commands/change.ts`；
- `tests/thesis-22-im-config-single-source.test.ts`：`/allow` 回填切片改读 `src/im-commands/owner.ts`，admission 切片仍读 `src/index.ts`（`readChannelAccountOwnerOpenId` 以 import 形式出现，断言不变）；
- `tests/channel-unbind-default-contract.test.ts`：`/unbind` 返回文案改读 `src/im-commands/change.ts`，`unbindImGroup` / 健康检查 / detach 断言仍读 `src/index.ts`。

**D5 新增结构契约测试。** `tests/thesis-29-im-commands-split.test.ts`（先写，红）：

1. `src/index.ts` 不再定义命令簇函数与 `SpawnWorkspace` / `recallCooldowns`，`handleCommand` 由新模块 import；
2. 新文件按 D1 定义对应函数；
3. 分发 switch 的 case 标签与「标签 → handler」映射均与基线完全一致（18 个标签、15 个 handler）；
4. `src/im-commands/**` 不出现 `from '../index`。

**D6 文档同步。** `CLAUDE.md` §6.4 的路径改为 `src/im-commands/index.ts`；`src/index.ts` 顶部导览把 IM 命令处理标注为已迁出。

## 4. 改动范围

| 文件                                                | 改动                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------- |
| `src/index.ts`                                      | 删命令簇约 1,139 行，新增 runtime 构造与 3 处 import；清理转空的 import |
| `src/im-commands/types.ts`                          | 新建：runtime 接口与 mention 类型                                       |
| `src/im-commands/index.ts`                          | 新建：分发                                                              |
| `src/im-commands/{read,change,activation,owner}.ts` | 新建：按族搬迁的命令 handler                                            |
| `src/im-commands/{recall,title,spawn,shared}.ts`    | 新建：recall/title/spawn 与簇内共享 helper                              |
| `tests/thesis-29-im-commands-split.test.ts`         | 新建：结构契约                                                          |
| `tests/im-owner-gate.test.ts`                       | 切片改读新文件                                                          |
| `tests/group-created-ws.test.ts`                    | 切片改读新文件                                                          |
| `tests/thesis-22-im-config-single-source.test.ts`   | `/allow` 切片改读新文件                                                 |
| `tests/channel-unbind-default-contract.test.ts`     | `/unbind` 返回文案改读 `src/im-commands/change.ts`                      |
| `CLAUDE.md`                                         | §6.4 路径                                                               |
| `docs/thesis-29-index-split-im-commands-plan.md`    | 本文件                                                                  |
| `docs/issues4/THESIS-29-index-split-im-commands.md` | 状态、领取人与交付记录                                                  |
| `docs/issues4/README.md`                            | 索引表状态                                                              |
| `docs/审查记录.md`                                  | 审查与复核记录（交付时）                                                |

## 5. 非目标

- 不改任何命令行为、日志文案、错误码、返回文案与命令语义。
- 不搬 `setTyping`/投递/指示器（THESIS-30）、连接回调与渠道重载（THESIS-31）、`db.ts`（THESIS-32/33）。
- 不重命名 db/host-state 访问器，不引入新依赖，不改 DB schema 与对外 API。
- 不清理既有未用局部函数/变量（基线 9 条，均在本包外）。
- 不重构 `handleCommand` 的分发结构，不合并/拆分命令族以外的逻辑。

## 6. 实现步骤（TDD）

1. **Red**：新增 `tests/thesis-29-im-commands-split.test.ts`，此时新模块不存在、`src/index.ts` 仍定义命令簇，用例失败。
2. **Green**：按 D1 建目录并搬运；`handleCommand`/handler 加 runtime 首参；`src/index.ts` 构造 `imCommandRuntime` 并接 `onCommand`，删除原簇。
3. **契约测试重接**：按 D4 改四处源码断言读取路径，保留断言原文。
4. **import 清理**：用 fresh `npx tsc --noEmit --noUnusedLocals` 对比基线，只删本包搬空造成的 `src/index.ts` 未用 import。
5. **文档与门禁**：同步 `CLAUDE.md` 与职责导览；`npm run verify` + `node scripts/check-scope.mjs`。
6. **审查**：按 AGENTS.md 完整档，两轮独立会话（规格符合性 / 代码质量）+ 修复复核，结论追加 `docs/审查记录.md`。

## 7. 风险与回滚

- **注入面漏项**：函数体内残留 index 局部名会直接 typecheck 失败（新模块没有这些名字），逐项由 `ImCommandRuntime` 兜住。
- **引用语义**：`runtime.queue` 与原 `queue` 是同一实例；`getSessions()` 仍在调用时取快照；`setCursors` 原函数引用不变。
- **分发别名**：`list/ls`、`recall/rc`、`sw/spawn` 必须原样保留；D5 契约逐标签比对。
- **契约测试误改**：只改读取路径与切片边界，不断言内容。
- 回滚：`git revert <提交号>`；立项回滚点 `e3aa7dc`。

## 8. 规模与结果

- 生产：11 个路径，+1,370 / −1,165（净 +205）。`src/index.ts` +33 / −1,165，行数 13,897 → 12,765（−1,132）；`src/im-commands/**` 新增 10 个文件、1,337 行。
- 测试：5 个路径，+278 / −14；新增结构契约 6 个用例，其余 4 个既有测试只改源码读取路径。
- 文档与声明：6 个路径（含 `docs/审查记录.md`）。
- 合计 22 个路径，低于 AGENTS.md 约 30 文件 / 1000 行的拆分阈值（搬运约 1,100 行属 issue 原定拆分，不另行拆分）。

## 9. 交付记录

- 分支 / 工作树：`claude/thesis-29-index-split-im-commands` / `.claude/worktrees/thesis-29`。提交：立项 `c267805`、实现 `ce35ad9`、审查处置 `7513b44`、交付 `83731f6`、合入 `3df16f1`（`--no-ff`，随 THESIS-30 合并）。
- 搬运范围：`handleCommand`、15 个 `handle*Command`（issue 旧口径写 17；基线实际 16 个含 `handleCommand`）、`/recall`（`handleRecallCommand` + `summarizeWithClaude` + `getConversationContext`）、`generateAndApplyLLMTitle`、`resolveSpawnWorkspace` + `handleSpawnCommand`、4 个 shared helper、2 个 owner helper，共 26 个符号；18 个 case 标签（3 组别名）原序保留。
- 依赖接线：`ImCommandRuntime` 12 项宿主动作显式注入（`queue` 同一实例、`setCursors` 原引用、两张 IM 失败计数 Map 合并为 `resetImFailureCounters`）；`handleCommand` 与 7 个需要宿主动作的 handler、`resolveSpawnWorkspace` 加 `runtime` 首参，其余保持原签名。新模块不反向 import `src/index.ts`。
- 行数：`src/index.ts` 13,897 → 12,765（−1,132）。生产 11 路径 +1,370 / −1,165；测试 5 路径 +278 / −14；文档与声明 5 路径 +142 / −11。
- 测试：新增 `tests/thesis-29-im-commands-split.test.ts` 6 用例（index 缺席 26 个函数 + `SpawnWorkspace`/`recallCooldowns`、文件→函数映射、18 标签与标签→handler 映射、无反向 import、接线）；`tests/im-owner-gate.test.ts`、`tests/group-created-ws.test.ts`、`tests/thesis-22-im-config-single-source.test.ts`、`tests/channel-unbind-default-contract.test.ts` 仅改读取路径，断言原文未改。
- 门禁（交付前）：`npm run verify` 6/6 全绿（381 文件 3,180 通过 / 23 跳过，36.1s）；`node scripts/check-scope.mjs` 22 路径通过；`docs:check` 171 个 Markdown 通过；`tsc --noEmit --noUnusedLocals` 仍为基线 9 条（均在 `src/index.ts` 与 `src/im-commands/**` 之外）。
- 合入：main `3df16f1`（`--no-ff`，随 THESIS-30 合并；合并树 `npm run verify` 6/6 全绿（383 文件 3,193 通过 / 23 跳过，38.4s）、`check-scope` 36 路径、`docs:check` 173 个 Markdown；未推送）。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 6）、代码质量通过（Critical 0 / Major 0 / Minor 5）、修复复核通过；处置见 §10 与 `docs/审查记录.md`。
- 人工冒烟（用户）：在飞书（或任一 IM）里执行 `/status`、`/list`、`/recall`、`/new`；新对话自动生成标题。
- 未实机验收。

## 10. 执行偏差与审查处置

- **handler 计数**：issue 写“17 个 `handle*Command`”，基线实际 16 个（含 `handleCommand`）、分发 15 个 handler；未遗漏任何 handler。plan、`.gatescope.json`、测试注释统一按 15 表述；issue 原文保留历史口径，交付记录注明。
- **按需注入**：计划初稿写“全部 handler 加 runtime 首参”，实现改为只给需要宿主动作的 7 个 handler + `resolveSpawnWorkspace` + `handleCommand` 注入；`/list` `/where` `/recall` 与 owner 类 handler 保持原签名。已回写 D2。
- **`ImMention`**：初稿 types.ts 预留但实现为内联；审查后补 `ImMention` 并在 dispatch、owner、`src/index.ts` 复用，消除 4 份内联。
- **第 4 处源码断言**：计划漏列 `tests/channel-unbind-default-contract.test.ts`（`/unbind` 返回文案）；实现已改读 `src/im-commands/change.ts`，交付记录与 D4/§2/§4 已补。
- **审查处置**：规格 6 条 Minor（ImMention、第 4 处切片、结构契约覆盖、切片边界、计数、交付记录）与质量 5 条 Minor 均在 `7513b44` 或交付提交处置；结构契约经复核用 base 反向验证非恒真，`defines` 同时剥块注释与行注释。无遗留 Critical / Major。
- **登记延后**：无。人工冒烟待用户执行。
