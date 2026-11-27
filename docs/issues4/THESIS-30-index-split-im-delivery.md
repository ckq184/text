# THESIS-30 index.ts 拆分（三）：IM 投递与指示器

| 字段          | 值                                                                         |
| ------------- | -------------------------------------------------------------------------- |
| 状态          | 已完成                                                                     |
| 领取人 / 分支 | `claude/thesis-30-index-split-im-delivery` / `.claude/worktrees/thesis-30` |
| 优先级        | P2                                                                         |
| 类型          | 结构重构（搬代码，不改行为）                                               |
| 依赖          | THESIS-29                                                                  |
| 阻塞          | 31                                                                         |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 30 行                            |
| 预计改动路径  | `src/index.ts`、`src/im-delivery/**`（新建）、`tests/**`                   |
| 需用户决策    | 否                                                                         |
| 来源          | 方案 P7、§7.2                                                              |

## 目标

把 IM 出站投递、输入中/处理中指示器与周期性流式缓冲搬出 `src/index.ts`，约 1,200 行。

## 范围（`248c7cb`，按符号定位）

- 投递：outbox 作用域、`deliverScopedChannelOutput`（:1971）、`sendImWithRetry`（:2120）、系统通知、主动发送回退、任务图片与文件发送（约 :1794–2726）。调查结论：这一簇只依赖 `imManager`，耦合最低。
- 指示器：typing 与处理中指示（约 :3940–4076）。
- 周期性流式缓冲（约 :8490–8635，无模块状态依赖）。

建议目录：`src/im-delivery/`，按投递、通知、指示器、流式缓冲分文件。

## 约束

同 [THESIS-29 的拆分包通用约束](THESIS-29-index-split-im-commands.md#约束拆分包通用)。本簇相关的读源码测试有 `tests/reply-delivery-host-contract.test.ts`、`tests/channel-side-effect-ack-contract.test.ts` 等，执行时用 `git grep -l "src/index.ts" -- tests` 逐个核对。

## 实现步骤

1. 基线全量测试通过。
2. 搬代码、调整 import、改契约测试的读取路径。
3. 交付记录给出 `src/index.ts` 改前改后行数。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：IM 里发消息，机器人回复（含流式卡片）；Agent 发送一张图片和一个文件到 IM；运行一次会给 IM 发通知的定时任务。

## 风险与回滚

- 回滚：`git revert <提交号>`。

## 交付记录

- 提交：立项 `8a74162`、实现 `1b76703`、审查处置 `089e894`、交付 `c92cc60`、合入 `3df16f1`（`--no-ff`，含 THESIS-29 基座；未推送）；分支 `claude/thesis-30-index-split-im-delivery`，工作树 `.claude/worktrees/thesis-30`。
- 依赖说明：THESIS-29 交付提交 `83731f6` 尚未合入 main，本分支堆叠其上；本次合入随 THESIS-30 一并进入 main。
- 搬运：31 个函数 + 11 个状态/类型符号搬入 `src/im-delivery/{host,outbox,send,notices,attachments,indicators,streaming-buffer}.ts`（1,189 行）；`src/index.ts` 12,765 → 11,718（−1,047）。生产 8 路径 +1,237 / −1,096（净 +141）；测试 5 路径 +287 / −17（净 +270）。
- 接线：`ImDeliveryHost` 只注入 `removeImGroupRecord` 与 `sendMessageWithOutcome`，index 在 `main()` 前调用一次；失败计数移入 send 模块，index 三处复位改为 `clearImSendFailureCount(jid)`；新模块无反向 import。
- 契约测试：新增 `tests/thesis-30-im-delivery-split.test.ts` 6 用例；`tests/processing-indicator-host-contract.test.ts`、`tests/warm-channel-outbox-scope-correlation.test.ts`、`tests/container-image-unavailable-wiring.test.ts`、`tests/workspace-interaction-runtime.test.ts` 只改读取路径，断言内容未删改。
- 验证：`npm run verify` 6/6 全绿（382 文件 3,186 通过 / 23 跳过）；`node scripts/check-scope.mjs` 17 路径通过；`docs:check` 172 个 Markdown 通过。
- 合入：main `3df16f1`（`--no-ff`，解决 `.gatescope.json` 与审查记录冲突；合并树 `npm run verify` 6/6 全绿（383 文件 3,193 通过 / 23 跳过，38.4s）、`check-scope` 36 路径、`docs:check` 173 个 Markdown；未推送）。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 3）、代码质量通过（Critical 0 / Major 0 / Minor 6）、修复复核通过（Critical 0 / Major 0）；详见 `docs/审查记录.md` 与 plan §9。
- 偏差：`sendSystemMessage` 随“系统通知”一簇同搬；`deliverScopedChannelOutput` 搬出后 index 无直接调用，故不 import；失败计数常量与 Map 并入 send 模块常量区（取值不变）；`streaming-buffer.ts` 补显式 `crypto` import。
- 人工冒烟（待用户）：IM 发消息与流式卡片回复；Agent 发送一张图片和一个文件到 IM；运行一次会给 IM 发通知的定时任务。
