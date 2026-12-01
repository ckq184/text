# THESIS-39 飞书群聊流式卡片精简 实施计划

> 来源：[THESIS-39](issues4/THESIS-39-group-card-slim.md)（v1.1）。
> 依赖：NEW-05（main `250c004`）已合入。
> 基线：`b3a46cc`（main tip，开工前 HEAD，回滚点；issue v1.0 写的 `250c004` 已被清理 A 合入超越，经用户确认改用当前 tip）。
> 分支 / 工作树：`claude/thesis-39-group-card-slim` / `.claude/worktrees/thesis-39`。
> 版本：v1.1（2026-12-01，补 §6 审查处置与执行偏差）。实机验收通过（2026-12-01），与 NEW-06 一并合入 main。基线 `npm run verify` 6/6 全绿（401 文件，3,344 通过，46.9s）。
> 用户拍板（2026-12-01）：子 Agent（Task）面板保留；「🤖 模型」保留；非工具状态行（「正在处理…」「正在整理上下文…」）保留；**耗时保留、轮数不显示**；流式骨架里「🛠 工具时间轴」「📝 调用轨迹」两个面板在群聊**不建**。

## 1. 目标与完成条件

飞书**群聊**流式卡片只显示正文、思考过程、子 Agent 面板、非工具状态行；完成卡片显示正文、思考（折叠）、模型、耗时。私聊、QQ、微信、Web 不变。

完成条件：

1. `StreamingCardOptions.presentation?: 'full' | 'group-slim'`，缺省 `'full'`。
2. `group-slim` 生成中：
   - 不写入「正在使用 …」状态行（其他状态照常）；
   - 不记录调用轨迹事件（`pushRecentEvent` 整体忽略）；
   - CardKit 骨架不含 `TOOLS_PANEL` / `TIMELINE_PANEL`，辅助刷新不 patch `TOOLS_CONTENT` / `TIMELINE_CONTENT`；
   - legacy/v1 降级路径不渲染工具行与调用轨迹。
3. `group-slim` 终态：`meta` 只传 `model` 与 `durationMs`；不传 `numTurns`、`toolCalls`，因而无「🔁」「🛠」与工具面板；legacy 路径 footer 只有耗时（`numTurns` 置 0）。
4. `src/feishu.ts` `inner` 新增 `getChatType(chatId)`；`createStreamingSession` 读到 `'group'` 时用 `group-slim`，其余（含 `undefined`）用 `'full'`。
5. 采集与持久化不变（`usage` 事件、`turn_runs.duration_ms`）。
6. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。

## 2. 非目标

私聊卡片；QQ / 微信 / Web；静态卡片 `buildInteractiveCard`；AskUserQuestion 面板；子 Agent 面板；新增系统设置；采集与持久化。

## 3. 设计决定

- **与 issue v1.0 的偏差**：v1.0 只在写入侧过滤 🔄/✅/❌/↳ 前缀事件、保留 Task/压缩事件；但这些事件只在「📝 调用轨迹」面板展示，用户决定该面板在群聊不建，故 `pushRecentEvent` 在 `group-slim` 下整体忽略，免去前缀判定。
- **状态行**：仍按前缀 `正在使用 ` 判定（feeder 唯一的工具类状态写入点）。
- **骨架**：`buildStreamingPanels` / `buildStreamingAgentCard` 新增 `omitToolPanels?: boolean`，为真时不生成工具与轨迹两个面板；控制器的 `buildStreamingModeCard` 透传。
- **接线**：`chatTypeById` 键为原生 `oc_` chat id，故 `createStreamingSession` 传 `target.chatId`。

## 4. 改动范围

`src/feishu-streaming-card.ts`、`src/feishu-cards/builder.ts`、`src/feishu-cards/sections.ts`、`src/feishu.ts`、`src/im-channel.ts`、`tests/thesis-39-group-card-slim.test.ts`、`docs/issues4/THESIS-39-group-card-slim.md`、本文件、`docs/审查记录.md`、`.gatescope.json`。

## 5. 测试

沿用 issue T1–T8，T4 改为「有 ⏱ 耗时，无 🔁 / 🛠 / 工具面板」，另加：

- T9 `group-slim` 骨架不含 `tools_live` / `timeline_panel` 元素 id；`full` 骨架含。
- T10 `group-slim` legacy 路径 `patchUsageNote` 的 footer 为 `⏱ Ns`，不含「轮」。

## 6. 执行偏差与审查处置

- **偏差**：§3 未覆盖状态栏。CardKit 状态栏（`STATUS_BANNER`）及其 footer 回显在工具运行时由 `derivePhase` 进入 `tooling` 阶段，显示工具名与参数。两轮审查共同指出，按完成条件 2 的本意修复：`group-slim` 下 `derivePhase` 跳过 `tooling`，AskUserQuestion 的 `waiting` 判定仍在其前。
- **已修**：状态栏泄漏；复核 Minor 补「group-slim 下 AskUserQuestion 仍为 waiting」用例；T7 锁定 `getChatType` 取值键为原生 `oc_` chat id；T3 改为直接执行挂起刷新，不再等 1500ms 节流；`toolViews` 在 `group-slim` 下短路。
- **不修（记录）**：①「正在使用 」前缀与 `stream-card-feeder.ts` 文案耦合——T1 经 feeder 驱动，文案一改即翻红，已有守卫；② 工具运行期间状态行保持前一条非工具状态，符合「非工具状态保留」；③ `chatTypeById` 只在内存，重启后无新入站消息时回落 `full`，与「未知 → full」约定一致，登记为已知局限；④ 测试访问私有字段，与既有控制器测试同一风格；⑤ 拆卡后 `patchUsageNote` 跳过为原有行为；⑥ 复核 Minor：群聊工具运行期间若思考标志未清，状态栏显示「思考中」，不违反规格，接受。
- **文档**：issue 验收条件 1 与目标段已按 v1.1 更新为保留耗时。
