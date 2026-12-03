# SLIM-12 收口清理计划

## 目标

删除卡片遗留死键、订正注释与模块头漂移，并把 SLIM-10b / 11b 留下的模块边界
契约测试收紧到能锁住现状。本批不改变任何运行逻辑。

## 基线

- 仓库：`/Users/xy/Desktop/workspace/text-repo`（worktree `.claude/worktrees/slim-12`）
- 分支：`claude/slim-12-cleanup`
- 基线提交：`b4d838b3a3292ce60be522530f5591f822208a49`（SLIM-11b 合入点）
- 基线门禁：`npm run verify` 6/6 全绿（405 文件 / 3,334 通过 / 23 跳过）。

## 改动对应表

| #   | 任务         | 文件                                           | 改动                                                                                                                          | 验收                                                                                                                       |
| --- | ------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| A   | 删除卡片死键 | `src/feishu-cards/sections.ts`                 | 删除 `CARD_ELEMENT_IDS` 中 `AUX_BEFORE`、`AUX_AFTER` 两个键及过时注释，保留 `STATUS_NOTE` 并改写注释                          | 全仓无 `AUX_BEFORE/AUX_AFTER/aux_before/aux_after` 引用；其余键不变；`tests/feishu-card.test.ts` 的键长度/唯一性遍历仍通过 |
| B1  | 注释漂移     | `src/feishu-cards/builder.ts`                  | 模块头 patch 方由 `feishu-streaming-card.ts` 改为 `feishu-card-backends.ts`，其余文字不动                                     | `grep feishu-streaming-card.ts src/feishu-cards/builder.ts` 为空                                                           |
| B2  | 注释漂移     | `tests/thesis-09-bubble-duration-only.test.ts` | 头注释改指 `stores/chat-stream.ts`，并注明测试联合读取两个文件                                                                | 注释与读取逻辑一致；断言不变                                                                                               |
| B3  | 补模块头     | `web/src/stores/chat-agents.ts`                | import 前补 3 行模块头注释                                                                                                    | 不改 import / 动作 / deps 接口                                                                                             |
| C1  | 收紧边界契约 | `tests/feishu-card-module-boundaries.test.ts`  | 反向 import 正则兼容单/双引号；controller 本地定义检测覆盖 `export class`；第三用例补三个类逐名 `^export class <Name>\b` 断言 | 断言只增不减                                                                                                               |
| C2  | 新增边界用例 | `web/src/stores/chat-source.test.ts`           | 新增 `chat stream module boundary` 用例，锁住 `chat-stream.ts` 对 `./chat` 仅 type-only import                                | 原 NUL 编码用例保留；用例数 +1                                                                                             |

## 允许范围

`.gatescope.json` 的 `allow`：

- `.gatescope.json`
- `docs/SLIM-12-plan.md`
- `docs/审查记录.md`
- `src/feishu-cards/sections.ts`
- `src/feishu-cards/builder.ts`
- `web/src/stores/chat-agents.ts`
- `tests/feishu-card-module-boundaries.test.ts`
- `web/src/stores/chat-source.test.ts`
- `tests/thesis-09-bubble-duration-only.test.ts`

## 非目标

- 不改生产行为、卡片 JSON、日志文案、API、DB schema/迁移、ACL/IM 准入。
- 不动 `src/feishu-capability.ts:409` 的同名 `feishuErrorCode`（仅观察项）。
- 不新增依赖；不碰 `data/`、`dist/`、`node_modules/`、密钥/env。
- 不删改其他测试断言；不 `--no-verify`，不 push、不 merge、不删 worktree。

## 验证

```bash
npx vitest run \
  tests/feishu-card.test.ts \
  tests/feishu-cardkit-controller.test.ts \
  tests/feishu-multicard-rollover.test.ts \
  tests/feishu-card-module-boundaries.test.ts \
  tests/stream-card-trace-removal.test.ts \
  tests/thesis-09-bubble-duration-only.test.ts \
  web/src/stores/chat-source.test.ts \
  tests/chat-agent-messages.test.ts
npm run verify
node scripts/check-scope.mjs
```

预期：verify 6/6；用例数比基线 +1（约 405 文件 / 3,335 通过 / 23 跳过，以实际
为准）；check-scope 全部路径在 allow 内。

## 回滚

- 回滚点即基线 `b4d838b`：`git reset --hard b4d838b` 或删除 worktree 重来。
- 三次提交互不依赖运行逻辑，可单独 revert。

## 风险

- 删除死键若有运行期动态拼接引用（如 `CARD_ELEMENT_IDS[name]`）会静默失效；
  已全仓 grep 确认零引用，且 `tests/feishu-card.test.ts` 遍历校验键值。
- 边界测试正则收紧后可能误伤合法代码；定向测试会暴露。
- 本批改动均为删除/注释/测试，生产行为风险接近于零。
