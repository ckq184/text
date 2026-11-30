# THESIS-31 index.ts 拆分（四）：IM 连接回调与渠道重载实施计划

> 来源：[THESIS-31](issues4/THESIS-31-index-split-im-callbacks.md)、[personal-slim 方案 P7、§7.2](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-30 已合入 main（`3df16f1`，含 THESIS-29 基座）；THESIS-19 至 30、32、34 至 37 中会改 `src/index.ts` 的包均已合入。
> 基线：`e63bdfa`（开工前 HEAD，回滚点）。基线 `npm run verify` 6/6 全绿（44.9s）；`npm run test` 383 文件 3,193 通过 / 23 跳过（22.26s）；`npx tsc --noEmit --noUnusedLocals` 为既有 9 条，均不在 `src/index.ts`。
> 分支 / 工作树：`claude/thesis-31-index-split-im-callbacks` / `.claude/worktrees/thesis-31`。
> 版本：v1.1（2026-11-30，交付：补规模、执行偏差与审查处置；复核结论见 `docs/审查记录.md`）。

## 1. 目标与完成条件

把 IM 连接建立时注入的回调、渠道账号重载与绑定健康检查从 `src/index.ts` 搬到 `src/im-callbacks/**`，只搬代码，不改行为。

完成条件：

1. 下列 24 个函数及 2 个模块状态从 `src/index.ts` 移除，改由 `src/im-callbacks/**` 定义（按模块见 D1）：
   - 连接与自动会话：`buildOnNewChat`、`resolveAutoImWorkspace`、`createAutoImConversationAgent`、`buildOnBotRemovedFromGroup`；
   - 授权与配对：`buildIsChatAuthorized`、`resolveRegisteredWorkspaceJid`、`buildOnPairAttempt`；
   - 原生线程与飞书话题：`resolveOrCreateNativeThreadAgent`、`isUsableFeishuContextBinding`、`findActiveFeishuContext`、`resolveFeishuConversationPlanForMessage`、`ensureNativeContextChannelMount`、`buildOnNativeContextDetected`；
   - 路由回调：`buildResolveEffectiveChatJid`、`buildOnAgentMessage`；
   - 入站闸门与跟进：`shouldProcessGroupMessage`、`isGroupOwnerMessage`、`isSenderAllowedInGroup`、`handleIncomingFollowUp`、`handleFollowUpCardAction`、`handleCardInterrupt`；
   - 渠道账号：`resolveChannelAccountWorkspace`、`reloadChannelAccountById`；
   - 健康检查：`imHealthCheckFailCounts`、`IM_HEALTH_CHECK_FAIL_THRESHOLD`、`checkImBindingsHealth`。
2. 被搬函数体、日志文案、错误码逐字不变；仅依赖注入带来的 host 调用、import 组织与健康检查计数读写方式发生变化。
3. 新模块不反向 import `src/index.ts`；index 内部依赖经 `src/im-callbacks/host.ts` 注入（D2），健康检查计数明确由 health 模块复位（D3）。
4. 读源码文本的契约测试改读新文件，断言内容不变；新增结构契约测试锁定拆分边界、模块归属与接线（D4、D5）。
5. `src/index.ts` 顶部职责导览同步新路径（D6）。
6. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`docs:check` 通过。
7. **人工冒烟（用户）**：把机器人拉进一个新飞书群并 @ 它；QQ 或微信私聊配对；在设置页停用再启用一个渠道账号，确认重连。

## 2. 执行前核实（base `e63bdfa`）

| 项                     | 核实结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 基线门禁               | `npm run verify` 6/6 全绿，44.9s；`npm run test` 383 文件 3,193 通过 / 23 跳过，22.26s；`tsc --noEmit --noUnusedLocals` 9 条（`feishu.ts`、`qq-streaming-card.ts`、`routes/agent-profiles.ts`、`wechat-poller.ts`），`src/index.ts` 为 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 连接回调簇位置         | `src/index.ts:9309-10479`：`buildOnNewChat` 至 `handleCardInterrupt` 连续一段，含自动 IM 会话、入群/移除、授权、配对、原生线程、话题路由、agent 消息与闸门，约 1,171 行；issue 的 `248c7cb` 行号已漂移到符号名                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 渠道账号重载           | `resolveChannelAccountWorkspace`（:10481-10489）、`reloadChannelAccountById`（:10498-10747）；两者之间夹着 `disconnectChannelAccountById`（:10491-10496），不在本次范围，原地保留                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 健康检查               | `imHealthCheckFailCounts`（:1233）、`IM_HEALTH_CHECK_FAIL_THRESHOLD`（:1253）、`checkImBindingsHealth`（:11626-11715）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| index 内部依赖         | 21 项需注入：`isAdminHostOnlyPolicyActive`、`registerGroup`、`removeImGroupRecord`、`markThreadMapWorkspace`、`shuttingDown`、`queue`（`closeStdin`/`enqueueTask`/`sendMessage`/`getActiveQueryId`/`interruptQuery`）、`processAgentConversation`、`invokeActiveRouteAdmission`、`advanceNextPullCursorOnly`、`createIpcDeliveryTarget`、`collectPersistedReferencedMessageIds`、`collectMessageImages`、`activeAgentAdmissionHooks`、`EMPTY_CURSOR`、`promoteFollowUp`、`cancelFollowUp`、`interruptAndRunFollowUp`、`resolveEffectiveFolder`、`dispatchImCommand`（`handleCommand(imCommandRuntime, ...)`）、`ensureFeishuSyncScheduler`、`unbindImGroup`                                                                                                                |
| 领域模块依赖           | 其余均为现成模块：`db.js`、`host-state.js`、`channel-address.js`、`channel-admission.js`、`channel-mount-service.js`、`channel-native-context.js`、`feishu-conversation-policy.js`、`im-audience-policy.js`、`im-manager.js`、`im-channel.js`、`web.js`、`group-owner.js`、`channel-account-*.js` 等，可直接 import                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 读源码文本测试         | 13 个既有测试（D4）：`channel-unbind-default-contract`（健康检查切片）、`feishu-channel-account-owner`（reload 切片）、`channel-account-startup-contract`（reload 内 feishu 分支与 legacy 负断言）、`channel-binding-rest-contract`（native mount 调用）、`im-owner-gate`（transfer 分支与 `buildOnPairAttempt` 切片）、`wechat-account-runtime-contract`（微信分支三段切片）、`thesis-22-im-config-single-source`（`isSenderAllowedInGroup` 切片）、`thesis-35-drop-per-user-runtime`（owner 构建器函数体）、`issue21-registered-leftovers`（自动会话日志）、`no-duplicate-helpers-contract`（`resolveWorkspaceJid` 收敛）、`thesis-29-im-commands-split`（runtime/分发接线）、`thesis-30-im-delivery-split`（复位切片边界）、`wechat-context-token-wiring`（token 装配） |
| `no-duplicate-helpers` | 钉死的 helper 均不在本簇；本包不新增同名 helper。`EMPTY_CURSOR` 仍由 index 单一持有、经 host 传入，不复制常量                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 并行关系               | `docs/issues4/README.md` 3.1 第 31 行：与 THESIS-33 ✅ 可并行（33 改 `src/db.ts` / `src/db/**`，本包只经既有 `db.js` 导出，不重叠）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

## 3. 设计决定

**D1 文件切分（`src/im-callbacks/`）。**

| 文件                  | 内容                                                                                                                                                                                                        |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host.ts`             | `ImCallbacksHost` 窄接口与 `setImCallbacksHost` / `getImCallbacksHost`；沿用 `setWebDeps`、`setImDeliveryHost` 的模块级注入模式                                                                             |
| `new-chat.ts`         | `buildOnNewChat`、`resolveAutoImWorkspace`、`createAutoImConversationAgent`、`buildOnBotRemovedFromGroup`                                                                                                   |
| `authorization.ts`    | `buildIsChatAuthorized`、`resolveRegisteredWorkspaceJid`、`buildOnPairAttempt`                                                                                                                              |
| `native-context.ts`   | `resolveOrCreateNativeThreadAgent`、`isUsableFeishuContextBinding`、`findActiveFeishuContext`、`resolveFeishuConversationPlanForMessage`、`ensureNativeContextChannelMount`、`buildOnNativeContextDetected` |
| `routing.ts`          | `buildResolveEffectiveChatJid`、`buildOnAgentMessage`                                                                                                                                                       |
| `gates.ts`            | `shouldProcessGroupMessage`、`isGroupOwnerMessage`、`isSenderAllowedInGroup`、`handleIncomingFollowUp`、`handleFollowUpCardAction`、`handleCardInterrupt`                                                   |
| `channel-accounts.ts` | `resolveChannelAccountWorkspace`、`reloadChannelAccountById`                                                                                                                                                |
| `health.ts`           | `imHealthCheckFailCounts`、`IM_HEALTH_CHECK_FAIL_THRESHOLD`、`checkImBindingsHealth`、`clearImHealthCheckFailureCount`                                                                                      |

**D2 宿主动作注入。** 新模块不 import `src/index.ts`。`host.ts` 暴露最小注入面：

```ts
interface ImCallbacksHost {
  isAdminHostOnlyPolicyActive(): boolean;
  registerGroup(jid: string, group: RegisteredGroup): void;
  removeImGroupRecord(jid: string, reason: string): void;
  markThreadMapWorkspace(targetMainJid?: string): void;
  shuttingDown(): boolean;
  queue: Pick<
    GroupQueue,
    'closeStdin' | 'enqueueTask' | 'sendMessage' | 'getActiveQueryId' | 'interruptQuery'
  >;
  processAgentConversation(chatJid: string, agentId: string): Promise<void | boolean>;
  invokeActiveRouteAdmission(
    folder: string,
    sourceJid: string | null,
    receipt: IpcDeliveryReceipt | undefined,
    runtimeAgentId?: string,
  ): IpcPrePublishAdmission | false;
  advanceNextPullCursorOnly(jid: string, cursor: MessageCursor): void;
  createIpcDeliveryTarget(chatJid: string, messages: Array<...>): IpcDeliveryTarget | undefined;
  collectPersistedReferencedMessageIds(chatJid: string, messages: NewMessage[]): Set<string>;
  collectMessageImages(chatJid: string, messages: NewMessage[], options?: {...}): Array<{ data: string; mimeType: string }>;
  activeAgentAdmissionHooks: Map<string, (sourceJid?: string | null, inputTurnId?: string) => void>;
  emptyCursor: MessageCursor;
  promoteFollowUp(chatJid: string, messageId: string, expectedRunId: string): FollowUpActionResult;
  cancelFollowUp(chatJid: string, messageId: string): FollowUpActionResult;
  interruptAndRunFollowUp(chatJid: string, messageId: string, expectedRunId: string): FollowUpActionResult;
  resolveEffectiveFolder(jid: string): string | undefined;
  dispatchImCommand(chatJid: string, command: string, senderImId?: string, mentions?: ImMention[]): Promise<string | null>;
  ensureFeishuSyncScheduler(): void;
  unbindImGroup(jid: string, reason: string): boolean;
}
```

`src/index.ts` 在 `imCommandRuntime` 之后、任何连接建立之前调用一次 `setImCallbacksHost(...)`；`dispatchImCommand` 转发 `handleCommand(imCommandRuntime, ...)`，`emptyCursor` 直接传现有 `EMPTY_CURSOR` 引用。被搬函数只在运行期调用 getter，模块加载期不触达。

**D3 健康检查计数迁移。** `imHealthCheckFailCounts` 与阈值移入 `health.ts`；index 内四处复位（`resetImFailureCounters`、`unbindImGroup`、`removeImGroupRecord`、Web `clearImFailCounts`）改为 `clearImHealthCheckFailureCount(jid)`，清理时机与键不变。`imSendFailCounts` 的归属不动（已在 im-delivery/send.ts）。

**D4 契约测试改读新路径。** 13 个既有测试按新文件重接，断言原文保留：

- `tests/channel-unbind-default-contract.test.ts`：健康检查切片改读 `src/im-callbacks/health.ts`；
- `tests/feishu-channel-account-owner.test.ts`：reload 切片改读 `src/im-callbacks/channel-accounts.ts`；
- `tests/channel-account-startup-contract.test.ts`：reload 内 `connected && provider === 'feishu'` 与 `ensureFeishuSyncScheduler()` 改读 `channel-accounts.ts`，其余仍读 index；
- `tests/channel-binding-rest-contract.test.ts`：`ensureNativeContextChannelMount` 调用断言改读 `native-context.ts`；
- `tests/im-owner-gate.test.ts`：凭据 transfer 分支改读 `new-chat.ts`，`buildOnPairAttempt` 切片改读 `authorization.ts`；
- `tests/wechat-account-runtime-contract.test.ts`：三段微信分支切片改读 `channel-accounts.ts`；
- `tests/thesis-22-im-config-single-source.test.ts`：`isSenderAllowedInGroup` 切片改读 `gates.ts`；
- `tests/thesis-35-drop-per-user-runtime.test.ts`：四个 owner 构建器按所在新文件逐个读取，判据（无 `userId`）不变；
- `tests/issue21-registered-leftovers.test.ts`：自动 IM 会话日志改读 `new-chat.ts`，并保留 index 无重复日志的守卫；
- `tests/no-duplicate-helpers-contract.test.ts`：`resolveWorkspaceJid` 调用点改读 `authorization.ts`，仍断言 index 无私自实现；
- `tests/thesis-29-im-commands-split.test.ts`：`onCommand` 接线改读 `channel-accounts.ts`，index 侧断言 host `dispatchImCommand`；
- `tests/thesis-30-im-delivery-split.test.ts`：复位切片终点加起始偏移，避免前置 import 命中同名标识符；
- `tests/wechat-context-token-wiring.test.ts`：微信 token 装配改读 `channel-accounts.ts`。

**D5 新增结构契约。** `tests/thesis-31-im-callbacks-split.test.ts`（先写，红）：

1. `src/index.ts` 不再定义 24 个函数、不再声明 2 个健康检查状态；
2. D1 的文件→函数/符号映射成立；
3. `src/im-callbacks/**` 不出现 `from '../index`；
4. index 从新模块 import 实际使用的符号（`createAutoImConversationAgent`、`resolveRegisteredWorkspaceJid`、`reloadChannelAccountById`、`checkImBindingsHealth`、`clearImHealthCheckFailureCount`、`setImCallbacksHost`）；
5. `setImCallbacksHost({ ... })` 已接线，且包含 `unbindImGroup`、`removeImGroupRecord`、`dispatchImCommand`、`processAgentConversation`；
6. index 的四处健康计数复位改为 `clearImHealthCheckFailureCount`。

**D6 文档同步。** `src/index.ts` 顶部导览把"渠道事件处理器构建"标为已迁至 `src/im-callbacks/**`；`CLAUDE.md` 无本簇路径描述，不需要改。

## 4. 改动范围

| 文件                                                 | 改动                                                           |
| ---------------------------------------------------- | -------------------------------------------------------------- |
| `src/index.ts`                                       | 删迁出簇约 1,516 行；新增 6 个 import、host 接线、4 处计数复位 |
| `src/im-callbacks/host.ts`                           | 新建：注入接口与 setter/getter                                 |
| `src/im-callbacks/new-chat.ts`                       | 新建：新会话与自动 IM 会话                                     |
| `src/im-callbacks/authorization.ts`                  | 新建：授权、配对与工作区 JID 解析                              |
| `src/im-callbacks/native-context.ts`                 | 新建：原生线程、飞书话题与 mount                               |
| `src/im-callbacks/routing.ts`                        | 新建：effective JID 与 agent 消息回调                          |
| `src/im-callbacks/gates.ts`                          | 新建：入站闸门、跟进与卡片中断                                 |
| `src/im-callbacks/channel-accounts.ts`               | 新建：渠道账号默认工作区与重载                                 |
| `src/im-callbacks/health.ts`                         | 新建：绑定健康检查与失败计数                                   |
| `tests/thesis-31-im-callbacks-split.test.ts`         | 新建：结构契约                                                 |
| `tests/channel-unbind-default-contract.test.ts`      | 切片改读新文件（D4）                                           |
| `tests/feishu-channel-account-owner.test.ts`         | 切片改读新文件（D4）                                           |
| `tests/channel-account-startup-contract.test.ts`     | 切片改读新文件（D4）                                           |
| `tests/channel-binding-rest-contract.test.ts`        | 切片改读新文件（D4）                                           |
| `tests/im-owner-gate.test.ts`                        | 切片改读新文件（D4）                                           |
| `tests/wechat-account-runtime-contract.test.ts`      | 切片改读新文件（D4）                                           |
| `tests/thesis-22-im-config-single-source.test.ts`    | 切片改读新文件（D4）                                           |
| `tests/thesis-35-drop-per-user-runtime.test.ts`      | 切片改读新文件（D4）                                           |
| `tests/issue21-registered-leftovers.test.ts`         | 日志切片改读新文件 + index 残留守卫（D4）                      |
| `tests/no-duplicate-helpers-contract.test.ts`        | `resolveWorkspaceJid` 收敛断言改读新文件（D4）                 |
| `tests/thesis-29-im-commands-split.test.ts`          | `onCommand`/host 分发接线断言改读新文件（D4）                  |
| `tests/thesis-30-im-delivery-split.test.ts`          | 复位切片终点加起始偏移（D4）                                   |
| `tests/wechat-context-token-wiring.test.ts`          | 微信 token 装配切片改读新文件（D4）                            |
| `docs/thesis-31-index-split-im-callbacks-plan.md`    | 本文件                                                         |
| `docs/issues4/THESIS-31-index-split-im-callbacks.md` | 状态、领取人与交付记录                                         |
| `docs/issues4/README.md`                             | 索引表状态                                                     |
| `docs/审查记录.md`                                   | 审查与复核记录（交付时）                                       |
| `.gatescope.json`                                    | 本任务范围声明                                                 |

## 5. 非目标

- 不改任何连接/授权/配对/路由/闸门/跟进/重载/健康检查行为、日志文案、错误码、消息键与去重键。
- 不搬 `disconnectChannelAccountById`、`markThreadMapWorkspace`、`resolveEffectiveFolder`、`ensureFeishuSyncScheduler`、`unbindImGroup`、`removeImGroupRecord`、`promoteFollowUp` / `cancelFollowUp` / `interruptAndRunFollowUp` 与 follow-up 队列核心。
- 不搬 `processGroupMessages`、`runAgent` / `processAgentConversation`、IPC 结算、主循环、启动恢复。
- 不重命名 db/host-state 访问器，不引入新依赖，不改 DB schema 与对外 API。
- 不清理既有未用局部（基线 9 条，均在本包外）。
- 不触碰 THESIS-33 的 `src/db.ts` / `src/db/**`。

## 6. 实现步骤（TDD）

1. **Red**：新增 `tests/thesis-31-im-callbacks-split.test.ts`，此时 `src/im-callbacks/**` 不存在、index 仍定义全部符号，用例失败。
2. **Green**：按 D1 建目录并搬运；`host.ts` 接线；index 改 import 与 4 处计数复位。
3. **契约测试重接**：按 D4 改 13 个既有测试的读取路径，保留断言原文。
4. **import 清理**：用 fresh `npx tsc --noEmit --noUnusedLocals` 对比基线，只删本包搬空造成的 `src/index.ts` 未用 import。
5. **文档与门禁**：同步 index 导览；`npm run verify` + `node scripts/check-scope.mjs`。
6. **审查**：按 AGENTS.md 完整档，两轮独立会话（规格符合性 / 代码质量）+ 修复复核，结论追加 `docs/审查记录.md`。

## 7. 风险与回滚

- **注入面漏项**：函数体内残留 index 局部名会直接 typecheck 失败（新模块没有这些名字），由 `ImCallbacksHost` 或领域模块 import 兜住。
- **初始化顺序**：`setImCallbacksHost` 在模块加载期、`main()` 之前执行；所有 getter 调用都在运行期，未配置时抛错是显式失败。
- **循环依赖**：`native-context.ts → authorization.ts`、`channel-accounts.ts → new-chat/authorization/native-context/routing/gates` 均为单向；`src/im-callbacks/**` 反向 import 由结构契约钉死。
- **计数复位语义**：健康检查计数从 index 移到 health 模块，四处复位必须逐一改到，避免 unbind/remove 后计数残留导致误删。
- **契约测试误改**：只改读取路径与切片跨文件边界，不断言内容。
- 回滚：`git revert <提交号>`；立项回滚点 `e63bdfa`。

## 8. 交付记录

- 提交：立项 `9f69ef7`、实现 `f5b96b6`、审查处置 `df7a095`、复核加固 `9b8dbf1`、交付 `a57ed2b`；合入 `d785fc4`（`--no-ff`，无冲突）。分支 `claude/thesis-31-index-split-im-callbacks`，工作树 `.claude/worktrees/thesis-31`；未推送。
- 搬运范围：24 个函数 + 2 个健康检查状态，按 D1 分入 `src/im-callbacks/{host,new-chat,authorization,native-context,routing,gates,channel-accounts,health}.ts`（1,857 行）。逐函数与 base `e63bdfa` 比对：17 个原文完全一致，9 个仅有 `export`、host 解构、`../types.js` 路径与 `shuttingDown()`/`dispatchImCommand(...)` 注入差异；日志文案、错误码、判断条件、副作用顺序无变化；函数级注释逐字保留。
- 行数：`src/index.ts` 11,718 → 10,169（−1,549）。生产 src +2,003 / −1,695（净 +308，含 8 个新模块 1,857 行与 index 导入/接线）；测试 +349 / −53（净 +296）；文档与声明 +206 / −22。本轮四个拆分包合计：`src/index.ts` 15,036 → 10,169（−4,867；THESIS-28 −1,139、29 −1,132、30 −1,047、31 −1,549）。
- 依赖接线：`ImCallbacksHost` 21 项，`queue`/`activeAgentAdmissionHooks` 传同一实例、`emptyCursor` 传原 `EMPTY_CURSOR` 引用、`shuttingDown` 为运行期 getter；`setImCallbacksHost` 在模块加载期、`main()` 前执行，所有读取都在回调调用时。健康检查计数移入 `health.ts`，index 四处复位改为 `clearImHealthCheckFailureCount(jid)`；`disconnectChannelAccountById` 等非目标原地保留。
- 契约测试：新增 `tests/thesis-31-im-callbacks-split.test.ts` 7 用例；13 个既有测试改读新路径/切片并按需补最小断言（D4 补记 5 个）；审查处置强化接线断言为块内切片 + 逐项校验、`stripComments` 先剥行注释，复核后再对接线切片剥注释。
- 门禁（交付前）：`npm run verify` 6/6 全绿（384 文件 3,200 通过 / 23 跳过，38.3s）；`node scripts/check-scope.mjs` 27 路径通过；`docs:check` 174 个 Markdown 通过；`tsc --noEmit --noUnusedLocals` 仍为基线 9 条（均在包外）。
- 合入：main `d785fc4`（`--no-ff`，无冲突；合并树 `npm run verify` 6/6 全绿（384 文件 3,200 通过 / 23 跳过，34.1s）、`check-scope` 28 路径、`docs:check` 174 个 Markdown；未推送）。
- 审查：规格符合性有条件通过（Critical 0 / Major 1 / Minor 4）→ 修复后复核通过；代码质量有条件通过（Critical 0 / Major 1 / Minor 6）→ 修复后复核通过；复核结论通过（Critical 0 / Major 0 / Minor 0），1 条残留观察已在交付提交加固。详见 `docs/审查记录.md`。
- 未实机验收：待用户冒烟——把机器人拉进一个新飞书群并 @ 它；QQ 或微信私聊配对；在设置页停用再启用一个渠道账号，确认重连。

## 9. 执行偏差与审查处置

- **规模与行号**：issue 的 `248c7cb` 锚点已漂移，实际搬迁 1,516 行（不含新模块导入），少于 issue 估算的约 1,800 行；index 落在 10,169，符合“约 10k”目标。
- **Host 项数**：计划 §2 初稿写 19 项，实际 `ImCallbacksHost` 21 项（`queue` 与 `EMPTY_CURSOR` 各算 1）；v1.1 已修正。
- **新增复位入口**：`clearImHealthCheckFailureCount` 是为替代 index 直接删除计数 Map 而新增的小函数（同 THESIS-30 的 `clearImSendFailureCount`），行为为恰好一次 `delete`。
- **EMPTY_CURSOR 不复制**：计划初稿考虑在新模块复制常量；实现改为经 host 传原引用，保持单一来源。
- **测试数量**：立项预估 8 个既有测试；实现中发现另外 5 个源码扫描测试会被搬迁影响（`issue21-registered-leftovers`、`no-duplicate-helpers-contract`、`thesis-29-im-commands-split`、`thesis-30-im-delivery-split`、`wechat-context-token-wiring`），共改 13 个，均只改读取路径/切片或补最小断言。
- **`tests/thesis-30-im-delivery-split.test.ts`**：给复位切片终点加起始偏移，避免未来 import 行先命中同名标识符；属计划外的最小健壮性编辑，不改变原断言内容。
- **审查处置（`df7a095`）**：Major 为接线正则跨 182k 字符命中 `setImDeliveryHost`，改为 `setImCallbacksHost({`→`\n});` 块内逐项校验（复核用删除 `emptyCursor`/`processAgentConversation` 两个变异确认可翻红）；`stripComments` 改先剥行注释，消除 `ipc/*` 造成的 13,139 字符盲区；启动契约 legacy 负断言扩到 `channel-accounts.ts`；`issue21` 补 index 残留守卫；`buildOnNewChat` host 读取移入回调调用时；host 报错文案对齐；删除 main 内悬空的 reload 注释。
- **复核后加固**：复核指出接线切片本身可被注释满足，交付提交对 `wiring` 也应用 `stripComments`，并单跑结构契约 7 用例通过。
- **登记延后**：`definesFunction` 不识别字符串/模板内的伪声明；当前 `src/index.ts` 与新模块均无 `/*` 字面量，风险可忽略。
