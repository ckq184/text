# THESIS-26 安全瘦身（后端）

| 字段          | 值                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态          | 已完成                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 领取人 / 分支 | claude/thesis-26-safe-slim-backend                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 优先级        | P2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 类型          | 死代码与重复代码                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 依赖          | THESIS-19、20、34（都改 `src/db.ts`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 阻塞          | 28 至 33                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 26 行                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 预计改动路径  | `src/db.ts`、`src/config.ts`、`src/utils.ts`、`src/ipc/{watcher,message-delivery,image-delivery}.ts`、`src/routes/{files,mcp-servers,skills}.ts`、`src/memory-store.ts`、`src/channel-reliability-store.ts`、`src/script-runner.ts`、`src/admin-host-only-runtime.ts`、`src/agent-profile-runtime.ts`、`src/feishu-streaming-card.ts`、`src/qq-streaming-card.ts`、`src/feishu.ts`、`src/wechat.ts`、`src/feishu-inbound-attachments.ts`、`src/qq-media.ts`、`src/wechat-media.ts`、`src/wechat-outbound.ts`、`src/avatar-upload.ts`、`container/agent-runner/src/{workspace-memory-context,ipc-delivery}.ts`、新的共享 helper 文件、`tests/**`；D-S2 选 ① 时加 `tsconfig.json` |
| 需用户决策    | 已拍板：D-S2 选 ③（本包不开 `noUnusedLocals`，留 THESIS-28）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 来源          | 方案 P7、§7.1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## 目标

删除不改变行为的死代码与重复代码，约 −660 行生产代码。

## 清单（`ca4ebce` 调查，`248c7cb` 复核；执行时逐项 `git grep -w` 再核实）

| #   | 项                                         | 位置                                                                                                                                                                                                                                                                                                                                                                                         | 估算 |
| --- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| B2  | 零引用导出                                 | `createSerializedAsyncTrigger`（runner `workspace-memory-context.ts:47`）、`SCHEDULER_POLL_INTERVAL`（`src/config.ts:19`）、`escapeCsvField`（`src/utils.ts:40`）；THESIS-19 未覆盖的其余零引用项                                                                                                                                                                                            | ~40  |
| B3  | 仅测试可达的生产函数                       | `src/db.ts` 的 `updateTaskRunNotification`、`updateTaskWorkspace`、`deleteTask`、`claimTaskRunNotificationById`、`deleteAllSessionsForFolder`、`deleteSessionsByProviderId`、`getAgentChannelMount`、`clearSenderAllowlist`；`src/channel-reliability-store.ts` 5 个；`src/memory-store.ts` 2 个；`src/script-runner.ts` 2 个；runner `ipc-delivery.ts` 约 97 行；`evaluateChannelAdmission` | ~380 |
| B4  | IPC 依赖接口重复声明                       | `src/ipc/watcher.ts` 的 `IpcWatcherDeps` 与 `message-delivery.ts`、`image-delivery.ts` 互相重述，改为 `Pick<>`                                                                                                                                                                                                                                                                               | ~100 |
| B5  | `src/routes/files.ts` 重复的路径校验前置段 | 五处相同前置段抽一个函数                                                                                                                                                                                                                                                                                                                                                                     | ~80  |
| B6  | 函数体完全相同的副本                       | `runtimeMutationFailure`（`src/routes/mcp-servers.ts:198` ≡ `src/routes/skills.ts`）、`getRuntimeJidsForTargets` ≡ `collectWorkspaceRuntimeJids`、`formatElapsed`（`src/feishu-streaming-card.ts:453` ≡ `src/qq-streaming-card.ts`）、`sendFile`（`src/feishu.ts` ≡ `src/wechat.ts`）                                                                                                        | ~60  |
| B7  | `src/memory-store.ts` 更新与遗忘的孪生事务 | 约三段相同结构                                                                                                                                                                                                                                                                                                                                                                               | ~70  |
| B8  | 6 份图片 MIME→扩展名映射                   | `src/feishu-inbound-attachments.ts`（两处）、`src/qq-media.ts`、`src/wechat-media.ts`、`src/wechat-outbound.ts`、`src/avatar-upload.ts`                                                                                                                                                                                                                                                      | ~40  |

B3 要把对应测试改为测公共路径或随函数删除；被删函数若有专门测试写明设计意图，按"意图信号"先报告。

> v1.1：原 B1（`src/index.ts` 等文件的未用 import 与局部变量，约 −140 行）移到 THESIS-28，本包不再改 `src/index.ts`。

## 非目标

- 不改任何行为、接口、日志文案。
- 不拆文件（THESIS-28 至 33）。
- 不动 issues3 THESIS-18 已删的项。

## 需用户决策（领取前拍板）

| #    | 问题                                                                                          | 选项                                        | 建议                                             |
| ---- | --------------------------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------ |
| D-S2 | 后端 `tsconfig.json` 是否开启 `noUnusedLocals`/`noUnusedParameters`，防止未用 import 再长回来 | ① 只开 `noUnusedLocals`；② 两个都开；③ 不开 | ①（`noUnusedParameters` 会牵动大量接口实现签名） |

开启属于类型检查配置变更，按宪法第 6 条须用户批准。

## 实现步骤（TDD）

1. **Red**：B2、B3 的符号在 `src/`、`container/agent-runner/src/` 零出现（否定断言）；B5 至 B8 抽出的共享函数各补一组单测。
2. **Green**：逐项删除与合并；按 D-S2 改 `tsconfig.json`。
3. 跑一遍读源码文本的契约测试（`tests/no-duplicate-helpers-contract.test.ts`、`tests/ipc-type-bidirectional-contract.test.ts` 等），被钉死定义文件的 helper 不移动。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. 交付记录给出改前改后的 `src/` 行数。
3. 无界面变化，不需要人工冒烟。

## 风险与回滚

- 纯删除与等价合并；回滚为 `git revert <提交号>`。

## 交付记录

**状态：已完成。** 立项 `27d1d17`，实现 `8ebc434`，审查处置随本节所在提交（`git log --oneline -1`）。

- **改动范围**：B2 删 `createSerializedAsyncTrigger`/`SCHEDULER_POLL_INTERVAL`/`escapeCsvField`；B3 删 db 8 个访问器、channel-reliability 5 个、memory-store 2 个、script-runner 2 个（含 ownerId 接线）、runner ipc-delivery 7 个旧语义导出、`evaluateChannelAdmission`；B4 新增 `src/ipc/delivery-deps.ts`（`IpcDeliveryDeps`/`IpcSendItem`/`IpcSendImageDeps`）并让 watcher/message/image 复用；B5 新增 `src/file-route-paths.ts`，download/preview/content/edit/open-directory 复用；B6 导出并复用 `collectWorkspaceRuntimeJids`，`formatElapsed` 移入 `src/utils.ts`；B7 抽 `replayMemoryMutation`/`assertMemoryRevision`/`finalizeMemoryMutation`；B8 新增 `src/image-mime.ts`，头像/QQ/微信/飞书 5 个落盘点复用。`runtimeMutationFailure` 与 `sendFile` 两项已过时（前者只剩一份、后者已分叉），未合并。测试改写为公共路径，并补契约/共享 helper/B7 幂等用例。
- **验收 1**：`npm run verify` 六步全绿；`node scripts/check-scope.mjs` 52 个路径通过（全在 `.gatescope.json` allow）。
- **验收 2**：`src/` 107,659 → **107,095**（−564）；runner 7,428 → **7,284**（−144）；生产合计 **−708**（issue 估算 −660）。测试 84,503 → **84,450**（−53，含新增审查用例）。
- **验收 3**：无界面变化，不需要人工冒烟。
- **四门禁证据**：
  - ① 测试：`npm run verify` 第 4 步 `npx vitest run` → 377 文件，3138 通过 / 23 跳过（最终数字见交付提交门禁输出）。
  - ② 类型检查：`npm run verify` 第 3 步 `make typecheck` 等价链（root/web/runner `tsc --noEmit`）全部退出 0；`tsc --noEmit --noUnusedLocals` 相对 base 无新增（`src/index.ts` 的 57 处留 THESIS-28）。
  - ③ 构建：`npm run verify` 第 5 步 `npm run build:all`（后端/web/runner）退出 0。
  - ④ 范围：`node scripts/check-scope.mjs` 52 路径通过；`git diff --stat 85d3663..HEAD` 见交付提交。
- **D-S2**：按用户拍板选 ③，本包不改 `tsconfig.json`；`noUnusedLocals` 留 THESIS-28。
- **审查**：规格符合性有条件通过（Critical 0 / Major 2 / Minor 4），代码质量有条件通过（Critical 0 / Major 1 / Minor 7）；两处 Major（保留键断言恒假、B5/B6/B7 用例缺失）已修，可修 Minor 已处置，其余登记于 `docs/审查记录.md` 与 plan §8。
- **风险/未做**：并行 THESIS-35 与本次在 `.gatescope.json`、`docs/issues4/README.md`、`src/ipc/{watcher,message-delivery,image-delivery}.ts` 共 5 个文件冲突，合并时取"共享 deps + 去 userId"组合并重跑 IPC 测试；`src/ipc/file-delivery.ts` 的第四份 `IpcChannelOutboxDeliveryRef` 副本留后续；已合入 main（`0dc4133`），未推送。
