# NEW-05 流式卡片保留与修复 · trace 链接下线 实施计划

> 来源：根目录 `smoke-test-bugs.md` NEW-05 及其「根因确认」小节（2026-12-01 冒烟补测）。
> 基线：`f6f74c2`（main 开工前 HEAD，回滚点）。
> 版本：v1.0（2026-12-01）。v1.1（2026-12-01，实施中经用户拍板）：T1 按字面落地——主对话路径的正文 `append` 守卫
> 一并放行 `idle`（§3 `src/index.ts` 行）；执行前核实漏列的两个既有测试补入「既有测试」行并扩宽声明。
> v1.2（2026-12-01，首轮审查后，待用户复核）：放行 `idle` 后，runEnded 之后的迟到 `text_delta` 会在 idle 会话上建出无人收口的卡（违反完成条件 3），
> 增补迟到回调守卫 `isLateStreamingCardCallback`——runEnded 后 idle 会话的两个写入点（`append` / feeder）一并跳过，
> 同时封住基线对迟到 `thinking_delta` / `status` / `tool_use_start` 的同类窗口（条件 3 文字不分事件类型，T4 要求「不清理、不重建」）；
> 活跃卡与已终止的卡维持原有喂卡行为；§1 条件 5 措辞改为与代码一致。
> 分支 / 工作树：`claude/new-05-streaming-card` / `.claude/worktrees/new-05`。
> 用户拍板（2026-12-01）：① trace 链接功能**彻底删除**（含 `CKQCLAW_WEB_URL`）；② 流式卡片**保留**，耗时、工具调用、思考过程一个不少；
> ③ 重试轮维持现状（不建流式卡）；④ 首次运行未定稿问题**拆出**本任务，另行立项。

## 1. 目标与完成条件

冒烟发现：路由到「工作区主对话」的飞书回合，回复一律是光板静态卡片，没有流式输出、工具调用面板、思考过程、耗时。
根因已由探针确认（`smoke-test-bugs.md` NEW-05「根因确认」）：`src/index.ts:3791` 的清理分支把**尚未发出**（`idle` 态）的卡片会话当作「已结束」销毁，
此后整回合无卡可喂。同文件「对话型 Agent」路径无此分支，故正常。

完成条件：

1. **主对话路径的流式卡片恢复**：飞书（含群聊与私聊）路由到工作区主对话的回合，卡片行为与对话型 Agent 路径一致——
   回合开始后出现「生成中」卡片并随输出更新；完成后保留**思考过程**折叠面板、**工具时间轴/工具调用**、**耗时**（`⏱ …`）。
2. **`idle` 态会话不再被 3791 分支销毁**：流式事件到达时会话处于 `idle`（卡片尚未发出）时，不得清空 `streamingSession` /
   `activeDurableCardLifecycle`；仅清理已发出且已终止的会话。该分支被触发时写一行 DEBUG 日志（不再静默销毁）。
3. **该分支原有的防护不回退**：卡片因连续更新失败进入 `error` 态时仍保持冻结、不在本轮重建（注释原文「error 态保持冻结，让最终 result
   走静态 sendMessage 兜底」）；`runEnded` 之后到达的迟到回调仍不得重建卡片（防僵尸「生成中」卡）。
4. **trace 链接功能彻底下线**：
   - 飞书卡片（流式路径、CardKit/legacy 路径、结构化终态卡）不再出现「查看完整运行轨迹」；
   - `buildWebTraceUrl`、`CKQCLAW_WEB_URL` 读取、`StreamingCardController.setTraceUrl`/`traceUrl`/`traceFooterLink`、
     `feedStreamEventToCard` 的 `traceUrl` 形参全部删除；
   - `CLAUDE.md` §环境变量表删除 `CKQCLAW_WEB_URL` 行；`README.md` 如有提及同步删除。
5. **耗时 footer 在删 trace 后完整保留**：`patchUsageNote` 的 `⏱ 用时 · 轮次` 文案在三条卡片路径上均不受影响
   （streaming 后端 `buildStructuredFinalCard`——原承载链接的 footer 槽位删除，耗时由 meta 行的 `⏱ 耗时` 承载；CardKit/legacy 的 `patchCard`——footer 仅承载用量备注，不再承载链接）。
6. 新增测试覆盖 1 至 5；`npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。
7. 实机复核（用户）：「测试1」群（宿主机 + 主对话）与私聊各发一条需要调用工具的问题，确认两张卡片均有思考过程、工具调用、耗时，且无 trace 链接。

## 2. 执行前核实（base `f6f74c2`）

| 项           | 结果                                                                                                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 根因分支     | `src/index.ts:3791-3813`：`if (streamingSession && !streamingSession.isActive() && !sessionErrored && !runEnded) { … streamingSession = undefined; activeDurableCardLifecycle = undefined; }`，无日志 |
| `isActive()` | `src/feishu-streaming-card.ts:2039`，仅 `streaming`/`creating` 为真；初始态 `idle`（`:1909`）为假                                                                                                     |
| 惰性创建     | `append()` 在 `idle` 态调 `beginCreation()`（`feishu-streaming-card.ts`），卡片首次写入才真正发出                                                                                                     |
| 探针数据     | 运行 1 的 48 个事件全部 `hasSession=true, state=idle`，喂卡守卫处探针 0 条输出（日志 `/tmp/ckqclaw-smoke-debug-probe.log`）                                                                           |
| 对照路径     | 对话型 Agent 路径（`src/index.ts` 约 7489-7497）无「`!isActive()` 即销毁」前置分支                                                                                                                    |
| trace 耦合点 | `feishu-streaming-card.ts:2280` 终态 patch 的 footer 即 `traceFooterLink()`；`:2319` `mergeFooterNote(note)` 把用量与 trace 合并；`:3012` 结构化终态卡 `footer: this.traceFooterLink()`               |
| 前端消费     | `web/src` 无任何 `?trace=1` 读取，链接为纯外链                                                                                                                                                        |
| 文档引用     | `CLAUDE.md:306` 环境变量表；`README.md:222`「可视化的运行轨迹」为泛述，非本功能；`docs/thesis-23-*`、`docs/审查记录.md` 为历史记录不改                                                                |
| 引入提交     | `c812578`（ISSUE-10 搬运），分支原意为「会话已终止则清理、禁止无预约重建」                                                                                                                            |

## 3. 改动范围

| 文件                              | 改动                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                    | 3791 分支改为 `shouldDiscardInactiveStreamingSession`（排除 `idle`）并写 DEBUG 日志；主对话路径正文 `append` 守卫改为 `canAppendStreamingAnswerText`（放行 `idle`，纯文本开头回合首个 `text_delta` 即建卡；对话型 Agent 路径守卫不动）；runEnded 之后的迟到回调经 `isLateStreamingCardCallback` 在 `append` 与 feeder 两个写入点前跳过；删除 `buildWebTraceUrl` 及两处调用（约 3825、7510）；`feedStreamEventToCard` 调用去掉第 5 个实参 |
| `src/stream-card-feeder.ts`       | 删除 `traceUrl` 形参与 `setTraceUrl` 调用                                                                                                                                                                                                                                                                                                                                                                                                |
| `src/feishu-streaming-card.ts`    | 删除 `traceUrl` 字段、`setTraceUrl`、`traceFooterLink`；`mergeFooterNote` 退化为仅返回用量备注（可直接内联删除）；`:2280` 终态 patch 改为传 `undefined`（无用量时不加 footer）；`:3012` `footer` 槽位删除或传 `undefined`                                                                                                                                                                                                                |
| `CLAUDE.md`                       | 删除 `CKQCLAW_WEB_URL` 行                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tests/`                          | 新增：① idle 会话在首个流式事件后仍存活并完成卡片；② error 态与 `runEnded` 防护保持；③ 卡片三路径均无「查看完整运行轨迹」且耗时文案仍在；④ 源码契约：`src/` 无 `CKQCLAW_WEB_URL`/`buildWebTraceUrl`/`setTraceUrl`                                                                                                                                                                                                                        |
| 既有测试                          | 凡断言 `feedStreamEventToCard` 第 5 参、`setTraceUrl`、trace footer 文案者同步改写。实际命中：`tests/feishu-thread-routing.test.ts`（legacy 卡 `setTraceUrl` + 链接文案）、`tests/thesis-23-compat-leftovers.test.ts`（断言 `src/index.ts` **含有** `CKQCLAW_WEB_URL`，与验收 4 直接冲突，改为 not.toContain）                                                                                                                           |
| `src/streaming-card-lifecycle.ts` | 新增纯函数 `shouldDiscardInactiveStreamingSession`、`canAppendStreamingAnswerText`、`isLateStreamingCardCallback` 与状态读取 `readStreamingSessionState`（`index.ts` 加载即执行 `main()`，无法直接单测）                                                                                                                                                                                                                                 |
| `.gatescope.json`                 | 重置：base `f6f74c2`，allow 为上表路径                                                                                                                                                                                                                                                                                                                                                                                                   |

预计 diff 约 6-8 个文件、100-150 行，不拆分。

## 4. 非目标

- **不改重试轮行为**：重试轮（`retryAttempt > 0`）仍不建流式卡、最终走静态发送（用户拍板 ③）。
- **不排查首次运行未定稿**：运行 1 在 0.5 秒内收完全部事件、45 秒后以 `closed during an unfinished input turn` 收尾并触发重放——
  另行立项（用户拍板 ④），与 NEW-04、BUG-05 同属「失败/收尾不可感知」家族。
- **不改 `isActive()` 语义**：不让 `idle` 进入 active，避免波及多卡轮转、outbox 预约等其他调用方；只在 3791 分支就地排除。
- **不动 QQ / 微信渠道的卡片实现**（QQ 复用 `StreamingSession` 接口，删除 `setTraceUrl` 形参后仅需保证类型通过）。
- **不改 Web 端**：Web 端本就不消费 trace 链接。
- **不处理 NEW-04**（Docker 不可达时静默退避、无用户提示）。

## 5. 测试设计（TDD）

| #   | 测试                                           | 断言                                                                                                                                                 |
| --- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | 主对话路径：会话 `idle`，注入首个 `text_delta` | 会话仍存在；`append` 被调用一次；`beginCreation` 进入 `creating`                                                                                     |
| T2  | 主对话路径：会话 `completed`，注入事件         | 会话被清理（原行为保持）                                                                                                                             |
| T3  | 主对话路径：会话 `error`                       | 不清理、不重建（`streamingSession` 保持同一引用）                                                                                                    |
| T4  | 主对话路径：`runEnded=true`                    | 不清理、不重建                                                                                                                                       |
| T5  | 卡片三路径完成后的 footer                      | 不含「查看完整运行轨迹」；`patchUsageNote` 后含「⏱」                                                                                                 |
| T6  | 源码契约                                       | `src/` 下无 `CKQCLAW_WEB_URL`、`buildWebTraceUrl`、`setTraceUrl`、`traceUrl`、`traceFooterLink`、`mergeFooterNote`；`CLAUDE.md` 无 `CKQCLAW_WEB_URL` |
| T7  | `feedStreamEventToCard` 4 参签名               | 既有调用方编译通过（由 `tsc` 兜底，不单测）                                                                                                          |

T1-T4 的被测逻辑当前内联于 `index.ts` 的 `runAgent` 回调（模块加载即执行 `main()`，无法直接单测）。
实现时按既有模式（ISSUE-03 的 `stream-card-feeder.ts`、`streaming-card-lifecycle.ts`）把「会话清理判定」抽成纯函数
（如 `shouldDiscardInactiveStreamingSession(session, { sessionErrored, runEnded })`）放入 `src/streaming-card-lifecycle.ts`，再单测。

## 6. 风险

| 风险                                                                     | 缓解                                                                                                                                                   |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 排除 `idle` 后，真正该清理的「未发出」会话（如预约后从未写入）是否残留   | 预约回滚由 `rollbackIdleCardReservation` 另行处理，不依赖本分支；T2/T4 保证已终止态仍清理                                                              |
| 删除 `setTraceUrl` 后 QQ 路径类型不兼容                                  | `StreamingSession` 接口（`im-channel.ts`）不含 `setTraceUrl`，`feedStreamEventToCard` 用 `instanceof StreamingCardController` 守卫，删除后仅少一个分支 |
| `:2280` 终态 patch 改传 `undefined` 后，CardKit 路径可能多发一次空 patch | 实现时确认 `patchCard` 对 `undefined` footer 的处理；若原行为是「有 trace 才 patch」，改为「无用量则跳过」                                             |
| 实机复核依赖飞书                                                         | 完成条件 7 由用户执行；未实机前交付中明示「待实机验收」                                                                                                |

## 7. 交付

按 `AGENTS.md` 完整档：两轮独立审查 → `npm run verify` + check-scope → 单次提交
（`fix: 流式卡片 - 主对话路径 idle 会话不再被清理，下线 trace 链接`）→ 交付四门禁证据。push 与合入由用户发起。
