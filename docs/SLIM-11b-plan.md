# SLIM-11b 外移飞书卡片后端与多卡管理

## 1. 目标

把 `src/feishu-streaming-card.ts` 中的 `CardKitBackend`、`StreamingModeBackend`、
`MultiCardManager` 三个私有类连同各自段头逐字搬到新模块
`src/feishu-card-backends.ts` 并加 `export`。行为、文案、卡片 JSON、协议调用、
日志、错误码处理、重试与降级顺序零变化。同时关闭 11a 审查登记的三项遗留：
共享模块导出类型、`Controller State Limits` 段头位置、单向依赖契约测试。

## 2. 基线

- 仓库：`text-repo`
- 基线提交：`deb8c7e389b7b0391504554c041bcc97ac1c8fd7`（SLIM-11a 合入点）
- 分支：`claude/slim-11b-card-backends`（worktree
  `.claude/worktrees/slim-11b`）
- 基线门禁：`npm run verify` 6/6，404 文件 / 3,331 通过 / 23 跳过
- 基线行数：`src/feishu-streaming-card.ts` 2,744 行；
  `src/feishu-card-shared.ts` 732 行

## 3. 搬运符号清单（按符号定位，不按行号）

### 3.1 新模块 `src/feishu-card-backends.ts`

| 符号                   | 基线行          | 类别               |
| ---------------------- | --------------- | ------------------ |
| `CardKitBackend`       | 261-413         | CardKit v1 后端    |
| `StreamingModeBackend` | 417-798         | Streaming 模式后端 |
| `MultiCardManager`     | 802-1191        | 多卡管理与滚动     |
| 对应段头               | 259 / 415 / 800 | 原样保留           |

三个类当前均为私有；搬入后逐个加 `export`（仅加关键字）。类体、字段、方法、
注释、字符串、常量、日志文案逐字保留，不重排、不拆函数、不改名。

### 3.2 留在 `src/feishu-streaming-card.ts`

- `FlushController`、`pickPrimaryModel`
- `MAX_FINAL_SINGLE_CARD_CHARS`、`MAX_RECENT_EVENTS`、`MAX_COMPLETED_TOOL_AGE`
- `StreamingCardController`、`reconcileInterruptedStreamingCard`
- 消息 ID 映射与 streaming session 注册表
- 全部公开类型/接口与 `StreamingState`

## 4. import 迁移表

### 4.1 新模块 `src/feishu-card-backends.ts`

| import                                                                                                                                                                                                                                                                                                                                                                                              | 用途                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `* as lark from '@larksuiteoapi/node-sdk'`                                                                                                                                                                                                                                                                                                                                                          | 三个类的 client 类型                   |
| `logger` from `./logger.js`                                                                                                                                                                                                                                                                                                                                                                         | 三个类的 debug/info 日志               |
| `CARD_ELEMENT_IDS` from `./feishu-cards/sections.js`                                                                                                                                                                                                                                                                                                                                                | `MAIN_CONTENT` 元素 ID                 |
| `assertCardKitAcknowledged`、`buildAuxiliaryElements`、`buildCardContent`、`buildSchema2Card`、`byteLen`、`CardKitRejectedError`、`cardMutationUuid`、`CARD_MD_LIMIT`、`CARD_SIZE_LIMIT`、`collectElementContentHashes`、`extractTitleAndBody`、`findCodeBlockRanges`、`FREEZE_SLICE_BYTES`、`limitStreamingContent`、`quickHash`、`replyInteractiveCard`、`splitCodeBlockSafe`、`STREAMING_CONFIG` | 三个类的协议调用与内容构建             |
| `import type { AuxiliaryState }`                                                                                                                                                                                                                                                                                                                                                                    | `commitContent` / `needsRollover` 参数 |

实际以 `tsc` 未使用告警为准，删除多余项，绝不补未使用 import。

### 4.2 原文件新增

```ts
import {
  CardKitBackend,
  MultiCardManager,
  StreamingModeBackend,
} from './feishu-card-backends.js';
```

### 4.3 原文件从 `./feishu-card-shared.js` 删除的值 import

`buildAuxiliaryElements`、`buildCardContent`、`findCodeBlockRanges`、
`collectElementContentHashes`、`CardKitRejectedError`、`STREAMING_CONFIG`
（grep 确认仅被搬走的类使用）。

### 4.4 原文件保留的 shared import

值：`assertCardKitAcknowledged`、`buildSchema2Card`、`buildStreamingCard`、
`byteLen`、`cardMutationUuid`、`CARD_MD_LIMIT`、`CARD_SIZE_LIMIT`、
`extractTitleAndBody`、`FREEZE_SLICE_BYTES`、`limitStreamingContent`、
`MAX_THINKING_CHARS`、`quickHash`、`replyInteractiveCard`、
`splitCodeBlockSafe`、`STREAMING_PLACEHOLDER`
类型：`AuxiliaryState`、`TaskRunState`、`ToolCallMeta`、`ToolCallState`

`CARD_ELEMENT_IDS`、`logger`、`buildAgentReplyCard`、`buildStreamingAgentCard`、
`CardStatus`、`ToolCallStat`、`formatFeishuUsageNote` 与 sections 其余函数
仍在 controller 中使用，保留。

## 5. 11a 遗留处置

1. `src/feishu-card-shared.ts` 中 `CodeBlockRange`、`CardContentResult`、
   `Schema2State` 三个私有类型加 `export`，字段不动。关闭“导出函数签名引用
   私有类型，开启声明生成会报 TS4023/TS4053”的 11a Minor。
2. `src/feishu-streaming-card.ts` 的 `// ─── Controller State Limits ───`
   段头从 `MAX_FINAL_SINGLE_CARD_CHARS` 之后移到该常量 JSDoc 之前，使三个
   controller 常量同属该段。只移动注释，不改常量。
3. 新增 `tests/feishu-card-module-boundaries.test.ts`（3 个用例，只读源码文本）：
   shared/backends 不得反向 import controller；shared 不得 import backends；
   controller 从 backends 引入三个类且不再本地定义。关闭“单向依赖仅靠注释
   约束”的 11a Minor。

## 6. 允许范围

`.gatescope.json` 的 `allow` 限定为 7 个路径：

- `.gatescope.json`
- `docs/SLIM-11b-plan.md`
- `docs/审查记录.md`
- `src/feishu-streaming-card.ts`
- `src/feishu-card-backends.ts`
- `src/feishu-card-shared.ts`
- `tests/feishu-card-module-boundaries.test.ts`

除新增边界测试外，`tests/` 零改动。

## 7. 非目标

- 不改任何类/控制器行为、日志文案、错误码处理、卡片 JSON、重试与降级顺序。
- 不搬 `StreamingCardController`、`reconcileInterruptedStreamingCard`、
  session 注册表。
- 不处理 `src/feishu-capability.ts:409` 的同名 `feishuErrorCode`（11a 观察项）。
- 不改其他测试。
- 不加依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入；不碰 `data/`、`dist/`、
  `node_modules/`、密钥/env。
- 不新增抽象、不拆函数、不改名（除加 `export` 与 import 调整）。

## 8. 验证

定向：

```bash
npx vitest run \
  tests/feishu-card-module-boundaries.test.ts \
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
wc -l src/feishu-streaming-card.ts src/feishu-card-backends.ts   # 约 1,810 / 950
grep -n "^class CardKitBackend\|^class StreamingModeBackend\|^class MultiCardManager" src/feishu-streaming-card.ts   # 应为空
grep -n "^export class CardKitBackend\|^export class StreamingModeBackend\|^export class MultiCardManager" src/feishu-card-backends.ts   # 3 处
grep -n "from './feishu-streaming-card" src/feishu-card-shared.ts src/feishu-card-backends.ts   # 应为空
grep -n "from './feishu-card-backends.js'" src/feishu-streaming-card.ts   # 1 处
grep -n "STREAMING_CONFIG\|buildCardContent\|collectElementContentHashes\|CardKitRejectedError" src/feishu-streaming-card.ts   # 应为空
grep -n "^export interface CodeBlockRange\|^export interface CardContentResult\|^export type Schema2State" src/feishu-card-shared.ts   # 3 处
git diff --name-only deb8c7e..HEAD -- tests/   # 仅新增边界测试
```

额外确认：三个类字段/方法数量与基线一致；controller 仍能实例化三个类，
行为测试全绿；`Controller State Limits` 段头位于 `MAX_FINAL_SINGLE_CARD_CHARS`
之前；shared 模块无重复定义、无死 export。

## 9. 回滚

- 回滚点：基线 `deb8c7e`。
- 本批只改三个源码文件、一个新增测试与两份文档，无数据迁移、schema 或
  持久化格式变化。
- 回滚即 `git reset --hard deb8c7e`（或丢弃分支）。

## 10. 风险

- **漏引/多引 shared 符号**：新模块编译期即可暴露；以 `make typecheck` 为准。
- **搬运时的隐性改写**：按基线行区间逐字切片拼接，再用 `git diff` 核对
  移动前后文本；除新增 `export` 与 import 外不应有字符差异。
- **旧 import 清理不彻底**：`STREAMING_CONFIG` 等若残留会出现在自检 grep 中；
  以自检与 typecheck 双重确认。
- **controller 行为回归**：三个类仍由 controller 实例化，由
  `feishu-cardkit-controller`、`feishu-multicard-rollover` 等定向测试覆盖。
