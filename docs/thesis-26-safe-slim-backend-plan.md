# 任务立项：THESIS-26 安全瘦身（后端）

> 立项日期：2026-11-27｜base：`85d3663`（main tip）｜分支：`claude/thesis-26-safe-slim-backend`
> 来源：[docs/issues4/THESIS-26-safe-slim-backend.md](issues4/THESIS-26-safe-slim-backend.md)、[personal-slim 方案 P7、§7.1](issues4/task-personal-slim-plan.md)
> 执行方式：完整档；与 THESIS-35 并行（26 对 35 ⚠️，冲突面限于 `.gatescope.json`、`docs/issues4/README.md`、方案台账与审查记录；合入冲突时后合入方 rebase）。

## 0. 需求采访结论

- **目标**：删除不改变行为的死代码与重复代码（issue 清单 B2–B8），生产代码约 −660 行，接口、日志文案、数据库 schema 与迁移链不变。
- **完成条件**：B2/B3 删除的符号在 `src/`、`container/agent-runner/src/` 零出现；B5–B8 抽出的共享实现各只有一份并有单测；`npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；交付记录给出改前改后的 `src/` 行数。
- **约束**：方案 §3 八条裁剪原则与四条硬约束；不改任何行为、接口、日志文案；不拆文件（THESIS-28 至 33）；不改 `src/index.ts`（B1 已移 THESIS-28）；不动 THESIS-18 已删项；不读写 `data/`；不改 schema、迁移链与 `CURRENT_SCHEMA_VERSION`；不新增依赖。
- **需用户决策 D-S2（已拍板）**：用户选 **③ 本包不开 `noUnusedLocals`/`noUnusedParameters`，留给 THESIS-28**。执行前实测 `tsc --noEmit --noUnusedLocals` 共 75 处，其中 57 处在 `src/index.ts`（B1 范围）；本包开启会让 verify 因非目标文件直接变红。`noUnusedParameters` 牵动大量接口实现签名，两案均不建议开。因此本包**不改 `tsconfig.json`**。
- **无界面变化，不需要人工冒烟**（issue 验收第 3 条）。

## 1. 执行前核实（base `85d3663`）

### 1.1 B2 零引用导出

| 符号                           | 位置                                                        | 复核结论                                             |
| ------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------- |
| `createSerializedAsyncTrigger` | `container/agent-runner/src/workspace-memory-context.ts:47` | 全仓零引用（定义处除外），唯一调用者随旧 runner 删除 |
| `SCHEDULER_POLL_INTERVAL`      | `src/config.ts:9`                                           | 全仓零引用                                           |
| `escapeCsvField`               | `src/utils.ts:40`                                           | 全仓零引用；CSV 导出功能已删除，注释不再是意图信号   |

用 AST/文本扫描复核：当前 `src/`、`container/agent-runner/src/`、`shared/` 中**只有这三个导出**的标识符总出现次数为 1。其余"仅文件内引用"的导出（如各 IPC input 接口）属只差 `export` 关键字的 API 面收窄，不在 B2 估算内，本包不动。

### 1.2 B3 仅测试可达的生产函数

| 符号 / 模块                                                            | 生产引用 | 测试引用              | 处理与测试改写                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | -------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/db.ts` `updateTaskRunNotification`                                | 0        | 3 处 / 1 文件         | 删除。其中两处改用 `claimNextTaskRunNotification` + `completeTaskRunNotificationAttempt`；"coarse success 不能掩盖重试"用例只验证被删 API 的守卫，随函数删除并登记意图信号                                                                                                            |
| `src/db.ts` `updateTaskWorkspace`                                      | 0        | 1 处                  | 删除；routes-tasks 测试的 dirty workspace 前置改为直接建任务（软删除路由不读 `workspace_jid`）                                                                                                                                                                                        |
| `src/db.ts` `deleteTask`                                               | 0        | 2 处直接调用          | 删除；测试清理改用 `softDeleteTaskWithRevision` + `permanentlyDeleteTasksWithRevisions` 的小 helper                                                                                                                                                                                   |
| `src/db.ts` `claimTaskRunNotificationById`                             | 0        | 24 处 / 3 文件        | 删除；测试改用 `claimNextTaskRunNotification` 并断言 `runId` 等于目标（被删包装的注释明说面向测试）                                                                                                                                                                                   |
| `src/db.ts` `deleteAllSessionsForFolder`                               | 0        | 1 处                  | 删除；测试改用既有 `deleteWorkspaceSessions`                                                                                                                                                                                                                                          |
| `src/db.ts` `deleteSessionsByProviderId`                               | 0        | 8 处 / 2 文件         | 删除；测试改用生产在用的 `deleteSessionsByProviderIdAroundCommit(..., () => undefined)`，共享核心仍被覆盖                                                                                                                                                                             |
| `src/db.ts` `getAgentChannelMount`                                     | 0        | 13 处 / 5 文件        | 删除；测试改用 `listAgentChannelMountsForProfile`/`ByWorkspace` 后按 `channel_jid` 查找                                                                                                                                                                                               |
| `src/db.ts` `clearSenderAllowlist`                                     | 0        | 5 处 / 1 文件         | 删除；没有路由/命令暴露的"owner-locked 逃生舱"，专用 describe 随函数删除，登记意图信号                                                                                                                                                                                                |
| `src/channel-reliability-store.ts` `deleteChannelCursor`               | 0        | 2 处                  | 删除；CAS 删除用例随函数删除                                                                                                                                                                                                                                                          |
| `src/channel-reliability-store.ts` `getChannelInboxItem`               | 0        | 4 处                  | 删除；断言改为行为断言（被忽略/已完成的消息不可再 claim）                                                                                                                                                                                                                             |
| `src/channel-reliability-store.ts` `claimNextChannelTurnRun`           | 0        | 4 处                  | 删除；测试改用 `claimChannelTurnRunById`（测试已知 turn id）                                                                                                                                                                                                                          |
| `src/channel-reliability-store.ts` `hasUncertainChannelOutbox`         | 0        | 2 处                  | 删除；改用 `getUncertainChannelOutboxForTurn(turnId).length > 0`                                                                                                                                                                                                                      |
| `src/channel-reliability-store.ts` `claimNextChannelOutbox`            | 0        | 7 处                  | 删除；测试改用 `claimChannelOutboxById`（测试已知 outbox id）                                                                                                                                                                                                                         |
| `src/channel-reliability-store.ts` `scanChannelReliabilityNonterminal` | 0        | 7 文件                | **保留**：模块头注释写明"供启动恢复/巡检"的运维入口；7 个测试文件用它观察非终态。登记为意图信号，不属 issue 的 5 个                                                                                                                                                                   |
| `src/memory-store.ts` `getWorkspaceMemoryStore`                        | 0        | 4 处                  | 删除；重建测试改用 `listWorkspaceMemoryItems`/`getWorkspaceMemoryItem` 与 owner projection 断言，store id 不等的内部断言降级为行为断言                                                                                                                                                |
| `src/memory-store.ts` `hasRecallableWorkspaceMemoryCanonicalKey`       | 0        | 2 处                  | 删除；改用 `listWorkspaceMemoryItems` 断言无 item 写入                                                                                                                                                                                                                                |
| `src/script-runner.ts` `getActiveScriptCount`                          | 0        | 3 处                  | 删除；唯一消费者是 revocation 测试                                                                                                                                                                                                                                                    |
| `src/script-runner.ts` `terminateScriptsForOwner`                      | 0        | 2 处                  | 删除；单账号后无权力撤销调用方；专用 revocation 测试随之删除（含 Windows skip 说明），登记意图信号                                                                                                                                                                                    |
| `src/script-runner.ts` `runScript` 的 `ownerId` 选项                   | 仅写     | 1 处                  | 随 `terminateScriptsForOwner` 删除；`src/task-scheduler.ts` 调用点去掉 `ownerId` 参数，行为不变                                                                                                                                                                                       |
| `container/agent-runner/src/ipc-delivery.ts` 7 个导出                  | 0        | 1 文件 / 约 14 条用例 | 删除 `isHealthyInputTurnCompletion`、`IpcTurnOutputCorrelation`、`resolveLogicalQueryInputTurnId`、`partitionIpcMessagesForLogicalTurn`、`shouldAcceptIpcMessagesDuringQuery`、`serializeIpcInputMessage`、`requeueIpcInputMessages`；对应测试随函数删除（旧 runner 语义，Pi 未接入） |
| `src/channel-admission.ts` `evaluateChannelAdmission` 及两个入参类型   | 0        | 3 条                  | 删除；生产 QQ/微信已各自内联，共享函数行为与生产分叉；3 条测试随函数删除，登记意图信号                                                                                                                                                                                                |

### 1.3 B4 IPC 依赖接口重复

- `IpcWatcherDeps`（`src/ipc/watcher.ts:226`）、`IpcSendMessageInput`（`message-delivery.ts`）、`IpcSendImageInput`（`image-delivery.ts`）逐字段重复声明 19 个回调/依赖；`IpcChannelOutboxDeliveryRef` 在三个文件各有一份。
- 方案：新增 `src/ipc/delivery-deps.ts`，定义 `IpcDeliveryDeps`（19 项共享依赖）、`IpcSendItem`（两条投递分支共用的请求字段）与 `IpcChannelOutboxDeliveryRef`；`IpcWatcherDeps extends IpcDeliveryDeps` 只保留 watcher 专有字段；`IpcSendMessageInput extends IpcSendItem, IpcDeliveryDeps`；`IpcSendImageInput extends IpcSendItem, IpcSendImageDeps`，其中 `IpcSendImageDeps = Pick<IpcDeliveryDeps, 12 个键>`。只动类型，不产生运行时导入。

### 1.4 B5 `src/routes/files.ts` 重复路径校验前置段

- 当前完全同形的前置段：`download`、`preview`、`content` 三个处理器逐字相同（取 `jid`/`encodedPath` → `getRegisteredGroup` 404 → `getFileRootOverride` → base64url 解码 → `validateAndResolvePath` → `exists` 404）；`edit` 多一个 `isSystemPath` 403；`open-directory` 从 body 取路径且 404 文案为 `Directory not found`；`delete` 只做解码后委托 `deleteFile`。
- 方案：新增 `src/file-route-paths.ts`（src 根，避免 `routes/` 被 docs:check 要求进 API.md），提供
  - `getFileRootOverride(group)`（从 routes 迁出，list/upload 等仍复用）；
  - `decodeBase64UrlPath(encodedPath)`；
  - `resolveFilePath(group, relativePath)`（内部调 `validateAndResolvePath`）。
    五个处理器按原顺序调用（edit 保留 `isSystemPath` 在 resolve 之前），状态码与文案逐字不变。

### 1.5 B6 函数体完全相同的副本

| issue 项                                                   | 复核结论                                                                                                                                                                                   | 处理                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| `runtimeMutationFailure`（mcp-servers ≡ skills）           | **已不存在于 skills.ts**（角色/能力路由精简后只剩 mcp-servers 一份）                                                                                                                       | 无需改动，登记为 issue 已过时项                                     |
| `getRuntimeJidsForTargets` ≡ `collectWorkspaceRuntimeJids` | 两函数体逐字相同，均在各自文件内调用 `getWorkspaceRuntimeJids`；`admin-host-only-runtime.ts` 已从 `agent-profile-runtime.ts` import 类型                                                   | 导出 `collectWorkspaceRuntimeJids`，删除 admin 侧副本并改用共享实现 |
| `formatElapsed`（feishu ≡ qq）                             | 两函数体逐字相同（feishu 模块函数；qq 类静态方法），各有一处调用                                                                                                                           | 移入 `src/utils.ts`，两处改为 import                                |
| `sendFile`（feishu ≡ wechat）                              | **函数体已分叉**：feishu 走 30MB 限制 + `file.create` + `sendToFeishu`；wechat 走 context_token + CDN upload + `ilink/bot/sendmessage`，且分属 `feishu-outbound.ts` / `wechat-outbound.ts` | 不合并；强行抽公共壳会改变错误语义与日志，登记为 issue 已过时项     |

### 1.6 B7 `src/memory-store.ts` 更新与遗忘的孪生事务

`updateWorkspaceMemoryItem` 与 `forgetWorkspaceMemoryItem` 的三段结构逐字相同：

1. 幂等重放查询 + operation/item/hash 冲突判定；
2. 修订冲突预检；
3. 尾部 `bumpStore → appendVersion → (trim/tombstone) → replaceFts → appendAuditEvent → 写 mutation request`。

方案：抽三个内部 helper：

- `replayMemoryMutation(...)`：三段共用的幂等重放；
- `assertMemoryRevision(...)`：修订/已删预检；
- `finishMemoryMutation(...)`：store 版本、版本行、FTS、审计与 mutation request 收尾，tombstone 用可选回调注入。
  create 的幂等语义不同（查 `create_idempotency_key` 而非 mutation request），保持原样。

### 1.7 B8 图片 MIME→扩展名映射

| 位置                                            | 当前映射                   | 落盘扩展名回退 |
| ----------------------------------------------- | -------------------------- | -------------- |
| `src/avatar-upload.ts:29`                       | jpeg/png/gif/webp          | 拒绝未知类型   |
| `src/feishu-inbound-attachments.ts:177`、`:227` | jpeg/png/gif/webp/bmp/tiff | `.jpg`         |
| `src/qq-media.ts:50`                            | jpeg/png/gif/webp          | `.jpg`         |
| `src/wechat-media.ts:161`                       | jpeg/png/gif/webp          | `.jpg`         |
| `src/wechat-outbound.ts:283`                    | jpeg/png/gif/webp          | `.jpg`         |

方案：新增 `src/image-mime.ts`：

- `IMAGE_MIME_EXTENSIONS`（4 项，头像/QQ/微信共用）；
- `FEISHU_IMAGE_MIME_EXTENSIONS`（6 项，含 bmp/tiff）；
- `imageExtensionForMime(mime, map = IMAGE_MIME_EXTENSIONS): string`（回退 `.jpg`）。
  头像仍用 4 项映射做白名单，不得因合并而接受 bmp/tiff。`tests/no-duplicate-helpers-contract.test.ts` 中"头像 MIME map 只在 avatar-upload.ts"的源码断言改为"映射只在 `src/image-mime.ts` 定义，avatar-upload 引用它"，意图不变。

### 1.8 测试面与契约

- `tests/no-duplicate-helpers-contract.test.ts`：头像 MIME map 断言改指向共享文件；新增 `formatElapsed`、`collectWorkspaceRuntimeJids` 单一实现断言。
- `tests/ipc-type-bidirectional-contract.test.ts`：只读 `src/ipc/watcher.ts`/`task-dispatch.ts` 的分支文本，B4 不改分支名，预期不受影响；实现后实跑确认。
- 多文件测试需要机械改写：`task-notification-wake`、`task-runs-v2`、`task-scheduler-contract`、`session-provider-binding`、`canonical-workspace-mirrors`、`feishu-allowlist-backfill`、`routes-agent-profiles`、`schema-v46-migration`、`agent-profiles-db`、`provider-switch-session`、`routes-tasks-contract`、`routes-groups-rebuild-memory`、`routes-workspace-memory`、`channel-reliability-store`、`channel-outbox-delivery`、`script-runner-revocation`、`agent-runner-ipc-delivery`、`channel-admission`、`routes-files-*`（如有）。

## 2. 方案（TDD）

### 2.1 Red

新增 `tests/thesis-26-safe-slim-backend.test.ts`：

1. **B2/B3 否定断言**：遍历 `src/`、`container/agent-runner/src/` 的 `.ts` 源码，断言 §1.2 删除清单中的每个标识符零出现（`IpcChannelOutboxDeliveryRef` 除外，它是 B4 的共享类型）。
2. **B4 结构断言**：`src/ipc/delivery-deps.ts` 定义唯一的 `IpcDeliveryDeps`；`IpcSendMessageInput`/`IpcSendImageInput` 通过 `extends`/`Pick` 引用它；三个文件不再各自声明 `IpcChannelOutboxDeliveryRef`。
3. **B5 行为断言**：`decodeBase64UrlPath` 对 UTF-8 路径往返；`resolveFilePath` 拒绝 `..`/绝对路径（与 `validateAndResolvePath` 同语义）；host `customCwd` 作为根。
4. **B6 行为/结构断言**：`formatElapsed(999/1000/59999/60000/61000)` 的输出；`collectWorkspaceRuntimeJids` 只有一份定义、admin 模块引用它。
5. **B7 行为断言**（表征）：update/forget 用同一幂等键重放返回 `replayed: true`、修订不变、只多一条版本；tombstone 只在 forget 写入。base 上应通过。
6. **B8 行为断言**：基础映射 4 项、feishu 映射 6 项、未知类型回退 `.jpg`；avatar 白名单不含 bmp/tiff。

### 2.2 Green

按 §1 逐项删除/合并；同步改写 §1.8 测试。删除符号的测试按"改测公共路径 → 无公共路径则随函数删除"处理，逐条在交付记录登记。

### 2.3 Refactor / 门禁

- `npm run verify` 六步；`node scripts/check-scope.mjs`。
- 行数对比：`find src -name '*.ts' | xargs wc -l`（base 107,659）与 `git diff --numstat` 的生产/测试净增减，写入交付记录。
- 不改 `tsconfig.json`、`src/index.ts`、schema/迁移链。

## 3. 任务拆解

| #   | 任务                       | 主要文件                                                                                                                                                                           | 独立验收                                              |
| --- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| T1  | 立项与 Red                 | plan、`.gatescope.json`、issue/README 状态、新增 `tests/thesis-26-safe-slim-backend.test.ts`                                                                                       | 否定/结构断言在 base 按预期红；B7 表征用例绿          |
| T2  | B2/B3.1 DB                 | `src/db.ts` 及 8 个测试文件                                                                                                                                                        | 8 个访问器零出现；改写后的状态机用例通过              |
| T3  | B3.2 存储/脚本/准入/Runner | `channel-reliability-store.ts`、`memory-store.ts`、`script-runner.ts`、`task-scheduler.ts`、`channel-admission.ts`、runner `ipc-delivery.ts`、`workspace-memory-context.ts` 及测试 | 5+2+2+7+1 个符号零出现；对应行为仍被公共路径覆盖      |
| T4  | B4 IPC 依赖                | `src/ipc/delivery-deps.ts`、`watcher.ts`、`message-delivery.ts`、`image-delivery.ts`                                                                                               | 共享接口唯一；typecheck 通过；IPC 双向契约通过        |
| T5  | B5/B6/B8 共享化            | `file-route-paths.ts`、`routes/files.ts`、`agent-profile-runtime.ts`、`admin-host-only-runtime.ts`、`utils.ts`、两个 streaming card、`image-mime.ts`、5 个渠道/头像文件            | 单一实现断言与行为用例通过；头像白名单不变            |
| T6  | B7 事务收敛                | `memory-store.ts`                                                                                                                                                                  | update/forget 表征用例通过；幂等与 tombstone 行为不变 |
| T7  | 门禁与交付                 | 全范围                                                                                                                                                                             | verify 六步全绿；check-scope 通过；三处状态同步       |

回滚点：base `85d3663`；纯删除与等价合并，回滚为 `git revert <提交号>`。

## 4. 范围声明（`.gatescope.json` allow）

`.gatescope.json`、`docs/thesis-26-safe-slim-backend-plan.md`、`docs/issues4/THESIS-26-safe-slim-backend.md`、`docs/issues4/README.md`、`docs/issues4/task-personal-slim-plan.md`、`docs/审查记录.md`、`src/config.ts`、`src/utils.ts`、`src/db.ts`、`src/memory-store.ts`、`src/channel-reliability-store.ts`、`src/channel-admission.ts`、`src/script-runner.ts`、`src/task-scheduler.ts`、`src/admin-host-only-runtime.ts`、`src/agent-profile-runtime.ts`、`src/avatar-upload.ts`、`src/feishu-inbound-attachments.ts`、`src/qq-media.ts`、`src/wechat-media.ts`、`src/wechat-outbound.ts`、`src/feishu-streaming-card.ts`、`src/qq-streaming-card.ts`、`src/image-mime.ts`、`src/file-route-paths.ts`、`src/ipc/delivery-deps.ts`、`src/ipc/watcher.ts`、`src/ipc/message-delivery.ts`、`src/ipc/image-delivery.ts`、`src/routes/files.ts`、`src/routes/mcp-servers.ts`、`container/agent-runner/src/workspace-memory-context.ts`、`container/agent-runner/src/ipc-delivery.ts`、`tests/**`。

与 issue "预计改动路径"的差异：未列 `src/routes/skills.ts`（重复函数已不存在）、`src/feishu.ts`/`src/wechat.ts`（`sendFile` 已分叉且迁至 outbound 模块）；新增 `src/image-mime.ts`、`src/file-route-paths.ts`、`src/ipc/delivery-deps.ts` 与 `src/task-scheduler.ts`（删除 `ownerId` 写点）；`tsconfig.json` 按 D-S2 不改。

## 5. 验收条件

1. B2/B3 删除清单中的符号在 `src/`、`container/agent-runner/src/` 零出现；B5–B8 共享实现各只有一份并有单测。
2. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
3. 行为、接口、日志文案不变：现有行为测试除本 plan §1.2 登记的"随函数删除"用例外全部保留；改写用例逐条在审查记录说明。
4. 交付记录给出改前（107,659 行）改后的 `src/` 行数与生产/测试净增减；实际值偏离 issue 估算 −660 时如实说明，不作为通过条件。
5. 无界面变化，不需要人工冒烟。

## 6. 非目标

- 不改 `tsconfig.json`（D-S2 ③；`noUnusedLocals` 留 THESIS-28）。
- 不改 `src/index.ts`（B1 归 THESIS-28）、不拆 `src/index.ts`/`src/db.ts`（THESIS-28 至 33）。
- 不改数据库 schema、迁移链、`CURRENT_SCHEMA_VERSION`；不动 `data/`。
- 不清理 issue 清单之外的死代码（§1.1 的"仅文件内 export"、`scanChannelReliabilityNonterminal` 等意图信号保留）。
- 不合并已分叉的 `sendFile`，不恢复 `runtimeMutationFailure` 在 skills 的副本。
- 不推送、不合并 main。

## 7. 风险与回滚

- **测试改写面**：B3 涉及 18 个测试文件；机械改写后用全量 `make test` 验证，删除的用例逐条登记理由，避免"为让测试变绿而删断言"。
- **状态机语义**：`claimTaskRunNotificationById`/`claimNextChannel*` 改为按 id claim 后，ledger 的租约/幂等断言必须保持；改写时保留 `runId`/`id` 断言与时间参数。
- **B5 路径校验顺序**：edit 的 `isSystemPath` 必须在 resolve 之前，download/preview/content 的 404 文案与顺序不变；新增行为用例覆盖 traversal 与 missing file。
- **B8 头像白名单**：只复用 4 项基础映射，feishu 的 bmp/tiff 不得进入头像接受集。
- **B4 类型环**：共享文件只含类型导入；`import type` 在编译后擦除，避免 watcher ↔ delivery 运行时环。
- **并行 35**：双方都改 `.gatescope.json`、`docs/issues4/README.md`、方案台账与审查记录；THESIS-35 同时改 `src/ipc/{watcher,message-delivery,image-delivery}.ts`（去 `broadcastToOwnerIMChannels` 的 userId 参数与调用点）。后合入方 rebase，保留两边章节与签名；26 不改 `src/index.ts`/`src/web.ts`/`src/im-manager.ts`。
- 回滚：`git revert <提交号>`；无数据、schema 与外部依赖变更。

## 8. 执行偏差

### 8.1 行数与估算

- 实际（含审查处置后工作树）：`src/` 107,659 → **107,095**（−564）；runner 7,428 → **7,284**（−144）；生产合计 **−708**；`tests/` 84,503 → **84,450**（−53，含新增审查用例）。issue 估算生产 −660，实际 −708；测试估算"小"，实际净减 53 行。
- B4 实测净减约 −167（新共享文件 +144，三处原接口 −311），高于 issue 的 ~100。
- B5 实测净减约 −7（新 helper 31 行，路由侧只合并了 4 段完整前置段与 5 处解码/根目录片段），远低于 issue 的 ~80；未为凑行数把 delete/open-directory 的不同前置强行并入。
- B7 实测净减约 −49（三个 helper 骨架约 100 行抵掉重复段），低于 issue 的 ~70。
- 实现提交 `8ebc434` 的提交信息写"生产 src −539"，是按当时 `git diff --numstat` 的口径；审查改用 `find src` 实测后为 −564（含审查处置的 channel-reliability 简化）。交付记录以实测为准。

### 8.2 B3 测试改写与意图信号

- `updateTaskRunNotification` 的 3 处测试：1 处（cancelled 后不可领）改为 `claimNextTaskRunNotification` 为 undefined；2 处（partial/all-failed 摘要、coarse success 守卫）随函数删除。摘要写入/读回仍由 `tests/task-notification-receipt.test.ts`、`tests/task-scheduler-contract.test.ts` 覆盖；coarse success 守卫只存在于被删 API，生产 claim/complete 路径不暴露状态-only 写入。
- `claimTaskRunNotificationById` 的 24 处调用改为 `claimNextTaskRunNotification`；因测试共享库会残留可领取 run，`tests/task-runs-v2.test.ts` 与 `tests/routes-tasks-contract.test.ts` 改为**每个用例重建临时库**（替代 plan §1.2 的"软删+永久删 helper"），保证 targeted claim 语义确定。`task-notification-wake`/`task-scheduler-contract` 保持共享库，默认顺序与 shuffle 抽查均通过。
- `script-runner-revocation.test.ts` 整文件删除；`runScript` 的 `ownerId` 选项与 `activeScriptRuns`/计数状态一并删除，`src/task-scheduler.ts` 调用点去参。AbortSignal 语义仍由 `tests/script-runner-abort.test.ts` 覆盖；revocation 测试里的 Windows `/bin/sh` 硬编码跟进候选随文件删除，未另立 issue。
- `claimNextChannelTurnRun`/`claimNextChannelOutbox` 的注释原写"Kept on purpose (ISSUE-21 B1)"；本包按 THESIS-26 清单删除，视为新决策覆盖 ISSUE-21 B1。删除后 `claimChannelTurnRun`/`claimChannelOutbox` 的 `provider`/`accountId` 过滤与参数已无调用方可达，审查后一并删除，只保留按 id claim。
- `scanChannelReliabilityNonterminal` 按意图信号保留；`getChannelInboxItem` 的测试改用 `recordChannelInbox` 重复分支读回（测试注释已说明写入口语义）。
- `routes-workspace-memory` 的保留键断言在首轮实现里误用 `listWorkspaceMemoryItems`（该访问器排除保留键，断言恒假）；审查后改用 `getCkqclawOwnerAddressMemoryItem(...).item` 的 null 断言，能发现"400 但已落库"的回归。
- 审查后补：B7 幂等重放/版本/tombstone 计数用例；B5 绝对路径拒绝用例；B6 `formatElapsed`/`collectWorkspaceRuntimeJids` 单一实现断言。

### 8.3 B6 过时项与范围外

- `runtimeMutationFailure` 在 `src/routes/skills.ts` 的副本已不存在（仅 mcp-servers 一份），不属本包。
- `sendFile` 的飞书/微信实现已分叉（30MB + `file.create` vs context_token + CDN），未合并。
- `src/ipc/file-delivery.ts` 仍有第四份 `IpcChannelOutboxDeliveryRef` 结构副本；不在本包 allow，登记为 THESIS-28（B1）之后的顺手项。
- `tests/schema-v46-migration`、`canonical-workspace-mirrors` 的 mount 负向断言以硬编码 workspace jid 查询；正向断言可部分抵消，未加 raw 行数前置，登记为残余测试风险。

### 8.4 审查结论

- 规格符合性：有条件通过（Critical 0 / Major 2 / Minor 4）。Major 1（B5/B6/B7 用例缺失）与 Major 2（保留键断言恒假）已在审查处置提交中修复；Minor 已修或登记。
- 代码质量：有条件通过（Critical 0 / Major 1 / Minor 7）。Major（同一恒假断言）已修；Minor 2（未用 import）、Minor 3（claim 死参数）已修；其余登记（见审查记录）。
- 终验：`npm run verify` 6/6 全绿；`node scripts/check-scope.mjs` 通过；无人工冒烟（无界面变化）。

### 8.5 并行与交付

- 与 THESIS-35 的 `git merge-tree` 预演冲突 5 个文件：`.gatescope.json`、`docs/issues4/README.md`、`src/ipc/{watcher,message-delivery,image-delivery}.ts`。合并时保留双方 allow/索引，IPC 三文件取"共享 deps 结构 + 35 去掉 userId 参数"的组合，并重跑 `tests/ipc-*`、`task-notification-*`。
- 已按用户指示合入 main：合并提交 `0dc4133`；未推送。
