# SLIM-01 纯删除批 实施计划

> 来源：用户任务书（2026-12-02），依据只读审计报告（基线 `1c07bf7`）。
> 基线 / 回滚点：`1c07bf797e848fc5775cf16d8ea0cf1e84e43d6d`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-01-cleanup` / `.claude/worktrees/slim-01`。
> 版本：v1.2（2026-12-02，审查结论落档；§2.7 流程文档口径、§4 增加审查记录）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（403 测试文件，3342 通过 / 23 跳过，41.5s）。
> 任务书估计的 385 文件 / 3215 通过已漂移，以本工作树实测为准。

## 1. 目标

只删不搬、不改行为、不重构。删除三类死代码：

- A：五个只有测试在调用的导出；
- B：没有任何适配器读取的死回调链，以及无人实现/调用的接口成员；
- C：11 个未用局部变量，和 `src/ipc/file-delivery.ts` 里重复的接口副本。

## 2. 验收条件

1. A 组五个导出删除后，`src/`、`web/src/`、`container/agent-runner/src/`、`tests/`、`scripts/` 内除测试文件外零引用；对应测试块删除或收窄，测试意图不冲突。
2. B 组 `onMessage`、`onNativeContextDetected`、`resolveRegisteredGroup`、`logout`、`sendChatAction` 删除；全仓 grep 证明无适配器读取、无实现、无调用；`im-manager` 三处包装、`channel-accounts` 的接线、`buildOnNativeContextDetected` 同步删除。
3. C 组 11 个未用局部变量全部删除；`IpcChannelOutboxDeliveryRef` 改为从 `src/ipc/delivery-deps.ts` 导入，本地副本删除。
4. 每完成一组运行 `make typecheck` 通过；整批结束 `npm run verify` 6/6、`node scripts/check-scope.mjs` 零范围外。
5. 不新增依赖、不关类型检查、不跳测试、不屏蔽 lint、不用 `--no-verify`；不改测试断言来让测试变绿。
6. 一次提交，格式：`refactor: slim-batch1 - 删除只测导出、死回调链与未用变量`。
7. 预计 diff 30 个代码/测试文件以内、1000 行以内（plan、`.gatescope.json`、审查记录等流程文档不计）；实际 29 个代码/测试文件 + 3 个流程文档 = 32 个路径，449 行。超出即停下重新分包。

## 3. 非目标（明确不做）

- `extractTitle`（`src/feishu-cards/sections.ts:111-129`）与 `updateMarkdownContent`（`src/feishu-streaming-card.ts:1317-1337`）：属批 2。
- `sqlite-compat.ts` 的 Bun 分支：属批 3。
- 迁移文件与 QQ 休眠区里的 4 个未用变量：边界决策，保留。
- 无人调用的路由：属批 5，等用户逐条拍板。
- QQ/微信入站抽共享函数：属批 4。
- 任何文件拆分：属批 6-11。
- `bcryptjs` 替换：需用户单独批准。
- 顺手格式化、重命名、改文案、加注释。
- 不改 DB schema、迁移链、对外 API/ACL、IM 侧访问控制。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥与环境变量值。
- 不 push、不合入 main、不删工作树。

## 4. 改动范围

`.gatescope.json`、本文件、`docs/审查记录.md`（审查结论落档），以及：

- A：`src/channel-address.ts`、`src/reply-delivery.ts`、`src/ckqclaw-bootstrap.ts`、`src/config.ts`、`web/src/types.ts`
- B：`src/im-channel.ts`、`src/im-manager.ts`、`src/im-callbacks/native-context.ts`、`src/im-callbacks/channel-accounts.ts`、`src/qq.ts`
- C：`src/agent-builder.ts`、`src/container-runner.ts`、`src/feishu.ts`、`src/im-callbacks/gates.ts`、`src/qq-ws.ts`、`src/routes/agent-profiles.ts`、`src/routes/agents.ts`、`src/wechat-poller.ts`、`src/ipc/file-delivery.ts`
- 测试：`tests/channel-address.test.ts`、`tests/reply-delivery.test.ts`、`tests/ckqclaw-bootstrap.test.ts`、`tests/frontend-agent-product-contract.test.ts`、`tests/im-manager-channel-accounts.test.ts`、`tests/thesis-31-im-callbacks-split.test.ts`、`tests/channel-binding-rest-contract.test.ts`、`tests/thesis-37-single-scope-mcp.test.ts`

**范围扩展（已在 allow 中声明，理由写入提交信息）**：

- `src/ipc/builder-ops.ts`：`getAgentCapabilityCatalogForBuilder(actor)` 删除未用参数后，调用点去掉实参；保留 `requireAgentBuilderActor()` 调用（授权副作用不变）。
- `src/index.ts`：`writeGroupsSnapshot(..., registeredJids)` 删除未用参数后，调用点去掉第 4 个实参。

原因：这两处是 C 组两个未用参数的真实调用点；不改调用点无法通过 `tsc`。任务书 allow 未含这两个文件。

## 5. 删除清单与测试处理

### A. 只测导出

| 符号                     | 删除位置                         | 全仓引用（除本文件/文档）                                                | 测试处理                                                                     |
| ------------------------ | -------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `channelAddressKey`      | `src/channel-address.ts:95-107`  | 仅 `tests/channel-address.test.ts`                                       | 删 import 与该 test（38-54），其余用例保留                                   |
| `resolveHeldReplyDbText` | `src/reply-delivery.ts:77-89`    | 仅 `tests/reply-delivery.test.ts`                                        | 删 import 与两个用例（210-232），`occupiesPrimaryReplyDeliverySlot` 用例保留 |
| `isCkqclawBootstrapTurn` | `src/ckqclaw-bootstrap.ts:13-20` | 仅 `tests/ckqclaw-bootstrap.test.ts`                                     | 删 import 与该 describe（8-46），结构资格用例保留                            |
| `MAIN_GROUP_FOLDER`      | `src/config.ts:25`               | `src` 零引用；3 个测试文件只在 `vi.mock` fixture 里出现，无 import/调用  | 不改测试（fixture 多一个 key 不影响行为）                                    |
| `withAgentContextSource` | `web/src/types.ts:161-169`       | 仅 `tests/frontend-agent-product-contract.test.ts`；`docs/` 有不改的记载 | 删 import 与 46-49 断言，`getAgentContextSource` 断言保留                    |

说明：任务书写「只有测试在调」；`MAIN_GROUP_FOLDER` 实际连测试也没有调用，只有 3 处 `vi.mock` fixture key（`tests/container-runner-host-mount.test.ts`、`tests/mcp-runtime-secret-boundary.test.ts`、`tests/thesis-36-single-dir-skills.test.ts`）。删除导出不影响这些 mock，按任务删除。

### B. 死回调链与接口成员

| 符号                      | 删除位置                                                                                                                                            | grep 证据                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `onMessage`               | `src/im-channel.ts:60`；`src/im-manager.ts:261-269`                                                                                                 | 除接口/包装外，仅 `tests/im-manager-channel-accounts.test.ts` 引用；无适配器读取 |
| `onNativeContextDetected` | `src/im-channel.ts:68-71`；`src/im-manager.ts:284-291`；`src/im-callbacks/channel-accounts.ts:39,119`；`src/im-callbacks/native-context.ts:323-333` | 除上述接线外零引用；`buildOnNativeContextDetected` 仅 `channel-accounts` 接线    |
| `resolveRegisteredGroup`  | `src/im-channel.ts:125-127`；`src/im-manager.ts:424-431`                                                                                            | 仅接口与包装                                                                     |
| `logout`                  | `src/im-channel.ts:148`                                                                                                                             | 无实现、无 `.logout()` 调用；`/api/.../logout` 路由走 `disconnectChannelAccount` |
| `sendChatAction`          | `src/qq.ts:76`、`493-495`                                                                                                                           | 仅 `QQConnection` 声明与实现，零调用                                             |

测试处理：

- `tests/im-manager-channel-accounts.test.ts`：删除 `onMessage` 相关 424/438/450/460/467-472；`pauseInbound` 对其余回调的断言保留。follow-up 用仍存活的 `onNewChat` 补回 resume 后的正向断言。
- `tests/thesis-31-im-callbacks-split.test.ts`：导出契约列表去掉 `buildOnNativeContextDetected`，列表断言本身保留。
- `tests/channel-binding-rest-contract.test.ts:103-105`：锚点已迁移到仍存活的真实调用 `src/im-callbacks/routing.ts:56`（`const upgraded = ensureNativeContextChannelMount(chatJid, group);`）；follow-up 追加 `if (!upgraded) return null;` 断言，保持原「探测失败即拒绝」的钉住强度。

### C. 未用局部变量与重复接口

| 位置                               | 变量                               | 处理                                                                                                                                      |
| ---------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `src/agent-builder.ts:188`         | `actor` 参数                       | 删参数；`src/ipc/builder-ops.ts` 去掉实参并保留 `requireAgentBuilderActor()`；`tests/thesis-37-single-scope-mcp.test.ts` 调用去掉实参对象 |
| `src/container-runner.ts:1928`     | `registeredJids` 参数              | 删参数；`src/index.ts:5830-5835` 去掉第 4 个实参                                                                                          |
| `src/feishu.ts:1027`               | `fetchBotOpenIdOnce`               | 从解构中删除，另两项仍在用                                                                                                                |
| `src/feishu.ts:1674`               | `checkConnectionHealth`            | 从解构中删除                                                                                                                              |
| `src/feishu.ts:1675`               | `reconnectWebSocket`               | 从解构中删除                                                                                                                              |
| `src/im-callbacks/gates.ts:34`     | `senderImId` 参数                  | 删参数与对应 `@param` 注释；回调类型仍保留两参，少参函数可赋值                                                                            |
| `src/qq-ws.ts:227`                 | `isResume` 参数                    | 删参数与 3 处实参（`qq-ws.ts` 两处 + `src/qq.ts:363`，第三处由 typecheck 发现）                                                           |
| `src/routes/agent-profiles.ts:297` | `user`                             | 删整行；`AuthUser` 仍被 106 行使用                                                                                                        |
| `src/routes/agent-profiles.ts:631` | `user`                             | 删整行                                                                                                                                    |
| `src/routes/agents.ts:83`          | `imGroup` 参数                     | 删参数与 977/999/1202 三处实参                                                                                                            |
| `src/wechat-poller.ts:217`         | `getLongpollTimeoutMs`             | 从解构中删除；input 类型字段保留                                                                                                          |
| `src/ipc/file-delivery.ts:36-41`   | 本地 `IpcChannelOutboxDeliveryRef` | 删本地副本与上方注释，改为 `import type { ... } from './delivery-deps.js'`                                                                |

## 6. 执行前的确认项与处置（v1.1 订正）

1. allow 扩展 `src/ipc/builder-ops.ts`、`src/index.ts`：已声明并按推荐项执行；确认问答未收到答复，提交 `4954db7` 中完整可见。用户随后批准 follow-up 订正。
2. `channel-binding-rest-contract.test.ts` 锚点迁移到 `routing.ts:56`：已按推荐项执行；follow-up 追加拒绝分支断言。
3. `im-manager-channel-accounts.test.ts` 的 `onMessage` 断言：已随死回调删除；follow-up 用仍存活的 `onNewChat` 补回 resume 正向断言。

## 7. 方法与门禁

1. 每删一个符号前 grep 全仓（`src/`、`web/src/`、`container/agent-runner/src/`、`tests/`、`scripts/`、`docs/`，含字符串与动态注册），交付时贴搜索式与结果。
2. 按 A → B → C 实施，每组后 `make typecheck`。
3. 整批：`npm run verify` 6/6；`node scripts/check-scope.mjs`；`git diff --check`。
4. 交付四门禁证据（测试、类型检查、构建、diff 范围）、净减行数（生产/测试分开）、`git diff --stat`、跳过项与剩余风险。

## 8. 回滚

工作树内 `git reset --hard 1c07bf797e848fc5775cf16d8ea0cf1e84e43d6d`（未提交前）；若已提交，回退本批提交（`4954db7` 及 follow-up）即可。分支与工作树保留给用户验收，不 push、不合并。
