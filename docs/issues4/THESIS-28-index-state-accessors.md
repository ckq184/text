# THESIS-28 index.ts 拆分（一）：模块状态读写器

| 字段          | 值                                                                   |
| ------------- | -------------------------------------------------------------------- |
| 状态          | 已完成                                                               |
| 领取人 / 分支 | ckq184 / `claude/thesis-28-index-state-accessors`                    |
| 优先级        | P2                                                                   |
| 类型          | 结构重构（不改行为）                                                 |
| 依赖          | THESIS-19、20、22、23、26、34、35、36、37（都可能改 `src/index.ts`） |
| 阻塞          | 29、30、31                                                           |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 28 行                      |
| 预计改动路径  | `src/index.ts`、`src/host-state.ts`、`tests/**`                      |
| 需用户决策    | 否                                                                   |
| 来源          | 方案 P7、§7.2                                                        |

## 目标

把 `src/index.ts` 的四个模块级可变状态收进 `src/host-state.ts`，提供读写器。这是后续三个拆分包的前提：被搬出去的代码要读写这些状态，不能再直接引用 `index.ts` 的局部变量。本包不搬任何业务函数。

## 现状（`248c7cb`）

- `src/index.ts:645` `let registeredGroups`，以及 `sessions`、`lastAgentTimestamp`、`globalMessageCursor`。调查时的重新赋值点：:4176–4212（`loadState`）、:4278、:4318、:4835、:8988、:11254、:14011。
- `src/host-state.ts`（73 行）是 ISSUE-12 为 turn 注册表建立的宿主共享状态模块，已有先例。
- 读源码文本的测试：`tests/host-ipc-output-router.test.ts` 钉死 `streamingAccumulatedText`、`agentStreamingAccText` 等变量名；其余见方案 §7.2。

## 设计约束

- 读写器只是薄封装：`getRegisteredGroups()` 返回当前对象引用，`setRegisteredGroups(next)` 整体替换；不引入事件、不复制对象，保证与原来的引用语义一致（原代码里有"整体重新赋值"与"原地修改"两种写法，逐处保持）。
- `index.ts` 内部也改为经读写器访问，避免同一状态两种访问方式并存。

## 顺带：清理未用 import（原 THESIS-26 B1）

`src/index.ts` 约 30 条整行未用的 import 与 38 个未用说明符，以及 `src/db.ts`、`src/container-runner.ts`、`src/feishu.ts`、`src/ipc/watcher.ts`、`src/routes/config.ts`、`src/wechat.ts` 的零星未用 import（`ca4ebce` 调查，约 −140 行）。前面各包合入后数量会变，执行时用 `npx tsc --noEmit --noUnusedLocals` 重新列出。单独一个提交，先于状态迁移。

## 非目标

- 不搬函数，不改任何业务逻辑与日志。
- 不动 `processGroupMessages`、`processAgentConversation` 内部的闭包状态。

## 实现步骤（TDD）

1. **Red**：`host-state` 读写器单测（替换后读到新引用、原地修改可见）；一个契约断言：`src/index.ts` 不再有这四个顶层 `let`。
2. **Green**：迁移状态与全部访问点。
3. 全量测试；读源码文本的测试若匹配了 `registeredGroups[` 一类写法，改为匹配读写器调用，断言意图不变。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：重启服务后工作区列表、会话、IM 收发、定时任务各走一次。

## 风险与回滚

- 漏改一处访问点会导致读到旧引用。TypeScript 能抓到大部分（顶层 `let` 删除后旧名不再存在）。
- 回滚：`git revert <提交号>`。

## 交付记录

- 分支 / 工作树：`claude/thesis-28-index-state-accessors` / `.claude/worktrees/thesis-28`。提交：立项 `06e19a2`、未用 import 清理 `66afd84`、状态迁移 `148c16d`、审查处置 `1a20b0d`、交付 `4a1edb4`；已合入 main `4a2a185`（未推送）。
- 状态迁移：`registeredGroups` / `sessions` / `lastAgentTimestamp` / `globalMessageCursor` 从 `src/index.ts` 收进 `src/host-state.ts`，getter 返回当前引用、setter 整体替换；`src/index.ts` 167 处访问点（150 个 getter 调用 + 10 个 setter 调用 + 7 个 DI 位置）全部改读写器，DI 位置直接传访问器或快照 `getSessions()`，原引用语义与调用时序不变；`src/index.ts` 不再有这四个顶层 `let`。
- 未用 import 清理（独立提交 `66afd84`）：按 fresh `npx tsc --noEmit --noUnusedLocals` 列表，`src/index.ts` 删 14 条整声明 + 42 个说明符；另清理 `src/db.ts` 4、`src/container-runner.ts` 2、`src/feishu.ts` 1、`src/ipc/watcher.ts` 1、`src/routes/config.ts` 1、`src/wechat.ts` 1、`src/routes/agents.ts` 1（`AuthUser`）；净 −131 行。保留 10 条未用局部函数/变量（非 import，属其它任务）。
- 测试：新增 `tests/host-state-accessors.test.ts` 5 用例（四组读写器替换/原地语义 + `src/index.ts` 契约：无 `let`/`var` 声明、无直接元素访问/整体赋值、8 个读写器接线）；审查后补 `afterEach` 复位与 `globalMessageCursor` 原地写，并同步两条既有测试的 DI 注释；既有断言无删改。
- 门禁（交付前）：`npm run verify` 6/6 全绿（379 文件 3171 通过 / 23 跳过，38.2s）；`node scripts/check-scope.mjs` 16 路径通过；`docs:check` 169 个 Markdown 通过。合并树 `4a2a185` 复验：`npm run verify` 6/6 全绿（379 文件 3171 通过 / 23 跳过，39.3s）；`node scripts/check-scope.mjs` 17 路径通过。
- 规模：17 个路径（生产 9、测试 3、文档与声明 5）；生产 +247/−306（净 −59），测试 +141/−3（净 +138）；低于 AGENTS.md 约 30 文件 / 1000 行的拆分阈值。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 3）、代码质量通过（Critical 0 / Major 0 / Minor 6）、修复复核通过（Critical 0 / Major 0 / 新增 2 条可延后 Minor）；处置见 `docs/审查记录.md` 同名小节。
- 需用户追认：`src/routes/agents.ts` 的 `AuthUser` 未用 import 属 fresh `noUnusedLocals` 新增清理面；`docs/审查记录.md` 早期把零引用导出清理登记为"待 THESIS-28"（`agentProfilePromptsFromLegacy`、`AGENT_PROMPT_SECTION_MAX_LENGTH`），但本 issue 非目标只含未用 import 与状态迁移，未吸收，待用户决定是否另立任务。
- 人工冒烟（用户）：重启服务后工作区列表、会话、IM 收发、定时任务各走一次。
- 未实机验收。
