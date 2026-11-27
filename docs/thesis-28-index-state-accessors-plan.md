# THESIS-28 index.ts 拆分（一）：状态读写器与未用 import 实施计划

> 来源：[THESIS-28](issues4/THESIS-28-index-state-accessors.md)、[personal-slim 方案 P7、§7.2](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-19、20、22、23、26、34、35、36、37 均已完成并合入 main。
> 基线：`c8509ce`（main tip，开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（43.6s）。
> 分支 / 工作树：`claude/thesis-28-index-state-accessors` / `.claude/worktrees/thesis-28`。
> 版本：v1.1（2026-11-27，补 §9 交付记录、§10 执行偏差、§11 审查）。
> 合并：main 未动，无需变基；合入 `4a2a185`。

## 1. 目标与完成条件

把 `src/index.ts` 的四个模块级可变状态收进 `src/host-state.ts`，提供薄读写器，为 THESIS-29 至 31 的拆分提供前提。本包不搬任何业务函数，不改行为。

完成条件：

1. `src/host-state.ts` 导出四组读写器：`getRegisteredGroups` / `setRegisteredGroups`、`getSessions` / `setSessions`、`getLastAgentTimestamp` / `setLastAgentTimestamp`、`getGlobalMessageCursor` / `setGlobalMessageCursor`。getter 返回当前对象引用，setter 整体替换；不引入事件、不复制对象。
2. `src/index.ts` 不再有这四个顶层 `let`；全部访问点改为经读写器，包括原先把变量作为回调/依赖传入的位置（整体重新赋值处用 setter，原地增删改用 getter 返回的引用），保证与原来的引用语义一致。
3. 未用 import 清理单独一个提交，先于状态迁移；范围见 §4，只删未用 import（不改未用局部函数/变量）。
4. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`docs:check` 通过。
5. **人工冒烟（用户）**：重启服务后工作区列表、会话、IM 收发、定时任务各走一次。

## 2. 执行前核实（base `c8509ce`）

| 项                   | 核实结果                                                                                                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 基线门禁             | `npm run verify` 6/6 全绿，43.6s（format/docs/typecheck/test/build/diff-check）                                                                                                                                                                                    |
| 四个状态声明         | `src/index.ts:610-613`：`globalMessageCursor`、`sessions`、`registeredGroups`、`lastAgentTimestamp`（issue 的 :645 已漂移）                                                                                                                                        |
| 访问点规模           | 按符号 grep：`registeredGroups` 126 处、`sessions` 30 处、`lastAgentTimestamp` 23 处、`globalMessageCursor` 8 处（含声明）                                                                                                                                         |
| 整体重新赋值点       | `loadState`（:4116-4117、:4205）、`processGroupMessages`（:4710）、`processAgentConversation`（:8818）、游标（:4081、:4099、:11049、:13200）                                                                                                                       |
| 读源码文本的测试     | 未发现钉死这四个变量名的测试；`tests/**` 中同名标识符均为测试自身的 DI mock/局部变量，不受影响                                                                                                                                                                     |
| 现有 `host-state.ts` | 73 行，ISSUE-12 为 turn 注册表建立的宿主共享状态模块；`src/index.ts` 已从该模块 import，追加读写器不新增依赖方向                                                                                                                                                   |
| 未用 import 现况     | `npx tsc --noEmit --noUnusedLocals` 共 77 条：index.ts 56（14 条整条声明 + 42 个说明符）、db.ts 4、container-runner.ts 2、feishu.ts 1 个说明符、ipc/watcher.ts 1、routes/config.ts 1、wechat.ts 1、routes/agents.ts 1；其余 10 条为未用局部函数/变量，不在本包范围 |

## 3. 设计决定

**D1 读写器形态（`src/host-state.ts`）。** 四个模块级变量改为模块私有 `let`，导出 getter/setter。getter 直接返回引用，setter 直接赋值；禁止 Object.assign、深拷贝或事件通知，保持"整体重新赋值"与"原地修改"两种原写法各自的语义。

**D2 `index.ts` 内部访问方式。** 一律改为读写器调用，避免同一状态两种访问方式并存：

- 读：`registeredGroups[jid]` → `getRegisteredGroups()[jid]`；`Object.entries(registeredGroups)` → `Object.entries(getRegisteredGroups())`；作为实参传递 → `getRegisteredGroups()`。
- 原地改：`registeredGroups[jid] = x` → `getRegisteredGroups()[jid] = x`；`delete sessions[folder]` → `delete getSessions()[folder]`。
- 整体替换：`registeredGroups = getAllRegisteredGroups()` → `setRegisteredGroups(getAllRegisteredGroups())`；游标赋值同理。

**D3 依赖/回调位置。** `getRegisteredGroups: () => registeredGroups` 改为直接传 `getRegisteredGroups`（函数即访问器，调用时序不变）；`sessions` 在 `startWebServer` 与 `executeSessionReset` 的依赖对象里原本就是"调用时快照"，改为 `sessions: getSessions()`，捕获时机与原来一致；`getSessions: () => sessions` 改为 `getSessions`。

**D4 未用 import 清理单独提交。** 只按 `npx tsc --noEmit --noUnusedLocals` 的 TS6133/TS6192/TS6196 删除未用 import 与说明符；保留未用局部函数/变量（属其他任务）。不开启 tsconfig 的 `noUnusedLocals`（THESIS-26 D-S2 选 ③ 的结论）。清理在状态迁移之前单独提交，便于回滚与审查。

**D5 测试。** 新增 `tests/host-state-accessors.test.ts`：四组读写器的替换与原地修改语义，以及读 `src/index.ts` 源码的契约断言（四个顶层 `let` 不再存在）。现有 3166 个测试覆盖行为不变性；不新增业务断言。

## 4. 改动范围

| 文件                                              | 改动                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| `src/host-state.ts`                               | 新增四组读写器与模块私有状态                                       |
| `src/index.ts`                                    | 删四个顶层 `let`，全部访问点改读写器；未用 import 清理（单独提交） |
| `tests/host-state-accessors.test.ts`              | 新增读写器单测与 index.ts 契约断言                                 |
| `src/db.ts`                                       | 4 个未用 import 说明符                                             |
| `src/container-runner.ts`                         | 2 个未用 import 说明符                                             |
| `src/feishu.ts`                                   | 1 个未用 import 说明符                                             |
| `src/ipc/watcher.ts`                              | 1 个未用 import（`fsp`）                                           |
| `src/routes/config.ts`                            | 1 个未用 import 说明符                                             |
| `src/wechat.ts`                                   | 1 个未用 import（`weChatIlinkHeaders`）                            |
| `src/routes/agents.ts`                            | 1 个未用类型 import（`AuthUser`，fresh 列表新增，见 §7）           |
| `docs/thesis-28-index-state-accessors-plan.md`    | 本文件                                                             |
| `docs/issues4/THESIS-28-index-state-accessors.md` | 状态与领取人                                                       |
| `docs/issues4/README.md`                          | 索引表状态                                                         |
| `docs/审查记录.md`                                | 审查与复核记录（交付时）                                           |

范围外不触碰 `src/index.ts` 的业务函数体（除状态访问改写）、不放宽 tsconfig、不动 `processGroupMessages` / `processAgentConversation` 的闭包状态。

## 5. 非目标

- 不搬任何业务函数（THESIS-29 至 31 的范围）。
- 不改任何业务逻辑、日志、持久化格式与启动顺序。
- 不清理未用局部函数/变量，不开启 `noUnusedLocals`。
- 不引入新依赖，不改 DB schema 与对外 API。

## 6. 实现步骤（TDD）

1. **Red**：写 `tests/host-state-accessors.test.ts`（读写器不存在 → 编译/运行失败；index.ts 仍有顶层 `let` → 契约失败）。
2. **Green**：实现读写器；迁移四个状态与全部访问点。
3. **Refactor / 校验**：全量测试；如读源码文本的测试匹配到旧写法，改匹配读写器调用，保留断言意图。
4. 未用 import 清理作为独立提交在状态迁移前完成，并在清理后跑 `npx tsc --noEmit` 确认零新增错误。

## 7. 风险与回滚

- 漏改访问点会读旧引用；顶层 `let` 删除后旧名不再存在，TypeScript 会抓大部分，测试与冒烟兜底。
- `sessions`/`registeredGroups` 作为依赖快照传入的位置需逐处确认捕获时机；D3 保持原时序。
- `src/routes/agents.ts` 的 `AuthUser` 是 fresh `tsc --noUnusedLocals` 新列出的未用 import，属轻微范围增列，交付时请用户追认。
- 回滚：按提交 `git revert`；立项回滚点为 `c8509ce`。

## 8. 规模预估

状态迁移为机械改写，约 200 行 touched（index.ts，净行数变化很小）；新增测试约 80 行；未用 import 清理约 −140 行。文件数约 10，低于 AGENTS.md 的拆分阈值（约 30 文件 / 1000 行），单包交付。

## 9. 交付记录

- 分支 / 工作树：`claude/thesis-28-index-state-accessors` / `.claude/worktrees/thesis-28`。提交：立项 `06e19a2`、未用 import 清理 `66afd84`、状态迁移 `148c16d`、审查处置 `1a20b0d`、交付 `4a1edb4`；已合入 main `4a2a185`（未推送）。
- 状态迁移：四个状态收进 `src/host-state.ts`（getter 返回当前引用、setter 整体替换）；`src/index.ts` 167 处访问点改读写器（150 个 getter 调用、10 个 setter 调用、7 个 DI 位置直接传访问器或快照 `getSessions()`），不再有这四个顶层 `let`。
- 未用 import 清理（独立提交 `66afd84`）：fresh `npx tsc --noEmit --noUnusedLocals` 列表；`index.ts` 14 条整声明 + 42 个说明符，另清理 `db.ts` 4、`container-runner.ts` 2、`feishu.ts` 1、`ipc/watcher.ts` 1、`routes/config.ts` 1、`wechat.ts` 1、`routes/agents.ts` 1（`AuthUser`）；净 −131 行。保留 10 条未用局部函数/变量（非 import，不属本包非目标）。
- 测试：新增 `tests/host-state-accessors.test.ts` 5 用例（四组读写器替换/原地语义 + `src/index.ts` 契约：无 `let`/`var` 声明、无直接元素访问/整体赋值、8 个读写器接线）；审查后补 `afterEach` 复位与 `globalMessageCursor` 原地写，并同步两条既有测试的 DI 注释。既有断言无删改。
- 门禁（交付前）：`npm run verify` 6/6 全绿（379 文件 3171 通过 / 23 跳过，38.2s）；`node scripts/check-scope.mjs` 16 路径通过；`docs:check` 169 个 Markdown 通过。
- 规模：17 个路径（生产 9、测试 3、文档与声明 5）；生产 +247/−306（净 −59），测试 +141/−3（净 +138）；低于 AGENTS.md 约 30 文件 / 1000 行的拆分阈值。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 3）、代码质量通过（Critical 0 / Major 0 / Minor 6）、修复复核通过（Critical 0 / Major 0 / 新增 2 条可延后 Minor）；详见 §11 与 `docs/审查记录.md`。
- 人工冒烟（用户）：重启服务后工作区列表、会话、IM 收发、定时任务各走一次。
- 未实机验收。

## 10. 执行偏差与审查处置

- 访问点 167 处，与实现前的 grep 规模（126/30/23/8，含声明）一致；`src/index.ts` 因迁移与未用 import 清理净 −92 行。
- 未用 import 的 fresh 列表与 issue 旧调查有差异：新增 `src/routes/agents.ts` 的 `AuthUser`（1 行，已在 `.gatescope.json` 声明，待用户追认）；`feishu.ts` 3 条、`qq-streaming-card.ts` 3 条、`routes/agent-profiles.ts` 2 条、`task-scheduler.ts` 1 条、`wechat-poller.ts` 1 条为未用局部函数/变量，按非目标保留。
- 测试口径：新增契约断言按审查意见从"仅 `^let`"扩到 `let|var`/缩进声明、直接元素访问与整体赋值，并校验 8 个读写器至少各有一处调用形态；复核指出 `export`/`const` 声明与 `toContain` 仅含 import 仍可绕过，属可延后 Minor（见 §11），本包不再扩。
- 登记 / 延后：`src/web-context.ts` 的 `sessions` 快照与 `getSessions` 并存，当前无缺陷（`setSessions` 只在 `loadState`，早于 `startWebServer`），留待 THESIS-29 至 31 收口；`setLastAgentTimestamp` 的 DI 键沿用基线命名（实际写入 `setCursors`），改名需跨 `web-context.ts`/`commands.ts`，不在本包范围；`docs/审查记录.md` 早期把零引用导出清理登记为"待 THESIS-28"，本 issue 非目标不含该目标，未吸收，待用户决定是否另立任务。

## 11. 审查

两轮独立会话审查（规格符合性 / 代码质量）与一次修复复核，输入限本 plan、`git diff c8509ce..HEAD`（复核为 `148c16d..1a20b0d`）与门禁输出；结论追加到 `docs/审查记录.md`。
