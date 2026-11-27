# THESIS-29 index.ts 拆分（二）：IM 斜杠命令

| 字段          | 值                                                       |
| ------------- | -------------------------------------------------------- |
| 状态          | 已完成                                                   |
| 领取人 / 分支 | ckq184 / `claude/thesis-29-index-split-im-commands`      |
| 优先级        | P2                                                       |
| 类型          | 结构重构（搬代码，不改行为）                             |
| 依赖          | THESIS-28                                                |
| 阻塞          | 30                                                       |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 29 行          |
| 预计改动路径  | `src/index.ts`、`src/im-commands/**`（新建）、`tests/**` |
| 需用户决策    | 否                                                       |
| 来源          | 方案 P7、§7.2                                            |

## 目标

把 IM 斜杠命令整簇搬出 `src/index.ts`，约 1,100 行。

## 范围（`248c7cb`，THESIS-19 至 28 合入后行号会变，按符号定位）

- `handleCommand`（:2829）及它分发的 17 个 `handle*Command`；
- `/recall`：`handleRecallCommand`（:3556）、`summarizeWithClaude`；
- 对话标题：`generateAndApplyLLMTitle`（:3670）；
- `/spawn`（:3736–3939 一带）。

建议目录：`src/im-commands/index.ts`（分发）、`recall.ts`、`title.ts`、`spawn.ts`，其余命令按只读/变更/主人分组。具体切分由执行者在立项计划里给出。

## 约束（拆分包通用）

- 只搬代码：函数体、日志文案、错误码逐字不变。被搬函数需要的 `index.ts` 内部依赖，经 `src/host-state.ts` 读写器或显式参数传入，不得反向 import `index.ts`。
- 读源码文本的契约测试改读新文件，断言内容不变：本簇相关的有 `tests/im-owner-gate.test.ts`（切片 `handleCommand`）等；`tests/ipc-type-bidirectional-contract.test.ts`、`tests/result-file-prefixes-consistency.test.ts` 若扫描到被搬代码里的字面量，把新文件加入扫描列表。
- `tests/no-duplicate-helpers-contract.test.ts` 钉死的 helper 定义文件不变。
- `CLAUDE.md` §6.4 "命令由 `src/index.ts` 的 `handleCommand()` 分发"一句同步改为新路径。

## 实现步骤

1. 先确认全量测试在改前通过（基线）。
2. 搬代码、调整 import、改契约测试的读取路径。
3. 交付记录给出 `src/index.ts` 改前改后行数。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：在飞书（或任一 IM）里执行 `/status`、`/list`、`/recall`、`/new`；新对话自动生成标题。

## 风险与回滚

- 回滚：`git revert <提交号>`。

## 交付记录

- 分支 / 工作树：`claude/thesis-29-index-split-im-commands` / `.claude/worktrees/thesis-29`。提交：立项 `c267805`、实现 `ce35ad9`、审查处置 `7513b44`、交付 `83731f6`、合入 `3df16f1`（`--no-ff`，随 THESIS-30 合并；未推送）。
- 范围：`handleCommand`、15 个 `handle*Command`（issue 旧口径写 17；基线实际 16 个含 `handleCommand`）、`/recall`（`handleRecallCommand` + `summarizeWithClaude` + `getConversationContext`）、`generateAndApplyLLMTitle`、`resolveSpawnWorkspace` + `handleSpawnCommand`、4 个 shared helper、2 个 owner helper，共 26 个符号搬入 `src/im-commands/**`（10 个文件）；18 个 case 标签（`list/ls`、`recall/rc`、`sw/spawn` 别名）原序保留。
- 依赖：`ImCommandRuntime` 显式注入 12 项宿主动作（`queue` 同一实例、`setCursors` 原引用、两张 IM 失败计数 Map 合并为 `resetImFailureCounters`）；新模块不反向 import `src/index.ts`。`CLAUDE.md` §6.4、`src/index.ts` 顶部导览同步新路径。
- 行数：`src/index.ts` 13,897 → 12,765（−1,132）。生产 11 路径 +1,370 / −1,165；测试 5 路径 +278 / −14；文档与声明 6 路径（含审查记录）；共 22 路径。
- 测试：新增 `tests/thesis-29-im-commands-split.test.ts` 6 用例；`tests/im-owner-gate.test.ts`、`tests/group-created-ws.test.ts`、`tests/thesis-22-im-config-single-source.test.ts`、`tests/channel-unbind-default-contract.test.ts` 只改源码读取路径，断言原文未改。全量 381 文件 3,180 通过 / 23 跳过。
- 门禁：`npm run verify` 6/6 全绿（36.1s）；`node scripts/check-scope.mjs` 22 路径通过；`docs:check` 171 个 Markdown 通过。
- 合入：main `3df16f1`（`--no-ff`，随 THESIS-30 合并；合并树 `npm run verify` 6/6 全绿（383 文件 3,193 通过 / 23 跳过，38.4s）、`check-scope` 36 路径、`docs:check` 173 个 Markdown；未推送）。
- 审查：规格符合性通过（Critical 0 / Major 0 / Minor 6）、代码质量通过（Critical 0 / Major 0 / Minor 5）、修复复核通过；Minor 全部在 `7513b44` 或交付提交处置，详见 `docs/审查记录.md` 同名小节。
- 偏差：issue 写“17 个 handler”为旧调查口径，实际 15 个；`runtime` 仅注入需要宿主动作的 7 个 handler + `resolveSpawnWorkspace` + `handleCommand`；第 4 处源码断言为 `tests/channel-unbind-default-contract.test.ts`。详见 plan §10。
- 人工冒烟（用户）：在飞书（或任一 IM）里执行 `/status`、`/list`、`/recall`、`/new`；新对话自动生成标题。
- 未实机验收。
