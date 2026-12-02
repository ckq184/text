# SLIM-02 卡片死代码批 实施计划

> 来源：用户任务书（2026-12-02），依据只读审计（锚点基线 `1c07bf7`）。
> 基线 / 回滚点：`0cc166263e3b94180f6b1ec0911dcdcfa800be8e`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-02-card-deadcode` / `.claude/worktrees/slim-02`。
> 版本：v1.1（2026-12-02，审查 Minor 订正：§5B 调用数 11、行号收窄）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（42.8s）；
> `npx vitest run` 403 文件 / 3,338 通过 / 23 跳过。

## 1. 目标

只删不搬、不改行为、不重构。删除两类卡片死代码：

- 流式构建层没人用的选项与旧扁平骨架（A、B）；
- 纯转发函数、只被测试调用的后端方法与漂移的标题提取（C、D、E、F）。

三级降级链（streaming → cardkit → 纯文本）的顺序、回退条件与行为一律不动。

## 2. 验收条件

1. A：`builder.ts` 的 `rich?: boolean` 选项、`useRich`、`if (!useRich)` 旧扁平
   骨架分支及相关注释删除；`tests/feishu-card.test.ts` 的 legacy（rich:false）
   5-slot 用例删除；其余流式骨架断言继续在富骨架上通过。
2. B：`StreamingCardBuildOptions` 不再有 `title` / `titlePrefix` / `subtitle` /
   `meta`；`displayTitle` 直接取 `statusHeadline('running')`；`buildHeader`
   不再接收这四个参数。`sections.ts` 的 `buildHeader`、`types.ts` 的
   `AgentCardInput`、终态/收获型卡片的标题与 meta 能力不动。
   `tests/feishu-card.test.ts` 的 strict v2 validation 用例去掉 `meta` 传参，
   保留 `validateV2Shape(card)` 断言。
3. C：`buildStreamingModeCard` 删除，唯一调用点直接调 `buildStreamingAgentCard`；
   `initialText`、`omitToolPanels`（`this.isGroupSlim`）语义不变。
4. D：`updateMarkdownContent` 删除；controller 测试改用生产在用的
   `updateMarkdownContents([{ elementId, content }])` 作探针，保留
   `order === ['content', 'settings', 'update']` 与「completing 被阻塞」语义；
   测试类型声明同步去掉该成员。
5. E：本地 `ELEMENT_IDS` 对象删除，5 处 `MAIN_CONTENT` 改读
   `CARD_ELEMENT_IDS.MAIN_CONTENT`（该文件已 import，无循环依赖）。
6. F：`sections.ts` 的 `extractTitle` / `TitleExtractResult` 删除；测试顶部
   import 与 6 个 `extractTitle` 用例删除；生产侧 `extractTitleAndBody` 不动。
7. 每完成两组运行 `make typecheck`；整批 `npm run verify` 6/6、
   `node scripts/check-scope.mjs` 零范围外。
8. 不新增依赖、不关类型检查、不跳测试、不屏蔽 lint、不用 `--no-verify`；
   不改测试断言来让测试变绿；卡片形状类断言继续跑在富骨架上，不用
   `toBeUndefined()` 反向固定删掉的东西。
9. 一次提交，格式：`refactor: slim-batch2 - 删除卡片死选项与旧扁平骨架`。
10. 预计 diff < 15 文件、< 500 行；超了停下重新分包。

## 3. 非目标（明确不做）

- 不改 `buildHeader` / `AgentCardInput` / `types.ts` 的通用标题与 meta 能力。
- 不删 `CARD_ELEMENT_IDS` 里因本批变成零引用的键；先记录影响面，列入交付的
  「剩余可删项」，本批不动。
- 不合 `sections.ts:456-464` 思考引用块、字节二分、`purgeOldTools`（属批 13）。
- 不动三级降级链的顺序与回退条件。
- 不动时长格式化三个实现（属批 14）。
- 不改 followUp / actionResult / terminal 卡片行为。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥与环境变量值。
- 不改 DB schema、迁移链、对外 API/ACL。
- 不顺手格式化、重命名、改文案。
- 不 push、不合入 main、不删工作树。

## 4. 改动范围

`.gatescope.json`、本文件，以及：

- `src/feishu-cards/builder.ts`（A、B）
- `src/feishu-cards/sections.ts`（F）
- `src/feishu-streaming-card.ts`（C、D、E）
- `tests/feishu-card.test.ts`（A、B、F）
- `tests/feishu-cardkit-controller.test.ts`（D）
- `tests/thesis-09-bubble-duration-only.test.ts`、`tests/stream-event-consumer-only-fields.test.ts`
  仅作源码契约锚点核对，预期不改。

## 5. 删除清单与 grep 证据

搜索范围：`src/`、`web/src/`、`container/agent-runner/src/`、`tests/`、`scripts/`、
`docs/`，含字符串与动态引用。

### A. rich:false 旧扁平骨架

| 位置                                                                       | 处理                                       |
| -------------------------------------------------------------------------- | ------------------------------------------ |
| `src/feishu-cards/builder.ts:190-222`                                      | 删除 `if (!useRich) { return {...} }` 整段 |
| `src/feishu-cards/builder.ts:132-137`（`rich?: boolean` 及注释）           | 删除                                       |
| `src/feishu-cards/builder.ts:151`（`const useRich = opts.rich !== false`） | 删除                                       |
| `src/feishu-cards/builder.ts:12-16`（顶部 JSDoc 的 aux/5-slot 描述）       | 收窄为当前富骨架描述                       |
| `tests/feishu-card.test.ts:727-742`                                        | 删除 legacy（rich:false）用例              |

grep 证据：

- `grep -rn "rich:" src/ tests/ web/src/ container/ scripts/` → 生产仅
  `src/feishu-streaming-card.ts:814` 写死 `rich: true`；测试仅 legacy 用例。
- `grep -rn "buildStreamingAgentCard" ...` → 生产调用仅
  `src/feishu-streaming-card.ts:812`（经 `buildStreamingModeCard`，C 内联），
  其余为 `tests/feishu-card.test.ts` 与文档。

### B. 四个无人传的构建选项

| 位置                                                                              | 处理                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `src/feishu-cards/builder.ts:122-129`（`title`/`titlePrefix`/`subtitle`/`meta`）  | 删除选项与注释                                        |
| `src/feishu-cards/builder.ts:150`（`displayTitle = opts.title?.trim() \|\| ...`） | 改为 `const displayTitle = statusHeadline('running')` |
| `src/feishu-cards/builder.ts:153-160`（buildHeader 四参数）                       | 收窄为 `{ text: initialText, status: 'running' }`     |
| `src/feishu-cards/builder.ts:20`（`CardMeta` import）                             | 若仅剩该选项使用则从 import 删除                      |
| `tests/feishu-card.test.ts:744-750`                                               | 去掉 `meta` 传参；保留 `validateV2Shape(card)` 断言   |

grep 证据：

- `grep -rn "titlePrefix\|subtitle" src/ tests/ web/src/ container/ scripts/`
  → `buildStreamingAgentCard` 的调用点均未传；命中为 `AgentCardInput` 通用能力
  （`types.ts`/`sections.ts`/`buildAgentReplyCard`）与 controller 内部局部变量。
- 测试中 `buildStreamingAgentCard(` 的 11 处调用逐一看过：仅 744-750 的 strict v2
  用例传 `meta`，无 `title` / `titlePrefix` / `subtitle`。

硬边界：`sections.ts` `buildHeader`、`types.ts` `AgentCardInput`、
`buildAgentReplyCard` 不动。

### C. 内联纯转发的 buildStreamingModeCard

| 位置                                   | 处理                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `src/feishu-streaming-card.ts:804-817` | 删除函数                                                                                                           |
| `src/feishu-streaming-card.ts:2445`    | 改调 `buildStreamingAgentCard({ initialText, ...(this.isGroupSlim ? { panels: { omitToolPanels: true } } : {}) })` |

grep 证据：`grep -rn "buildStreamingModeCard"` → 仅定义、唯一调用点与
`docs/thesis-39-group-card-slim-plan.md` 历史记载（不改文档）。

### D. 只有测试在调的 updateMarkdownContent

| 位置                                              | 处理                                                                                                                                                                                                                 |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/feishu-streaming-card.ts:1312-1337`          | 删除方法与注释                                                                                                                                                                                                       |
| `tests/feishu-cardkit-controller.test.ts:89`      | 类型声明去掉 `updateMarkdownContent` 成员                                                                                                                                                                            |
| `tests/feishu-cardkit-controller.test.ts:310-345` | 探针改用 `backend.updateMarkdownContents([{ elementId: 'probe_slot', content: 'probe' }])`；用 `batchUpdate` 的首个 pending promise 复现顺序阻塞；保留 `['content','settings','update']` 与「completing 被阻塞」断言 |

说明：`updateMarkdownContents` 单槽走 `card.batchUpdate`（非
`cardElement.content`），测试探针的 mock 目标随之从 `elementContent` 改为
`batchUpdate`；断言的队列顺序与阻塞语义不变。grep 证据：
`grep -rn "updateMarkdownContent\b"` → 除生产定义外仅该测试 2 处；
`docs/SLIM-01-plan.md` 为前序记载（不改）。

### E. 本地 ELEMENT_IDS 无读者键

| 位置                                                    | 处理                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------- |
| `src/feishu-streaming-card.ts:399-405`                  | 删除本地 `ELEMENT_IDS` 对象                                     |
| `src/feishu-streaming-card.ts:1204,1263,1269,1292,1298` | `ELEMENT_IDS.MAIN_CONTENT` 改为 `CARD_ELEMENT_IDS.MAIN_CONTENT` |

grep 证据：`grep -n "ELEMENT_IDS\." src/feishu-streaming-card.ts` → 本地对象仅
`MAIN_CONTENT` 有 5 处读者；`AUX_BEFORE` / `AUX_AFTER` / `INTERRUPT_BTN` /
`STATUS_NOTE` 四个键在文件内零读者。`CARD_ELEMENT_IDS` 已在该文件 import
（657-672、2897-2933 在用），替换不引入循环依赖。

### F. 漂移的标题提取

| 位置                                                                            | 处理                |
| ------------------------------------------------------------------------------- | ------------------- |
| `src/feishu-cards/sections.ts:101-129`（`TitleExtractResult` + `extractTitle`） | 删除                |
| `tests/feishu-card.test.ts:17`（import）                                        | 去掉 `extractTitle` |
| `tests/feishu-card.test.ts:242-294`（6 个用例）                                 | 删除                |

grep 证据：`grep -rn "extractTitle"` → 生产中只有
`src/feishu-streaming-card.ts` 的 `extractTitleAndBody`（不同符号，不动）；
`extractTitle(` 仅测试引用；`docs/dead-code-review-r2.md`、`docs/SLIM-01-plan.md`
为历史记载（不改）。

## 6. 零引用清单（本批不删，交付时复核）

预计 `CARD_ELEMENT_IDS.AUX_BEFORE`、`CARD_ELEMENT_IDS.AUX_AFTER` 在 A 后
src/tests 零引用；`STATUS_NOTE` 仍被 `src/feishu-streaming-card.ts:663` 的 v1
降级卡片使用，`INTERRUPT_BTN` 仍被富骨架与 v1 路径使用。最终清单以交付前
grep 为准。

## 7. 方法与门禁

1. 每删一项前按 §5 的搜索式 grep 全仓；交付时贴搜索式与结果。
2. 顺序 A → B → C → D → E → F；每完成两组 `make typecheck`。
3. 整批：`npm run verify` 6/6；`node scripts/check-scope.mjs`；`git diff --check`。
4. 交付四门禁证据（测试、类型检查、构建、diff 范围）、净减行数（生产/测试
   分开）、`git diff --stat`、零引用清单、跳过项与剩余风险。

## 8. 回滚

工作树内 `git reset --hard 0cc166263e3b94180f6b1ec0911dcdcfa800be8e`
（未提交前）；若已提交，回退本批提交即可。分支与工作树保留给用户验收，
不 push、不合并。
