# THESIS-39 飞书群聊流式卡片精简：隐藏工具调用（保留耗时）

| 字段          | 值                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 状态          | 已完成（v1.1，2026-12-01 飞书实机验收通过）                                                                                                                                                                                                                              |
| 领取人 / 分支 | Claude / `claude/thesis-39-group-card-slim`（`.claude/worktrees/thesis-39`）                                                                                                                                                                                             |
| 优先级        | P2（用户明确需求；影响群聊日常观感）                                                                                                                                                                                                                                     |
| 类型          | 功能裁剪（展示层）                                                                                                                                                                                                                                                       |
| 依赖          | NEW-05（main `250c004`，主对话路径流式卡片已恢复；trace 链接已下线）                                                                                                                                                                                                     |
| 阻塞          | 无                                                                                                                                                                                                                                                                       |
| 基线          | `b3a46cc`（开工前 HEAD，回滚点；v1.0 写的 `250c004` 已被清理 A 合入超越，经用户确认改用 main tip）                                                                                                                                                                       |
| 预计改动路径  | `src/feishu-streaming-card.ts`、`src/feishu-cards/builder.ts`、`src/feishu-cards/sections.ts`、`src/im-channel.ts`、`src/feishu.ts`（仅 `getChatType` 访问器）、`tests/thesis-39-group-card-slim.test.ts`；计划见 [thesis-39 plan](../thesis-39-group-card-slim-plan.md) |

## 目标

飞书**群聊**的流式回复卡片只保留用户关心的内容：**正文 + 思考过程**。
工具调用的一切痕迹在群聊卡片上**不渲染**；耗时保留（v1.1）。私聊卡片行为不变。

用户需求（2026-12-01）：

- 「在群聊的流式卡片，不显示工具调用，只显示……思考过程」；
- 「不保留这个功能：完成后也要保留耗时」——v1.0 理解为**耗时也不显示**；v1.1 用户改为「保留时耗展示」（只留耗时，不带轮数）；
- 「不显示工具调用」**包含**生成中阶段的「正在使用 xxx」状态行。

## v1.1 变更（2026-12-01，用户拍板，优先于下文 v1.0 内容）

1. **耗时保留**：群聊完成卡片显示「⏱ 耗时」（不带轮数）；「🔁 轮数」「🛠 工具 N 次」与工具面板不显示。`buildStructuredFinalCard` 的 `meta` 只传 `{ model, durationMs }`；legacy 路径 footer 只有耗时；`patchUsageNote` 照常执行（不再直接 return）。
2. **骨架面板不建**：流式骨架里「🛠 工具时间轴」「📝 调用轨迹」两个固定折叠面板在群聊不生成，辅助刷新不 patch 这两个槽位；legacy 降级路径同样不渲染工具行与调用轨迹。
3. **事件流整体忽略**：调用轨迹面板不建后，`pushRecentEvent` 在 `group-slim` 下整体忽略，不再按前缀区分 Task / 压缩事件。
4. **待确认已决**：子 Agent（Task）面板保留；「🤖 模型」保留；「正在处理…」等非工具状态行保留。
5. 改动范围不含 `src/stream-card-feeder.ts`、`src/feishu-cards/types.ts`、`CLAUDE.md`（无需改动）。

## 现状（`250c004`）

群聊与私聊共用同一套 `StreamingCardController`，无按会话类型的差异化。卡片上与工具/耗时相关的渲染共 **7 处**：

| #   | 元素                                         | 阶段   | 渲染来源                                                 | 位置                                                                |
| --- | -------------------------------------------- | ------ | -------------------------------------------------------- | ------------------------------------------------------------------- |
| 1   | 工具时间轴（`Bash \`ls\` ✓ (1.2s)` 一类）    | 生成中 | `toolsContent` ← `buildToolsTimelineText(toolViews)`     | `feishu-streaming-card.ts` 约 2819-2828                             |
| 2   | 状态行「正在使用 xxx…」                      | 生成中 | `systemStatus`，feeder 在 `tool_use_start` 写入          | `stream-card-feeder.ts:64`；读取 `feishu-streaming-card.ts` 约 2741 |
| 3   | 事件流「🔄 工具名」「✅ 工具名」「↳ 结果 …」 | 生成中 | `recentEvents`，feeder 在工具开始/结束写入               | `stream-card-feeder.ts:65,76,80`                                    |
| 4   | meta 行「🛠 工具 N 次」                      | 终态   | `buildMetaRow(meta.toolCalls / toolCount)`               | `feishu-cards/sections.ts:211-214`                                  |
| 5   | meta 行「⏱ 耗时 · N 轮」/「🔁 轮数」         | 终态   | `buildMetaRow(meta.durationMs / numTurns)`               | `feishu-cards/sections.ts:196-210`                                  |
| 6   | CardKit/legacy 路径 footer「⏱ 用时 · 轮次」  | 终态   | `patchUsageNote` → `formatFeishuUsageNote` → `patchCard` | `feishu-streaming-card.ts:2294-2323`、`feishu-usage-display.ts:21`  |
| 7   | 工具调用面板（折叠）                         | 终态   | `buildToolsPanel(input.meta?.toolCalls)`                 | `feishu-cards/builder.ts:80`、`sections.ts:269`                     |

另：工具时间轴每个工具名后的灰色小字耗时（`sections.ts:434-435`）随 #1 一并消失，不单列。

会话类型判定**已有现成函数**：`resolveChannelConversationKind(jid, metadata)` → `'direct' | 'group' | 'unknown'`（`src/channel-conversation-kind.ts:25`），飞书按 `feishu_chat_mode` / jid 前缀判定。流式会话的唯一构造点 `src/im-channel.ts:393 createStreamingSession` 同时持有 `chatId` 与控制器构造，可在此处接线。

## 非目标

- **不改私聊卡片**：私聊保留全部现有元素（工具时间轴、状态行、事件流、工具面板、耗时、轮数、模型）。
- **不改 QQ / 微信**：本 issue 只涉及飞书卡片（QQ 复用 `StreamingSession` 接口，不传新选项即维持原样）。
- **不改 Web 端**卡片。
- **不删除耗时/工具的采集与持久化**：`usage` 事件、`Reply usage duration persisted`、`turn_runs` 记录照旧；只是群聊卡片**不渲染**。
- **不改静态卡片**（`buildInteractiveCard`，`feishu.ts:946`）：它是重试轮、error 兜底、中断文本、任务通知、指令回复的唯一出口，且本就不带工具/耗时面板。
- **不处理 AskUserQuestion**：`askContent` 是等待用户回答的交互，任何场景都不能隐藏。
- **不改子 Agent（Task）面板**（`taskContent`）：子任务列表不属于「工具调用」；如需一并隐藏另行拍板（见「待确认」）。
- **不做设置项**：按会话类型写死，不新增系统设置。

## 实现步骤（TDD）

### 1. 控制器新增展示选项（`feishu-streaming-card.ts`）

- `StreamingCardOptions` 新增 `presentation?: 'full' | 'group-slim'`，缺省 `'full'`（现有调用方零改动）。
- 新增私有 getter `isGroupSlim`。
- **写入侧**（生成中阶段，防刷无用 patch）：
  - `setSystemStatus(status)`：`group-slim` 且 `status` 以 `正在使用 ` 开头（工具类）时直接 return；`正在处理…`、`正在整理上下文…` 等非工具状态**照常写入**。
  - `pushRecentEvent(text)`：`group-slim` 时对工具类事件（`🔄 `、`✅ `/`❌ ` 工具名、`↳ 结果`）直接 return。
    > 实现时核对：feeder 写入的事件文案前缀有限（`stream-card-feeder.ts:65,76,80`），按前缀判定即可；
    > `🔄 Task: …`、`compact_boundary`、`raw_sdk_event` 三类**保留**（非工具调用）。
- **读取侧**（渲染兜底，防止未来新增写入点漏网）：
  - 生成中卡片构建（约 2819-2857）：`isGroupSlim` 时 `toolsContent = undefined`。
  - `buildStructuredFinalCard`（约 2993-3006）：`isGroupSlim` 时 `meta` 仅保留 `{ model }`——不传 `durationMs`、`numTurns`、`toolCalls`。
  - `patchUsageNote`（约 2294）：`isGroupSlim` 时直接 return（CardKit/legacy 路径不补耗时 footer）。

### 2. 接线（`im-channel.ts:393` + `feishu.ts`）

**注意：不能用 `resolveChannelConversationKind(chatId)` 裸调**——该函数对飞书**必须**有 `chat_mode` 元数据才能判定
（`channel-conversation-kind.ts:31-37`），而飞书群聊与私聊的 jid 形态相同（均为 `feishu:oc_xxx#account:…`），
裸调恒返回 `'unknown'`。

**已核实的可行路径**（2026-12-01）：`feishu.ts:971` 已有 `chatTypeById: Map<chatId, 'group' | 'p2p'>`，
每条入站消息到达时由 `feishu-inbox.ts:102` 写入；它与 `lastMessageIdByChat` 同属一个工厂闭包，
而 `inner` 已为后者暴露了 `getLastMessageId` 访问器（`feishu.ts:203` / `:1951`）。照此新增：

- `feishu.ts`：`inner` 接口与实现各加一行 `getChatType(chatId): string | undefined`，返回 `chatTypeById.get(chatId)`。
- `im-channel.ts:393`：

  ```ts
  presentation: inner.getChatType(target.chatId) === 'group' ? 'group-slim' : 'full',
  ```

流式会话总是由一条**刚到达**的入站消息触发，该消息的 `chat_type` 已先行写入 Map，因此读得到值；
读不到（`undefined`）时按 `'full'` 处理，与现状一致，不会误隐藏。

### 3. `buildMetaRow` 防御（`feishu-cards/sections.ts`）

不新增参数。`buildMetaRow` 已按 `meta` 字段是否传入条件渲染，步骤 1 不传即不渲染。
若执行时发现 `model` 以外仍有字段从别处流入（如 `toolCount`），在 `buildStructuredFinalCard` 处显式置 `undefined`。

### 4. 测试

| #   | 测试                                                                           | 断言                                                                              |
| --- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| T1  | `group-slim` 控制器 + `tool_use_start`                                         | `systemStatus` 不变（保持之前值或 `null`）；`recentEvents` 不含该工具名           |
| T2  | `group-slim` 控制器 + `status: requesting`                                     | `systemStatus === '正在处理…'`（非工具状态保留）                                  |
| T3  | `group-slim` 控制器生成中卡片                                                  | 返回对象 `toolsContent === undefined`；`thinkingContent` 有值                     |
| T4  | `group-slim` 控制器终态卡 + `usage`                                            | meta 行无「⏱」「🔁」「🛠」；有「🤖 模型」；`toolsPanel` 为空；`thinking` 面板存在 |
| T5  | `group-slim` + `patchUsageNote`                                                | 不调用 `patchCard`                                                                |
| T6  | `full` 控制器（现有行为）                                                      | 现有测试全部不改、全绿——作为回归护栏                                              |
| T7  | `createStreamingSession`：`getChatType` 返回 `'group'` / `'p2p'` / `undefined` | 构造出的控制器 `presentation` 分别为 `'group-slim'` / `'full'` / `'full'`         |
| T8  | 源码契约                                                                       | `StreamingCardOptions.presentation` 缺省为 `'full'`（所有既有调用方不传参）       |

## 验收条件

1. 飞书**群聊**里 @机器人 提一个会触发工具调用的问题（如「看一下当前目录有什么文件」）：
   - 生成中卡片：**无**「正在使用 …」状态行、**无**工具时间轴与调用轨迹面板、状态栏**不显示**运行中的工具名；有正文流式输出、思考过程与子 Agent 面板；「正在处理…」仍会出现。
   - 完成后卡片：**只有**正文 + 思考过程（折叠）+ 模型 + 「⏱ 耗时」（v1.1）；**无**「🔁 轮数」、**无**「🛠 工具 N 次」、**无**工具调用面板。
2. 同一问题在**私聊**里问：卡片与改动前完全一致（工具时间轴、状态行、事件流、工具面板、耗时、轮数、模型均在）。
3. 路由到「工作区主对话」与「对话型 Agent」两种路径的群聊回合行为一致。
4. AskUserQuestion 在群聊中仍正常弹出并等待用户回答。
5. 后端日志仍有 `Reply usage duration persisted`，`turn_runs.duration_ms` 照常落库（采集未受影响）。
6. `npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。
7. QQ / 微信卡片无任何变化。

## 风险与回滚

| 风险                                                                        | 缓解                                                                                                            |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 工具类状态/事件靠**文案前缀**判定，feishu 侧新增工具事件文案时可能漏判      | 读取侧（`toolsContent`、`meta`、`patchUsageNote`）同步关掉，写入侧漏判只影响状态行，不影响终态卡；T1/T3/T4 覆盖 |
| `resolveChannelConversationKind` 裸调恒为 `'unknown'`（飞书需 `chat_mode`） | **已排除**：改读 `chatTypeById`（入站时写入），接线方式见实现步骤 2；读不到时按 `'full'` 处理                   |
| `getChatType` 依赖入站消息先行写入 `chat_type`                              | 流式会话恒由刚到达的消息触发；服务重启后首条消息同样先经 inbox 写入再建会话。T7 覆盖 `undefined` 分支           |
| 非工具状态「正在处理…」在群聊保留，用户可能也想隐藏                         | 按「保留」实现（否则模型思考期间卡片完全空白）；用户验收时若要隐藏，改一行条件                                  |
| 回滚                                                                        | 单次提交，`git revert` 即可；`presentation` 缺省 `'full'`，回滚前后私聊无感                                     |

## 待确认（开工前）

1. **子 Agent（Task）面板**在群聊是否保留？本 issue 按**保留**处理（它不是工具调用）。
2. 「🤖 模型」在群聊是否保留？本 issue 按**保留**处理。

## 交付记录

- 分支 `claude/thesis-39-group-card-slim`，提交：`8b19acc`（立项）/ `eeeb224`（实现）/ `bd1a1d9`（审查修复）/ 交付提交（本记录）。未合入 main、未推送。
- 实现：`StreamingCardOptions.presentation`（`full` | `group-slim`，缺省 `full`）；`createStreamingSession` 按入站 `chat_type=group` 选 `group-slim`。
- 执行偏差（相对 v1.0）：耗时保留、轮数不显示；骨架不建工具时间轴与调用轨迹面板；`pushRecentEvent` 整体忽略；审查发现状态栏 / footer 回显仍显示运行中工具名，已在 `derivePhase` 处修复。
- 门禁：`npm run verify` 6/6（402 文件，3,360 通过，37.6s）；`node scripts/check-scope.mjs` 9 路径通过；新增 `tests/thesis-39-group-card-slim.test.ts` 16 例。
- 已知局限：`chatTypeById` 只在内存里，服务重启后若没有新的入站消息（如定时任务、Web 续聊群聊会话）则按 `full` 渲染；工具运行期间群聊状态行保持前一条非工具状态（如「正在处理…」）。
- 实机验收（2026-12-01，用户）：验收条件 1–4 通过（群聊 / 私聊 / 工作区主对话与对话型 Agent 两种路径 / AskUserQuestion）。
- 验收中发现「Web 与飞书都不显示完成耗时」，根因与本 issue 无关：Pi runner 自 `ca787e4`（2026-11-09）起先发 usage 后发结果，usage 落到上一条回复；飞书卡片定稿后会话已解绑，迟到 usage 补丁被跳过。另立 NEW-06 修复（分支 `claude/new-06-usage-after-result`，`37cfddd` / `6fb02b9`），与本 issue 合并实机复验：群聊卡片显示「⏱ 耗时」不带轮数、私聊显示耗时与轮数，Web 显示最新回复耗时。
- 合入：与 NEW-06 依次 `--no-ff` 合入 main。
