# THESIS-35 运行时结构去用户维度

| 字段          | 值                                                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态          | 已完成                                                                                                                                                                                                                                                                                |
| 领取人 / 分支 | ZCode 会话 / `claude/thesis-35-drop-per-user-runtime`（worktree `.claude/worktrees/thesis-35`）                                                                                                                                                                                       |
| 优先级        | P2                                                                                                                                                                                                                                                                                    |
| 类型          | 裁减（多用户运行时结构）                                                                                                                                                                                                                                                              |
| 依赖          | THESIS-19、20、22（`src/im-manager.ts`、`src/index.ts`）、34（WebSocket 过滤依赖归属判断）                                                                                                                                                                                            |
| 阻塞          | 28 至 31                                                                                                                                                                                                                                                                              |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 35 行                                                                                                                                                                                                                                       |
| 预计改动路径  | `src/im-manager.ts`、`src/web.ts`、`src/group-broadcast-acl.ts`（删除）、`src/index.ts`（启动循环）、`src/capability-lock.ts`、`src/channel-pairing.ts`、`src/web-context.ts`、`web/src/hooks/useDisplayMode.ts`、`web/src/utils/task-run-idempotency.ts`、`tests/**`、`web/tests/**` |
| 需用户决策    | 否（方案 P2 已定）                                                                                                                                                                                                                                                                    |
| 来源          | 方案 P2、§8.2                                                                                                                                                                                                                                                                         |

## 目标

运行时不再按用户分组：IM 连接只按渠道账号管理，WebSocket 不再按用户过滤，启动时不再遍历用户，锁与配对码不再带用户键。

## 现状（`607d1b6`）

| 结构                         | 位置                                                                                                                             | 约行数       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| IM 管理器"用户→渠道"两级映射 | `src/im-manager.ts` 54–55、138–157、246–280、535–541、922–951、958–982（`userId` 138 处）                                        | ~100（净减） |
| WebSocket 按用户过滤         | `src/group-broadcast-acl.ts`（64 行，整文件）；`src/web.ts` 1128–1153、1185–1211、1571–1629、2228–2261（`allowedUserIds` 21 处） | ~110         |
| 启动时 `listUsers()` 循环    | `src/index.ts` 4261–4283（为每个用户保证主工作区）、4477–4485（按已连接用户同步群）。旧 IM 投影与迁移循环归 THESIS-22            | ~90          |
| 锁与配对的用户键             | `src/capability-lock.ts:9`（`user:{id}`）、`src/channel-pairing.ts` 25–26、`src/im-manager.ts` 221、237、509                     | ~45          |
| 前端按用户的本地存储键       | `web/src/hooks/useDisplayMode.ts` 9–10、`web/src/utils/task-run-idempotency.ts` 11–12                                            | ~10          |

测试：`tests/im-manager-owner-fallback.test.ts`（256）、`tests/group-broadcast-acl.test.ts`（135）、`tests/capability-lock.test.ts`（70，多用户部分），以及 `tests/capability-runtime-mutation.test.ts` 81–120。

## 非目标

- 渠道多账号保留：IM 管理器的键从"用户 + 渠道"收成"渠道账号"，不是收成"每种渠道一个"。
- 旧数据行没有 `channel_account_id` 时按渠道类型找默认账号的路径保留（`src/im-manager.ts` 930–937 的 provider 查找部分）。
- 不改 IM 侧访问控制。

## 行为变化（须写进交付记录）

- 现在若某工作区的 owner 无法解析，相关广播会被丢弃；改后广播发给所有已登录会话（只有一个账号）。

## 执行前核实

- `src/web.ts` 的 WebSocket 鉴权（Cookie 会话、Origin 校验）与按用户过滤是两件事，鉴权保留，只删过滤。
- 列出 `src/im-manager.ts` 每个对外方法的调用方，确认去掉 `userId` 参数后签名的连锁改动范围。

## 实现步骤（TDD）

1. **Red**：两个渠道账号同时在线时消息各自路由正确（回归）；WebSocket 新消息广播到已登录会话；`group-broadcast-acl` 与 `allowedUserIds` 零出现；能力锁不再有 `user:` 键。
2. **Green**：按"现状"逐项改；删除或改写上列测试。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：浏览器里发消息能实时看到回复；在 IM 里发消息，Web 端实时出现；停用再启用一个渠道账号能重连；重启服务后渠道自动连上。

## 风险与回滚

- 回滚：`git revert <提交号>`。

## 交付记录

- 交付提交：本提交（立项 `2129ef6`、实现 `1c17894`、审查处置 `ed3d70c`）；分支 `claude/thesis-35-drop-per-user-runtime`，基线 `85d3663`。
- 改动范围：IM 连接池从“用户→渠道”收成“渠道账号”一级映射，`IMConnectionManager` 全部方法去 `userId`（`connectFeishu`/`connectQQ`/`connectWeChat`、`syncAllFeishuGroups()`、`getConnectedChannelTypes()`、`isChannelAccountConnected(type, accountId)` 等）；WebSocket 删除 `allowedUserIds` 与 `src/group-broadcast-acl.ts`，`safeBroadcast` 只保留会话鉴权；启动不再 `listUsers()`，改用 `getActiveAccount()` 保证主工作区，群同步一次全量；能力锁改 `ACCOUNT_CAPABILITY_LOCK_KEY`；配对码按渠道账号绑定（`generatePairingCode(accountId)`、`verifyPairingCode` 返回 `accountId`）；`buildOnNewChat`/`buildIsChatAuthorized`/`matchesChannelAccountAuthorization`/`buildOnPairAttempt`/`learnDirectMessageOwners` 去用户身份比对；删除零调用的 `buildFeishuBotAddedHandler`；WebDeps 删 `getFeishuChatInfo`、`syncUserImGroups`→`syncImGroups`、`fetchLiveChatInfo` 去 `userId`；任务 IM 广播去 `userId` 首参；前端 localStorage 键去用户 id；`docs/ACL-MATRIX.md`、`CLAUDE.md` 同步。
- 逐条验收：
  1. `npm run verify` 6/6 全绿（376 文件，3126 通过 / 23 跳过，31.1s）；`node scripts/check-scope.mjs` 58 路径通过；`docs:check` 165 个 Markdown 通过。
  2. `git grep -n -E "getGroupAllowedUserIds|allowedUserIds|userCapabilityLockKey|getConnectedUserIds|syncUserImGroups" -- src` 零结果；`src/im-manager.ts` 无 `userId`；新增契约测试 16 条与源码扫描共同锁定。
  3. 两个渠道账号同时在线：入站 JID 各自作用域、出站按 `#account:` 路由、跨账号不借用（`tests/thesis-35-drop-per-user-runtime.test.ts`、`tests/channel-account-jid-e2e.test.ts`、`tests/im-manager-owner-fallback.test.ts`）。
  4. WebSocket：`new_message`、`group_created`、`channel_account_status` 在两个不同用户会话下都送达；`channel_account_status` 无 `userId` 字段；未登录/过期会话仍关闭（契约测试 + `tests/channel-account-status-ws.test.ts`、`tests/group-created-ws.test.ts`）。
  5. 能力锁无 `user:` 键（`ACCOUNT_CAPABILITY_LOCK_KEY = 'account'`）；配对码跨账号不能消费（`matchesPairingAccount` 矩阵 + `tests/channel-admission.test.ts`）。
  6. 文档同步：`docs/ACL-MATRIX.md` 顶部与 §1.3、`CLAUDE.md` §8。
- 行为变化：① WS 广播不再因 owner 无法解析而丢弃，改为发给所有已登录会话；② `group_created` 无 owner 的启动默认组也广播；③ `channel_account_status` 全员接收且消息体去掉 `userId`；④ `active_run_snapshot`/`stream_snapshot` 不再按用户过滤；⑤ 前端旧按用户 localStorage 键不复用（显示模式回落 `chat`，未确认 Run Now 幂等键一次性失效）；⑥ `buildOnNewChat` 的凭据转移判断从“前 owner 是否仍有同类型连接”改为“前一渠道账号是否仍连接”；⑦ 带显式绑定的 IM 群现在也刷新群名；⑧ 账号连接只接受同账号配对码（旧无账号码兼容路径消失，生产无影响）。
- 与 issue 的偏差：见 [plan §9](../thesis-35-drop-per-user-runtime-plan.md)。要点——实际 58 文件、生产净减 558 行 / 测试净增 154 行；超 plan 自设 30 文件/1000 行阈值未中途拆分（签名迁移不可分割，待用户追认）；范围声明增列 `src/routes/config.ts`、`src/im-channel.ts`、`src/im-chat-transfer.ts`；入站账号 enabled 闸门与 JID 作用域解耦；`buildOnNewChat` 同账号重连不改绑。
- 审查：规格审查“有条件通过”（Critical 0 / Major 2 / Minor 10）、质量审查“有条件通过”（Critical 0 / Major 2 / Minor 10）；两个 Major 已抽纯函数并补矩阵，Minor 除转移分支 `channel_account_id` 与 snapshot 断连用例登记外均已处置。结论见 `docs/审查记录.md`。
- 剩余风险：转移分支不更新 `channel_account_id`（基线既有，影响仅 legacy 无账号行）；未补 `active_run_snapshot`/`stream_snapshot` 断连重连行为用例；遗留多账号库中其他 active 账号可看到第一个账号的运行时数据（方案 v1.1 已接受）；用户禁用不再阻断已启用渠道账号的连接（状态变更路径不可达，单账号下等价）。
- 未实机验收：待用户重启后冒烟——浏览器发消息实时回复、IM 发消息 Web 实时出现、停用/启用渠道账号重连、重启服务后渠道自动连上。
