# BUG-05 回合收尾看门狗 实施计划

> 来源：根目录 `smoke-test-bugs.md` BUG-05「根因 3」与统一复测「未覆盖」项（2026-11-30 冒烟）。
> 基线：`6110d54`（分支 `claude/smoke-20261130-fixes` 开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（3,287 通过）。
> 版本：v1.1（2026-11-30，按两轮独立审查补设计与测试，见 §8）。
> 合入：main `27f58b8`（`--no-ff`，随 `claude/smoke-20261130-fixes` 一并合入，无冲突，合并树与分支树一致；合并树 `npm run verify` 6/6（397 文件 3,275 通过 / 23 跳过）、check-scope 19 路径）；未推送。
> 用户拍板（2026-11-30）：看门狗放 runner 侧、触发后用最终消息补发结果；阈值 15 秒；写死常量，不做配置项。

## 1. 目标与完成条件

冒烟中两次回合（6d1efe12 15:11:55、fef1ce56 15:14:19）Pi 已写出最终 assistant 消息（`stop`，无工具调用），但 31 秒、42 秒内都没有 `agent_end`，runner 不发布结果，用户看不到回复，直到宿主关闭 runner。原因尚未查明（诊断日志见 `6110d54`）。本任务让这类回合在等待一段时间后仍然把已写完的回复交给用户。

完成条件：

1. Pi 最终 assistant 消息以 `stopReason=stop` 结束后，若 15 秒内既没有回合结果、也没有新的 Pi 事件，runner 用该消息正文发布 `success` 结果（`finalizationReason=completed`），并写一行 stderr 警告说明是看门狗补发。
2. 补发后中止该次 Pi 查询并结束本次尝试，runner 回到等待下一条输入；中止后 5 秒内 `prompt()` 仍不返回也不阻塞（不无限等待）。
3. 以下情况不触发：结果按时到达；最终消息 `stopReason` 为 `toolUse`、`error`、`aborted`、`length`；结束消息后又出现任何 Pi 事件（新消息、工具、增量、结果）。
4. 补发后若 Pi 迟到的 `agent_end` 仍到达，不产生第二个终态输出。
5. 新增测试覆盖 1 至 4；`npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。

## 2. 执行前核实（base `6110d54`）

| 项           | 结果                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| 结果发布入口 | `container/agent-runner/src/runtime/pi/pi-runner.ts` `publishResult`，`completionPublished` 保证每回合只发一次终态   |
| 消息边界事件 | `pi-session.ts` `mapPiEvent` 把 assistant `message_end` 映射为 `message_boundary stop`，当前不带 `stopReason` 与正文 |
| 边界事件下游 | `pi-runner.ts` `toStreamEvent` 只取 `boundary` 字段生成 `raw_sdk_event`；新增字段不会进入宿主流事件                  |
| 轮询循环     | `runPiQueryAttempt` 每 25ms 一轮，可在循环内计时                                                                     |
| 现场证据     | 两次停顿的 runner 日志末尾均为 `text_delta` → `message_stop` → 宿主 `closed`，之间无 `usage`/`success`               |

## 3. 设计决定

- `RuntimeEvent` 的 `message_boundary` 增加可选 `stopReason`、`text`（仅 `stop` 边界填写），供 runner 判断；不改 `StreamEvent` 与宿主契约。
- 看门狗状态放在 `runPiQueryAttempt` 内：收到 `stopReason=stop` 的结束边界时记录候选（正文、时间）；之后除 `status` 以外的运行时事件清除候选。
- 阈值常量 `FINAL_MESSAGE_STALL_MS = 15_000`；`PiQueryRunOptions` 增加可选 `finalMessageStallMs` 仅供测试缩短，生产不传。
- 补发的结果不带 usage（Pi 未给出回合汇总）；已知限制，见 §7。
- 补发后 `session.abort()`，并与 `prompt()` 一起至多等待 5 秒（`STALLED_PROMPT_SETTLE_MS`；Pi 的 `abort()` 会等待空闲，停顿的回合可能永远到不了空闲），随后照常 `dispose()`。测试另可注入 `stalledPromptSettleMs`。
- `status`（Pi `queue_update`，即用户在停顿期间追发消息）不清除候选。
- 看门狗触发后，迟到的回合结果一律丢弃，不再发布（否则会用旧回复完成并确认下一条排队消息）。

## 4. 改动范围

- `container/agent-runner/src/runtime/types.ts`
- `container/agent-runner/src/runtime/pi/pi-session.ts`
- `container/agent-runner/src/runtime/pi/pi-runner.ts`
- `tests/pi-finalize-watchdog.test.ts`（新增）
- `docs/bug-05-finalize-watchdog-plan.md`、`docs/审查记录.md`、`.gatescope.json`

## 5. 非目标

- 不查找、不修复 Pi 在最终消息后不发 `agent_end` 的根因（依赖诊断日志复现）。
- 不做宿主侧看门狗，不改 `CONTAINER_TIMEOUT`/`IDLE_TIMEOUT`。
- 不新增系统设置或环境变量。
- 不处理带工具调用、出错或被中断的停顿。

## 6. 测试计划

`tests/pi-finalize-watchdog.test.ts`，用假 `RuntimeSession` 驱动 `runPiQueryAttempt`，阈值传 100ms：

1. 最终消息后停顿 → 恰好一个 `success`，正文为最终消息，记录警告，调用了 `abort()`，尝试在有限时间内返回（即使 `prompt()` 永不返回）。
2. 结果按时到达 → 只有真实结果（带 usage），无警告。
3. `toolUse` 结束后长时间执行工具 → 不触发。
4. `error` 结束 → 不触发。
5. 结束后又出现新消息开始 → 候选清除，不触发。
6. 补发后迟到的结果 → 不产生第二个终态。
7. `mapPiEvent`：assistant `message_end` 的结束边界携带 `stopReason` 与正文。

## 7. 风险

- 若 Pi 在最终消息后合法地长时间无事件且之后还会继续（目前未见此路径），看门狗会提前结束该回合；15 秒阈值远大于正常的毫秒级间隔。
- 补发结果缺 usage；看门狗触发后迟到的 `agent_end` 被丢弃，其 usage 也不入账。

## 8. 审查处置（v1.1）

两轮独立审查（规格符合性、代码质量）均为「不通过」，问题与处置：

- 有排队追问时，迟到结果会以旧回复完成并确认下一条消息（规格 Major、质量 Critical）→ 看门狗触发后不再发布迟到结果；补测试（排队追问 + 迟到结果，追问保留在 `pipedMessagesDuringQuery`）。
- `await session.abort()` 无兜底，Pi 等待空闲时看门狗自身卡死（质量 Critical）→ abort 与 prompt 一起限时等待并清理计时器；补「abort 永不返回」测试。
- 用户在停顿期间追发消息产生的 `status` 事件会清除候选，使看门狗失效（质量 Major）→ `status` 不清除；补测试。
- 测试依赖真实时间、阈值与间隔过近（质量 Minor）→ 阈值改 300ms、settle 可注入 300ms，去掉 5 秒真实等待。
- 「只有真实结果（带 usage）」未断言 usage（规格 Minor）→ 补断言。
- 警告行无级别标记（规格 Minor）→ 日志以 `WARNING` 开头（仍走 runner stderr）。
- 未逐一测试 `aborted`、`length` 等不触发情形（规格 Minor）→ 不补：候选只在 `stopReason === 'stop'` 时设置，其余均同一分支，`toolUse`、`error` 已覆盖。
- `.gatescope.json` 列入冒烟遗留未跟踪文件（规格 Minor）→ 保留，`task` 已说明非本任务改动。

复核（只看修复提交 `fd7d5eb`）：通过（Critical 0 / Major 0 / Minor 3）。

- 「有运行中子代理时不触发」缺乏依据（pi-subagents 0.22.0 在 `agent_end`/`agent_settled` 之后经 outbox 补送结果，不拖住主回合），且排队中被中止的子代理不发完成事件会让看门狗永久失效 → 撤销该规则及其测试。
- §3 中「任何运行时事件清除候选」与「`status` 不清除」矛盾 → 已改为「除 `status` 以外」。
