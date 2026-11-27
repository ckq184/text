# THESIS-30 index.ts 拆分（三）：IM 投递与指示器实施计划

> 来源：[THESIS-30](issues4/THESIS-30-index-split-im-delivery.md)、[personal-slim 方案 P7、§7.2](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-29 已完成（交付提交 `83731f6`，尚未合入 main；本分支堆叠于该提交）。THESIS-19 至 37 中其余会改 `src/index.ts` 的包均已合入 main。
> 基线：`83731f6`（开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（45.4s）；`npm run test` 381 文件 3,180 通过 / 23 跳过。
> 分支 / 工作树：`claude/thesis-30-index-split-im-delivery` / `.claude/worktrees/thesis-30`。
> 版本：v1.1（2026-11-27，交付：补规模、执行偏差、审查处置与交付记录）。

## 1. 目标与完成条件

把 IM 出站投递、系统通知与主动回退、任务图片/文件发送、typing 与处理中指示器、周期性流式缓冲从 `src/index.ts` 搬到 `src/im-delivery/**`，只搬代码，不改行为。

完成条件：

1. 下列 31 个函数及 11 个符号从 `src/index.ts` 移除，改由 `src/im-delivery/**` 定义（按模块见 D1）：
   - 投递：`bindChannelOutboxScope`、`channelOutboxRefForInput`、`deliverScopedChannelOutput`、`retryImOperation`、`sendImWithRetry`；
   - 系统通知与主动回退：`deliverChannelManualReconciliationNotice`、`deliverIndependentChannelSystemNotice`、`resolveSystemNoticeRoute`、`deliverProactiveTailInterruptionNotice`、`deliverContainerImageUnavailableNotice`、`deliverProactiveFinalFallback`、`resolveDurableChannelRoute`、`sendSystemMessage`；
   - 附件：`sendTaskImageWithRetry`、`sendTaskFileWithRetry`；
   - 指示器：`setTyping`、`clearStandaloneProcessingIndicator`、`clearStandaloneProcessingIndicatorsForMessages`、`trackProcessingIndicator`、`untrackProcessingIndicator`、`trackTypingIndicator`、`untrackTypingIndicator`、`clearTrackedTypingIndicator`、`clearTrackedProcessingIndicators`；
   - 流式缓冲：`flushStreamingBuffer`、`recoverStreamingBuffer`、`cleanStreamingBufferDir`、`startStreamingBuffer`、`stopStreamingBuffer`、`encodeJidForFilename`、`decodeJidFromFilename`；
   - 状态与类型：`ChannelOutboxDeliveryRef`、`IM_SEND_MAX_RETRIES`、`IM_SEND_RETRY_DELAY_MS`、`imSendFailCounts`、`IM_SEND_FAIL_THRESHOLD`、`trackedProcessingIndicators`、`trackedTypingIndicators`、`STREAMING_BUFFER_DIR`、`STREAMING_BUFFER_INTERVAL_MS`、`streamingBufferInterval`、`CHANNEL_MANUAL_RECONCILIATION_NOTICE`。
2. 被搬函数体、日志文案、错误码、重试参数逐字不变；仅依赖注入带来的 host 调用、import 组织与失败计数读写方式发生变化。
3. 新模块不反向 import `src/index.ts`；`sendImWithRetry` 的自动清理动作与 `deliverProactiveFinalFallback` 的 Web 投影经 `src/im-delivery/host.ts` 注入。
4. 读源码文本的契约测试改读新文件，断言内容不变；新增结构契约测试锁定拆分边界、模块归属与接线。
5. `src/index.ts` 顶部职责导览同步新路径。
6. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`docs:check` 通过。
7. **人工冒烟（用户）**：IM 里发消息，机器人回复（含流式卡片）；Agent 发送一张图片和一个文件到 IM；运行一次会给 IM 发通知的定时任务。

## 2. 执行前核实（base `83731f6`）

| 项                     | 核实结果                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 基线门禁               | `npm run verify` 6/6 全绿，45.4s；`npm run test` 381 文件 3,180 通过 / 23 跳过，18.78s                                                                                                                                                                                                                                                                                                                                                                              |
| 投递簇位置             | `src/index.ts:1735-2490`：outbox 作用域、`deliverScopedChannelOutput`、`retryImOperation`、`sendImWithRetry`、系统通知、主动回退、任务图片/文件发送，约 756 行；issue 的 `248c7cb` 行号已漂移，按符号定位                                                                                                                                                                                                                                                           |
| 系统消息               | `sendSystemMessage` 在 `src/index.ts:2585-2607`，被本簇通知与 index 内 8 处错误/上下文提示共用，随系统通知迁出                                                                                                                                                                                                                                                                                                                                                      |
| 指示器簇位置           | `src/index.ts:2663-2798`：`setTyping`、独立/批量清除与两张跟踪表，136 行                                                                                                                                                                                                                                                                                                                                                                                            |
| 流式缓冲位置           | `src/index.ts:7089-7231`：周期性落盘/恢复/清理/启停与 5s 定时器，143 行；`saveInterruptedStreamingMessages`（:7044）留在 index，只引用迁出的 `cleanStreamingBufferDir`                                                                                                                                                                                                                                                                                              |
| 宿主动作依赖           | 2 项：`sendImWithRetry` 达阈值时调用 `removeImGroupRecord`（:1382，导出给 Web/路由依赖）；`deliverProactiveFinalFallback` 调 `sendMessageWithOutcome`（:6945，回复主路径，THESIS-31 之前不搬）                                                                                                                                                                                                                                                                      |
| 失败计数依赖           | `imSendFailCounts`/`IM_SEND_FAIL_THRESHOLD` 只被 `sendImWithRetry` 与本簇外的 `imCommandRuntime.resetImFailureCounters`、`unbindImGroup`、`removeImGroupRecord` 删除；迁移后由 send 模块导出 `clearImSendFailureCount` 供三处复位                                                                                                                                                                                                                                   |
| 其余依赖               | 均为领域模块：`activeChannelOutboxScopes`、`ChannelTurnRuntime`、`activeChannelOutboxScopes`、channel-outbox 投递/作用域、`imManager`、`getActiveStreamingTexts`、db 写入与 broadcast 等，可直接 import                                                                                                                                                                                                                                                             |
| 读源码文本测试         | 被搬定义相关 4 处：`tests/processing-indicator-host-contract.test.ts`（`clearStandalone`/`setTyping` 切片）、`tests/warm-channel-outbox-scope-correlation.test.ts`（`bindChannelOutboxScope`、`deliverScopedChannelOutput` 切片）、`tests/container-image-unavailable-wiring.test.ts`（镜像不可用/主动尾部通知 helper 切片）、`tests/workspace-interaction-runtime.test.ts`（主动尾部通知 helper 切片）；其余 `src/index.ts` 读取均为宿主调用流，定义迁出后不受影响 |
| `no-duplicate-helpers` | 钉死的 helper 均不在本簇；`tests/ipc-type-bidirectional-contract.test.ts` 与 `tests/result-file-prefixes-consistency.test.ts` 的 index 扫描不涉及本簇定义                                                                                                                                                                                                                                                                                                           |
| 基线未用局部           | `npx tsc --noEmit --noUnusedLocals` 为基线 9 条，全部在 `feishu.ts`、`qq-streaming-card.ts`、`routes/agent-profiles.ts`、`wechat-poller.ts`；`src/index.ts` 为 0                                                                                                                                                                                                                                                                                                    |

## 3. 设计决定

**D1 文件切分（`src/im-delivery/`）。**

| 文件                  | 内容                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `host.ts`             | `ImDeliveryHost`（`removeImGroupRecord`、`sendMessageWithOutcome` 的窄接口）与 `setImDeliveryHost` / `getImDeliveryHost`；沿用仓库 `setWebDeps` 的模块级注入模式   |
| `outbox.ts`           | `ChannelOutboxDeliveryRef`、`bindChannelOutboxScope`、`channelOutboxRefForInput`、`deliverScopedChannelOutput`                                                     |
| `send.ts`             | `IM_SEND_*` 常量、`retryImOperation`、`imSendFailCounts`、`IM_SEND_FAIL_THRESHOLD`、`sendImWithRetry`、`clearImSendFailureCount`                                   |
| `notices.ts`          | `CHANNEL_MANUAL_RECONCILIATION_NOTICE`、`sendSystemMessage`、手工对账/独立系统通知、通知路由、主动尾部中断、镜像不可用、主动最终回退、`resolveDurableChannelRoute` |
| `attachments.ts`      | `sendTaskImageWithRetry`、`sendTaskFileWithRetry`                                                                                                                  |
| `indicators.ts`       | `setTyping`、独立/批量清除、处理中/typing 跟踪表与 6 个 track/untrack/clear 函数                                                                                   |
| `streaming-buffer.ts` | `STREAMING_BUFFER_*`、`streamingBufferInterval`、JID 编解码、flush/recover/clean/start/stop                                                                        |

**D2 宿主动作注入。** 新模块不 import `src/index.ts`。`host.ts` 暴露最小注入面：

```ts
interface ImDeliveryHost {
  removeImGroupRecord(jid: string, reason: string): void;
  sendMessageWithOutcome(
    jid: string,
    text: string,
    options: { sendToIM?: boolean; messageId?: string; messageMeta?: ... },
  ): Promise<{ targetDelivered: boolean }>;
}
```

`src/index.ts` 在 `sendMessageWithOutcome` 定义之后调用一次 `setImDeliveryHost({ removeImGroupRecord, sendMessageWithOutcome })`。`send.ts` 在原 auto-unbind 分支经 `getImDeliveryHost().removeImGroupRecord(...)` 调用，`notices.ts` 的主动回退经 `getImDeliveryHost().sendMessageWithOutcome(...)` 调用；抛错语义与外层 try/catch 保持原样。

**D3 失败计数迁移。** `imSendFailCounts` 与阈值移入 `send.ts`；index 内三处 `imSendFailCounts.delete(jid)`（`resetImFailureCounters`、`unbindImGroup`、`removeImGroupRecord`）改为 `clearImSendFailureCount(jid)`，`imHealthCheckFailCounts` 仍留 index。计数键、阈值、清理时机不变。

**D4 流式缓冲边界。** 只搬 `7089-7231` 的周期性缓冲与启停；`saveInterruptedStreamingMessages` 留在 index（关停路径，THESIS-31 范围），改为 import `cleanStreamingBufferDir`。`getActiveStreamingTexts` 直接 import `src/web.ts`（无循环依赖）。

**D5 契约测试改读新路径。** 四处源码断言按新文件重接，断言内容逐字保留：

- `tests/processing-indicator-host-contract.test.ts`：`if (ackCleared) untrackProcessingIndicator(...)` 与 `setTyping(..., false, exactInputId)` 负向断言改读 `src/im-delivery/indicators.ts`；index 仍保留 seed/warm/ledger 接线断言。
- `tests/warm-channel-outbox-scope-correlation.test.ts`：`bindChannelOutboxScope` 签名/默认值、`deliverScopedChannelOutput` 抑制分支改读 `src/im-delivery/outbox.ts`；宿主 admission 切片仍读 index。
- `tests/container-image-unavailable-wiring.test.ts`：`deliverContainerImageUnavailableNotice`、`deliverProactiveTailInterruptionNotice` helper 切片改读 `src/im-delivery/notices.ts`；镜像不可用分支仍在 index。
- `tests/workspace-interaction-runtime.test.ts`：主动尾部通知 helper 切片改读 `src/im-delivery/notices.ts`；index 的调用点断言不变。

**D6 新增结构契约。** `tests/thesis-30-im-delivery-split.test.ts`（先写，红）：

1. `src/index.ts` 不再定义 31 个函数，也不再声明 11 个状态/类型符号；
2. D1 的文件→函数/符号映射成立；
3. `src/im-delivery/**` 不出现 `from '../index`；
4. index 从 6 个新模块 import 对应符号，且不含 `imSendFailCounts`；
5. `setImDeliveryHost({ ... removeImGroupRecord, ... sendMessageWithOutcome ... })` 已接线；
6. index 的 `imSendFailCounts.delete` 三处已改为 `clearImSendFailureCount`。

**D7 文档同步。** `src/index.ts` 顶部导览把"渠道输出口"标为已迁至 `src/im-delivery/**`；`CLAUDE.md` 无本簇路径描述，不需要改。

## 4. 改动范围

| 文件                                                  | 改动                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| `src/index.ts`                                        | 删迁出簇约 1,057 行；新增 7 个 import、host 接线、3 处计数复位 |
| `src/im-delivery/host.ts`                             | 新建：注入接口与 setter/getter                                 |
| `src/im-delivery/outbox.ts`                           | 新建：outbox 作用域与 durable 投递                             |
| `src/im-delivery/send.ts`                             | 新建：重试发送与失败计数                                       |
| `src/im-delivery/notices.ts`                          | 新建：系统通知、主动回退与通知路由                             |
| `src/im-delivery/attachments.ts`                      | 新建：任务图片/文件发送                                        |
| `src/im-delivery/indicators.ts`                       | 新建：typing/处理中指示器                                      |
| `src/im-delivery/streaming-buffer.ts`                 | 新建：周期性流式缓冲                                           |
| `tests/thesis-30-im-delivery-split.test.ts`           | 新建：结构契约                                                 |
| `tests/processing-indicator-host-contract.test.ts`    | 切片改读新文件（D5）                                           |
| `tests/warm-channel-outbox-scope-correlation.test.ts` | 切片改读新文件（D5）                                           |
| `tests/container-image-unavailable-wiring.test.ts`    | helper 切片改读新文件（D5）                                    |
| `tests/workspace-interaction-runtime.test.ts`         | helper 切片改读新文件（D5）                                    |
| `docs/thesis-30-index-split-im-delivery-plan.md`      | 本文件                                                         |
| `docs/issues4/THESIS-30-index-split-im-delivery.md`   | 状态、领取人与交付记录                                         |
| `docs/issues4/README.md`                              | 索引表状态                                                     |
| `docs/审查记录.md`                                    | 审查与复核记录（交付时）                                       |
| `.gatescope.json`                                     | 本任务范围声明                                                 |

## 5. 非目标

- 不改任何投递/通知/指示器行为、日志文案、错误码、重试参数、系统消息 ID 与去重键。
- 不搬 `saveInterruptedStreamingMessages`、`sendMessageWithOutcome`、`removeImGroupRecord`、群绑定/路由主流程、连接回调与渠道重载（THESIS-31）。
- 不搬任务 IPC 结算（`settleAndRecordTaskIpcDeliveries` 等）、游标 helper、会话清理。
- 不重命名 db/host-state 访问器，不引入新依赖，不改 DB schema 与对外 API。
- 不清理既有未用局部（基线 9 条，均在本包外）。

## 6. 实现步骤（TDD）

1. **Red**：新增 `tests/thesis-30-im-delivery-split.test.ts`，此时 `src/im-delivery/**` 不存在、index 仍定义全部符号，用例失败。
2. **Green**：按 D1 建目录并搬运；`host.ts` 接线；index 改 import；三处计数复位改 `clearImSendFailureCount`。
3. **契约测试重接**：按 D5 改四处源码断言读取路径，保留断言原文。
4. **import 清理**：用 fresh `npx tsc --noEmit --noUnusedLocals` 对比基线，只删本包搬空造成的 `src/index.ts` 未用 import。
5. **文档与门禁**：同步 index 导览；`npm run verify` + `node scripts/check-scope.mjs`。
6. **审查**：按 AGENTS.md 完整档，两轮独立会话（规格符合性 / 代码质量）+ 修复复核，结论追加 `docs/审查记录.md`。

## 7. 风险与回滚

- **注入面漏项**：函数体内残留 index 局部名会直接 typecheck 失败（新模块没有这些名字），由 `ImDeliveryHost` 或领域模块 import 兜住。
- **初始化顺序**：`setImDeliveryHost` 在模块加载期、`main()` 之前执行；`sendImWithRetry`/`deliverProactiveFinalFallback` 只在运行期调用，getter 未配置时抛错会被原 try/catch 记录。
- **循环依赖**：`streaming-buffer.ts → web.ts`、`notices.ts → host.ts` 均无反向 import；`src/im-delivery/**` 反向 import 由结构契约钉死。
- **契约测试误改**：只改读取路径与切片跨文件边界，不断言内容。
- 回滚：`git revert <提交号>`；立项回滚点 `83731f6`。

## 8. 交付记录

- 分支 / 工作树：`claude/thesis-30-index-split-im-delivery` / `.claude/worktrees/thesis-30`。提交：立项 `8a74162`、实现 `1b76703`、审查处置 `089e894`、交付 `c92cc60`、合入 `3df16f1`（`--no-ff`，含 THESIS-29 基座）。
- 搬运范围：31 个函数 + 11 个状态/类型符号，按 D1 分入 `src/im-delivery/{host,outbox,send,notices,attachments,indicators,streaming-buffer}.ts`（1,189 行）。逐行比对：除 `export`、`getImDeliveryHost().` 前缀与两处 Prettier 签名换行外，函数体、注释、日志文案、错误码、重试参数、系统消息键与基线逐字一致。
- 依赖接线：`ImDeliveryHost` 只含 `removeImGroupRecord` 与 `sendMessageWithOutcome`，index 在 `sendMessageWithOutcome` 定义后、`main()` 前调用一次 `setImDeliveryHost`；新模块无反向 import。`imSendFailCounts` 移入 send 模块，index 三处复位改为 `clearImSendFailureCount(jid)`，`imHealthCheckFailCounts` 原地保留。
- 行数：`src/index.ts` 13,897（THESIS-29 前）→ 12,765（本包基线）→ 11,718（−1,047）。生产 8 路径 +1,237 / −1,096（净 +141）；测试 5 路径 +287 / −17（净 +270）；文档与声明 4 路径。
- 测试：新增 `tests/thesis-30-im-delivery-split.test.ts` 6 用例（42 个被搬符号在 index 缺席、模块映射、无反向 import、import 面与 host 接线、三处复位按函数切片、导览）；4 个既有源码测试仅改读取路径，断言未删改，另将 `setTyping` 负向扫描面扩到新模块。
- 门禁（交付前）：`npm run verify` 6/6 全绿（382 文件 3,186 通过 / 23 跳过）；`node scripts/check-scope.mjs` 17 路径通过；`docs:check` 172 个 Markdown 通过；`tsc --noEmit --noUnusedLocals` 仍为基线 9 条（均在 `src/im-delivery/**` 与 `src/index.ts` 之外）。
- 合入：main `3df16f1`（`--no-ff`，无代码冲突；`.gatescope.json` 按合并树重声明为 base `8beee34` 的双包范围，审查记录保留 32/29/30 三节）；合并树 `npm run verify` 6/6 全绿（383 文件 3,193 通过 / 23 跳过，38.4s）、`check-scope` 36 路径、`docs:check` 173 个 Markdown；未推送。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 3）、代码质量通过（Critical 0 / Major 0 / Minor 6）、修复复核通过（Critical 0 / Major 0）。处置见 §9 与 `docs/审查记录.md`。
- 未实机验收：待用户冒烟——IM 发消息与流式卡片回复、Agent 发图片/文件到 IM、运行一次会发 IM 通知的定时任务。

## 9. 执行偏差与审查处置

- **`sendSystemMessage` 同搬**：issue 与 plan 符号清单把它列入“系统通知”一簇（原 :2585，紧邻投递簇），搬入 `notices.ts`；index 的 8 处系统消息调用改为 import。
- **`deliverScopedChannelOutput` 无 index import**：搬出后 index 不再直接调用（只由 `send.ts` 与 `attachments.ts` 使用），因此 index 只 import `bindChannelOutboxScope`、`channelOutboxRefForInput` 与类型；结构契约不要求未使用的 import。
- **常量位置调整**：`IM_SEND_FAIL_THRESHOLD` 与 `imSendFailCounts` 从 index 的失败计数区并入 `send.ts` 的重试常量区，并按 `IM_SEND_MAX_RETRIES`/`IM_SEND_RETRY_DELAY_MS` 相邻放置；取值不变。
- **显式 crypto import**：`streaming-buffer.ts` 的 `recoverStreamingBuffer` 使用 `crypto.randomUUID()`，迁移时补 `import crypto from 'crypto'`，消除对 Node 全局 WebCrypto 的隐式依赖。
- **审查处置**：规格 3 条 Minor（签名格式、未用导出、复位断言偏脆）与质量 6 条 Minor 中，5 条在 `089e894` 处置（crypto import、主动尾部通知切片收紧、复位按函数切片、结构契约剥注释、反向 import 覆盖 `.ts`/`.mjs`/任意字符串）；未用导出与“复位断言恰好 3 处”属卫生/故意钉边界，未改。
- **复核新增 1 条可选 Minor**：反向 import 正则未覆盖反引号模板字面量（当前模块无此写法，风险可忽略），登记延后。
- **依赖状态**：THESIS-29 交付提交 `83731f6` 尚未合入 main，本分支堆叠其上；29 合入后需 rebase（预期 `.gatescope.json`、`docs/issues4/README.md`、`docs/审查记录.md` 有簿记冲突）。
- 人工冒烟待用户执行。
