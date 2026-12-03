# SLIM-11a 外移飞书卡片共享 helper

## 1. 目标

把 `src/feishu-streaming-card.ts` 中由 `StreamingCardController`、`CardKitBackend`、
`StreamingModeBackend`、`MultiCardManager` 共用的卡片内容构建 helper、CardKit
协议 helper、常量与类型，逐字搬到新模块 `src/feishu-card-shared.ts`。行为、文案、
卡片 JSON、协议调用、日志、错误码处理零变化；测试零改动。三个类、控制器、
reconcile、消息 ID 映射与 session 注册表继续留在原文件（11b 再搬类）。

## 2. 基线

- 仓库：`text-repo`
- 基线提交：`385952322c6eda71d59965fe16ea81126a59d08b`（SLIM-10b 合入点）
- 分支：`claude/slim-11a-card-shared`（worktree
  `.claude/worktrees/slim-11a`）
- 基线门禁：`npm run verify` 6/6，404 文件 / 3,331 通过 / 23 跳过
- 基线行数：`src/feishu-streaming-card.ts` 3,424 行

## 3. 搬运符号清单（按符号定位，不按行号）

### 3.1 新模块 `export`（原文件 controller / 三个类仍要用）

| 符号                          | 基线行 | 类别                  |
| ----------------------------- | ------ | --------------------- |
| `replyInteractiveCard`        | 147    | 协议                  |
| `quickHash`                   | 880    | 协议                  |
| `CardKitRejectedError`        | 884    | 协议错误              |
| `assertCardKitAcknowledged`   | 896    | 协议错误              |
| `cardMutationUuid`            | 911    | 协议                  |
| `collectElementContentHashes` | 920    | 协议                  |
| `splitCodeBlockSafe`          | 246    | 内容构建              |
| `findCodeBlockRanges`         | 194    | 内容构建              |
| `byteLen`                     | 310    | 内容构建              |
| `extractTitleAndBody`         | 312    | 内容构建              |
| `buildCardContent`            | 352    | 内容构建              |
| `limitStreamingContent`       | 414    | 内容构建              |
| `buildAuxiliaryElements`      | 476    | 内容构建              |
| `buildStreamingCard`          | 614    | 卡片构建              |
| `buildSchema2Card`            | 699    | 卡片构建              |
| `CARD_MD_LIMIT`               | 290    | 常量                  |
| `CARD_SIZE_LIMIT`             | 291    | 常量                  |
| `FREEZE_SLICE_BYTES`          | 308    | 常量                  |
| `STREAMING_CONFIG`            | 399    | 常量                  |
| `STREAMING_PLACEHOLDER`       | 412    | 常量                  |
| `MAX_THINKING_CHARS`          | 456    | 常量（偏差，见 §3.4） |
| `ToolCallState`               | 428    | 类型                  |
| `TaskRunState`                | 439    | 类型                  |
| `ToolCallMeta`                | 449    | 类型                  |
| `AuxiliaryState`              | 463    | 类型                  |

### 3.2 新模块内部（不 export）

| 符号                                                                | 基线行          |
| ------------------------------------------------------------------- | --------------- |
| `feishuErrorCode` / `isReplyInThreadUnsupported`                    | 115 / 136       |
| `CodeBlockRange` / `findContainingBlock`                            | 185 / 232       |
| `CardContentResult`                                                 | 342             |
| `INTERRUPT_BUTTON_V2`                                               | 390             |
| `MAX_STREAMING_CONTENT`                                             | 411             |
| `MAX_TOOL_DISPLAY` / `MAX_TOOL_SUMMARY_CHARS` / `MAX_ELEMENT_CHARS` | 458-460         |
| `Schema2State` / `SCHEMA2_NOTE_MAP` / `SCHEMA2_HEADER_MAP`          | 683 / 685 / 692 |

### 3.3 留在 `src/feishu-streaming-card.ts`

- `FlushController`、`pickPrimaryModel`
- `MAX_FINAL_SINGLE_CARD_CHARS`、`MAX_RECENT_EVENTS`、`MAX_COMPLETED_TOOL_AGE`
- `CardKitBackend`、`StreamingModeBackend`、`MultiCardManager`
- `StreamingCardController`、`reconcileInterruptedStreamingCard`
- 消息 ID 映射与 streaming session 注册表
- 全部公开类型/接口（`StreamingCardOptions`、`StreamingCardLifecycle*`、
  `InterruptedStreamingCardInput`、`StreamingCardPresentation`）与
  `StreamingState`

### 3.4 任务书偏差（勘察发现，需交付说明）

`MAX_THINKING_CHARS`（基线 456）在 §1.2 被列为“仅新模块内部使用”，但
`StreamingCardController.appendThinking`（基线 2115）也用它做尾部截断。
若保持不 export，只能在新旧文件各定义一份（违反“无重复定义”），或由新模块
反向 import 原文件（违反单向依赖）。本批选择：把常量连同原定义搬到新模块并
`export`，原文件 `import` 使用。数值、注释、使用方式逐字不变，仅多一个
`export` 关键字与一条 import。

## 4. import 迁移表

### 4.1 新模块 `src/feishu-card-shared.ts`

| import                                                                 | 用途                                  |
| ---------------------------------------------------------------------- | ------------------------------------- |
| `* as lark from '@larksuiteoapi/node-sdk'`                             | `replyInteractiveCard` 的 client 类型 |
| `createHash` from `crypto`                                             | `quickHash`                           |
| `logger` from `./logger.js`                                            | `replyInteractiveCard` 告警           |
| `formatElapsed` from `./utils.js`                                      | `buildAuxiliaryElements`              |
| `optimizeMarkdownStyle` from `./feishu-markdown-style.js`              | 内容构建 / streaming 卡片             |
| `buildAgentReplyCard` from `./feishu-cards/builder.js`                 | completed / aborted 卡片              |
| `CARD_ELEMENT_IDS`、`statusHeadline` from `./feishu-cards/sections.js` | 卡片元素 ID 与标题                    |

### 4.2 原文件新增

- 值：`assertCardKitAcknowledged`、`buildAuxiliaryElements`、`buildCardContent`、
  `buildSchema2Card`、`buildStreamingCard`、`byteLen`、`CardKitRejectedError`、
  `cardMutationUuid`、`CARD_MD_LIMIT`、`CARD_SIZE_LIMIT`、
  `collectElementContentHashes`、`extractTitleAndBody`、`findCodeBlockRanges`、
  `FREEZE_SLICE_BYTES`、`limitStreamingContent`、`MAX_THINKING_CHARS`、
  `quickHash`、`replyInteractiveCard`、`splitCodeBlockSafe`、`STREAMING_CONFIG`、
  `STREAMING_PLACEHOLDER`
- 类型（`import type` 单独一条）：`AuxiliaryState`、`TaskRunState`、
  `ToolCallMeta`、`ToolCallState`

### 4.3 原文件删除的 import

`createHash`、`formatElapsed`、`optimizeMarkdownStyle`、`statusHeadline`（只被
搬走的 helper 使用）。保留 `lark`、`logger`、`buildAgentReplyCard`、
`buildStreamingAgentCard`、`CARD_ELEMENT_IDS`、`CardStatus`、`ToolCallStat`、
`formatFeishuUsageNote` 及 `sections.js` 的其余函数/类型。

## 5. 依赖方向

`src/feishu-card-shared.ts` 不 import `feishu-streaming-card`；原文件单向 import
新模块。新模块只依赖 SDK、Node `crypto`、logger/utils/markdown-style 与
`feishu-cards` 下的纯 builder/sections。无循环运行时依赖。

## 6. 允许范围

`.gatescope.json` 的 `allow` 限定为 5 个路径：

- `.gatescope.json`
- `docs/SLIM-11a-plan.md`
- `docs/审查记录.md`
- `src/feishu-streaming-card.ts`
- `src/feishu-card-shared.ts`

测试目录零改动（`git diff --name-only 3859523..HEAD -- tests/` 为空）。

## 7. 非目标

- 不搬 `CardKitBackend`、`StreamingModeBackend`、`MultiCardManager`（11b）。
- 不搬 `StreamingCardController`、`reconcileInterruptedStreamingCard`、
  session 注册表、消息 ID 映射。
- 不改行为、日志文案、错误码处理、卡片 JSON、重试/降级顺序。
- 不改测试。
- 不加依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入；不碰 `data/`、`dist/`、
  `node_modules/`、密钥/env。
- 不新增抽象、不拆函数、不改名（除加 `export` 与 §3.4 的一条 import）。

## 8. 验证

定向：

```bash
npx vitest run \
  tests/feishu-cardkit-controller.test.ts \
  tests/feishu-multicard-rollover.test.ts \
  tests/feishu-thread-routing.test.ts \
  tests/stream-card-trace-removal.test.ts \
  tests/thesis-39-group-card-slim.test.ts \
  tests/pi-subagent-tool-contract.test.ts \
  tests/stream-event-consumer-only-fields.test.ts \
  tests/thesis-09-bubble-duration-only.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

自检：

```bash
wc -l src/feishu-streaming-card.ts src/feishu-card-shared.ts   # 约 2,700 / 750
grep -n "^function buildCardContent\|^function buildSchema2Card\|^class CardKitRejectedError\|^function quickHash" src/feishu-streaming-card.ts   # 应为空
grep -n "from './feishu-card-shared.js'" src/feishu-streaming-card.ts   # 1 处
grep -n "from './feishu-streaming-card" src/feishu-card-shared.ts       # 应为空
grep -n "import { createHash\|optimizeMarkdownStyle\|formatElapsed\|statusHeadline" src/feishu-streaming-card.ts   # 应为空
git diff --name-only 3859523..HEAD -- tests/   # 应为空
```

额外确认：新模块导出符号在原文件均有引用；三个 backend/manager 与 controller
仍在原文件；卡片 JSON/协议调用/日志逐字未变；同名函数/常量只在新模块出现一次。

## 9. 回滚

- 回滚点：基线 `3859523`。
- 本批只改两个源码文件与两份文档，无数据迁移、schema 或持久化格式变化。
- 回滚即 `git reset --hard 3859523`（或丢弃分支）。

## 10. 风险

- **漏搬类型导致 controller 引用断裂**：`ToolCallState`、`TaskRunState`、
  `ToolCallMeta`、`AuxiliaryState` 被类与控制器字段/方法签名引用；漏一个
  `make typecheck` 即报错。以 typecheck 为准。
- 搬运时的隐性改写：用脚本按基线行区间切片并逐字拼接，再以 `git diff`
  核对移动前后文本；除新增 `export`/import 外不应有字符差异。
- 旧 import 清理不彻底：`createHash`、`formatElapsed`、`optimizeMarkdownStyle`、
  `statusHeadline` 若残留会出现在自检 grep 中；以自检与 typecheck 双重确认。
- 与测试无关：仅两个测试读取 `src/feishu-streaming-card.ts` 且均为“断言不存在
  某标识符”，搬出代码不会引入这些标识符，测试零改动。
