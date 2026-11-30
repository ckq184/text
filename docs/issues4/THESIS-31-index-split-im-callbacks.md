# THESIS-31 index.ts 拆分（四）：IM 连接回调与渠道重载

| 字段          | 值                                                                          |
| ------------- | --------------------------------------------------------------------------- |
| 状态          | 已完成                                                                      |
| 领取人 / 分支 | `claude/thesis-31-index-split-im-callbacks` / `.claude/worktrees/thesis-31` |
| 优先级        | P2                                                                          |
| 类型          | 结构重构（搬代码，不改行为）                                                |
| 依赖          | THESIS-30                                                                   |
| 阻塞          | 无                                                                          |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 31 行                             |
| 预计改动路径  | `src/index.ts`、`src/im-callbacks/**`（新建）、`tests/**`                   |
| 需用户决策    | 否                                                                          |
| 来源          | 方案 P7、§7.2                                                               |

## 目标

把 IM 连接建立时注入的回调、渠道账号重载与绑定健康检查搬出 `src/index.ts`，约 1,800 行。完成后 `src/index.ts` 预计约 10k 行。

## 范围（`248c7cb`，按符号定位）

- 连接回调（约 :11830–13153）：`buildOnNewChat`（:11830）、自动 IM 会话、飞书机器人入群、`buildIsChatAuthorized`、`buildOnPairAttempt`、原生线程会话、`buildResolveEffectiveChatJid`、`buildOnAgentMessage`、主人与发送者闸门、跟进卡片动作。
- 渠道账号重载：`reloadChannelAccountById`（:13175）。THESIS-19、22 删掉的旧重载与旧配置同步不在此列。
- `checkImBindingsHealth`（:14912）。

建议目录：`src/im-callbacks/`。

## 约束

同 [THESIS-29 的拆分包通用约束](THESIS-29-index-split-im-commands.md#约束拆分包通用)。本簇相关的读源码测试有 `tests/channel-unbind-default-contract.test.ts`、`tests/feishu-channel-account-owner.test.ts`、`tests/channel-account-startup-contract.test.ts` 等。

## 实现步骤

1. 基线全量测试通过。
2. 搬代码、调整 import、改契约测试的读取路径。
3. 交付记录给出 `src/index.ts` 改前改后行数，以及本轮四个拆分包合计的变化。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：把机器人拉进一个新飞书群并 @ 它；QQ 或微信私聊配对；在设置页停用再启用一个渠道账号，确认重连。

## 风险与回滚

- 回滚：`git revert <提交号>`。

## 交付记录

- 提交：立项 `9f69ef7`、实现 `f5b96b6`、审查处置 `df7a095`、复核加固 `9b8dbf1`、交付 `a57ed2b`；合入 `d785fc4`（`--no-ff`，无冲突）。分支 `claude/thesis-31-index-split-im-callbacks`，工作树 `.claude/worktrees/thesis-31`；未推送（待用户冒烟）。
- 搬运：24 个函数 + 2 个健康检查状态搬入 `src/im-callbacks/{host,new-chat,authorization,native-context,routing,gates,channel-accounts,health}.ts`（1,857 行）；`src/index.ts` 11,718 → 10,169（−1,549）。生产 src +2,003 / −1,695（净 +308）；测试 +349 / −53（净 +296）。本轮四个拆分包合计：`src/index.ts` 15,036 → 10,169（−4,867）。
- 接线：`ImCallbacksHost` 21 项（queue、消息投递、follow-up、群绑定收尾与策略判定）；`setImCallbacksHost` 在模块加载期、`main()` 前一次注入；健康检查计数移入 health 模块，index 四处复位改为 `clearImHealthCheckFailureCount(jid)`；新模块无反向 import。
- 契约测试：新增 `tests/thesis-31-im-callbacks-split.test.ts` 7 用例；13 个既有源码断言测试改读新路径/切片并补最小守卫（issue21、no-duplicate-helpers、thesis-29、thesis-30、wechat-context-token-wiring 5 个为立项后补记）。
- 验证：`npm run verify` 6/6 全绿（384 文件 3,200 通过 / 23 跳过，38.3s）；`node scripts/check-scope.mjs` 27 路径通过；`docs:check` 174 个 Markdown 通过；`tsc --noEmit --noUnusedLocals` 基线 9 条均在包外。
- 合入：main `d785fc4`（`--no-ff`，无冲突；合并树 `npm run verify` 6/6 全绿（384 文件 3,200 通过 / 23 跳过，34.1s）、`check-scope` 28 路径、`docs:check` 174 个 Markdown；未推送）。
- 审查：规格符合性有条件通过（Critical 0 / Major 1 / Minor 4）、代码质量有条件通过（Critical 0 / Major 1 / Minor 6）、复核通过（Critical 0 / Major 0 / Minor 0）；处置见 `docs/审查记录.md` 与 plan §9。
- 偏差：issue 估算约 1,800 行，实际搬 1,516 行（index 落在 10,169）；host 实际 21 项；新增 `clearImHealthCheckFailureCount`；`EMPTY_CURSOR` 经 host 传原引用不复制。
- 人工冒烟（待用户）：把机器人拉进一个新飞书群并 @ 它；QQ 或微信私聊配对；在设置页停用再启用一个渠道账号，确认重连。
