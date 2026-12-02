# SLIM-08 拆出 GroupQueue 暂停与 IPC 回收支撑（审计 #8）实施计划

> 来源：用户任务书（2026-12-02），接 SLIM-07（已合入 main `3350380`）。
> 基线 / 回滚点：`3350380401e58b4e54bd0c7ffeea51b21d2cae66`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-08-group-queue-support` / `.claude/worktrees/slim-08`。
> 版本：v1.1（2026-12-02）。v1.1 处置：§4a 初稿遗漏任务书 §3 已列的
> 4 个 IPC 回调字段，补记后按实现回填基类行号（+12）；`isIpcDeliveryCommitEligibleFn`
> 因 `sendMessage` 仍直读，改为 protected（§4d-7）。均为实现中的可见性/清单
> 订正，不改变搬运范围与方法体。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（43.0s）。
> 锚点：审计报告行号 @ `1c07bf7`；`src/group-queue.ts` 自该 commit 未被
> SLIM-01~07 改动，逐符号复核后行号有效（见 §4）。

## 1. 目标

把 `src/group-queue.ts` 中「变更暂停族」与「IPC 投递回收族」的方法、字段
逐字搬入新建 `src/group-queue-support.ts` 的 `GroupQueueSupport` 抽象基类，
`GroupQueue extends GroupQueueSupport`。本批是纯搬运：方法体、token 分配、
别名清理顺序、计数、暂停/恢复/丢弃顺序、SQL（无）、日志、错误分支与文案
全部不变。依赖方向为 `group-queue.ts → group-queue-support.ts`，基类对
`group-queue.ts` 只有 `import type`，不存在运行时环。

## 2. 验收条件

1. `src/group-queue-support.ts` 新增 `export abstract class GroupQueueSupport`；
   `src/group-queue.ts` 为 `export class GroupQueue extends GroupQueueSupport`。
2. §4a/§4b 的方法与字段在基类中逐字存在，`group-queue.ts` 不再定义它们；
   原位置不留占位、注释或 re-export。
3. 基类模块对 `./group-queue.js` 只有一行 `import type`；
   `grep -n "from './group-queue.js'" src/group-queue-support.ts` 无运行时 import。
4. public 方法名、参数、返回类型不变；外部调用方（`src/index.ts`、`src/web.ts`、
   `src/task-scheduler.ts` 等）零改动。继承后的 public 方法仍可从 `GroupQueue`
   实例调用：`isGroupMutationPaused`、`blockGroupsForRuntimeSafety`、
   `unblockGroupsForRuntimeSafety`、`isGroupRuntimeSafetyBlocked`、
   `pauseGroupsForMutation`、`resumeGroupsAfterMutation`、
   `discardGroupsAfterMutation`、`setOnUnconsumedAgentIpc`、
   `setOnUnacknowledgedIpcDeliveries`、`setOnAbandonedIpcDeliveries`、
   `setIpcDeliveryCommitEligibilityChecker`、`markIpcInjectedMessage`、
   `acknowledgeIpcDeliveries`、`flushAcknowledgedIpcDeliveries`。
5. §4b 方法体逐字一致（含 `{ id: this.nextMutationPauseTokenId++ }`、
   `discardGroupsAfterMutation` 的别名/tombstone 顺序、`recoverUnconsumedIpc`
   的日志分支与重复 doc comment）；仅移动位置与可见性关键字变化。
6. 测试零改动；§9 列出的 15 个定向测试及
   `tests/conversation-agent-warm-lifecycle.test.ts` 全部通过。
7. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；全量测试数与
   基线一致（403 文件 / 3,324 通过 / 23 跳过）。
8. 生产净行数在 0 ~ +80 内（本批预计 +29，见 §8），改动文件数 ≤ 4
   （审查记录阶段为 5，均在 allow 内）。

## 3. 非目标（用户任务书 §6 逐条）

- 不改任何方法体逻辑：token 分配、别名清理、计数、暂停/恢复/丢弃顺序、
  logger 调用、错误分支全部逐字保留。
- 不搬 query 生命周期、stop/restart/runForGroup/runTask/enqueue/sendMessage。
- 不改 public 方法名、参数、返回类型；不改 `GroupQueue` 的导出方式。
- 不改 group-queue 的源码文本锚点：`MAX_RETRIES`、`BASE_RETRY_MS`、
  `setOnQueryStart`、`announceQueryStart`、`setOnQueryFinish`、
  `not.toContain('0o777')`、不含 `maxConcurrentContainersPerUser` /
  `setUserConcurrentLimitChecker`、不含 `closeAllActiveForCredentialRefresh`。
- 不改 `src/index.ts`、`src/web.ts`、`src/task-scheduler.ts` 等调用方。
- 不做格式化、不重命名、不调整基类方法顺序（按原文件顺序）。
- 不新增依赖、不新增抽象层。

## 4. 锚点与搬运清单（`src/group-queue.ts`，2,945 行 @ `3350380`）

### 4a. 字段（原 214 / 218–236）

| 字段                               | 原行    | 基类行 | 可见性变化                     |
| ---------------------------------- | ------- | ------ | ------------------------------ |
| `groups`                           | 214     | 31     | `private` → `protected`        |
| `waitingGroups`                    | 218     | 32     | `private` → `protected`        |
| `mutationPauseCounts`              | 219     | 33     | `private` → `private`          |
| `runtimeSafetyBlocks`（含注释）    | 220–224 | 34–38  | `private` → `private`          |
| `mutationPauseTokens`              | 225     | 39     | `private` → `private`          |
| `terminalDiscardMutationKeys`      | 226     | 40     | `private` → `protected`（§4d） |
| `mutationBaseKeyAliases`           | 227     | 41     | `private` → `private`          |
| `nextMutationPauseTokenId`         | 228     | 42     | `private` → `private`          |
| `mutationPreserveStopJids`         | 229     | 43     | `private` → `protected`（§4d） |
| `mutationStoppedFolders`           | 230     | 44     | `private` → `protected`（§4d） |
| `recentlyStoppedFolders`（含注释） | 231–236 | 45–50  | `private` → `protected`        |
| `onUnconsumedAgentIpcFn`           | 268–270 | 51–53  | `private` → `private`          |
| `onUnacknowledgedIpcDeliveriesFn`  | 271–273 | 54–56  | `private` → `private`          |
| `onAbandonedIpcDeliveriesFn`       | 274–276 | 57–59  | `private` → `private`          |
| `isIpcDeliveryCommitEligibleFn`    | 277–279 | 60–62  | `private` → `protected`（§4d） |

`RECENTLY_STOPPED_WINDOW_MS`（static，237）不进基类，继续留在 `GroupQueue`
（`isRecentlyStopped` 的实现在 `GroupQueue`，见 §5a）。

### 4b. 方法（按原文件顺序；行号含前置 doc comment）

| 方法                                     | 原行      | 行数 | 基类行  | 基类可见性 |
| ---------------------------------------- | --------- | ---- | ------- | ---------- |
| `getMutationBaseJid`                     | 324–331   | 8    | 75–82   | private    |
| `getMutationPauseKey`                    | 333–341   | 9    | 84–92   | protected  |
| `clearMutationAliasesForKeys`            | 343–347   | 5    | 94–98   | private    |
| `isMutationPaused`                       | 349–359   | 11   | 100–110 | protected  |
| `isGroupMutationPaused`                  | 361–368   | 8    | 112–119 | public     |
| `blockGroupsForRuntimeSafety`            | 370–388   | 19   | 121–139 | public     |
| `unblockGroupsForRuntimeSafety`          | 390–411   | 22   | 141–162 | public     |
| `isGroupRuntimeSafetyBlocked`            | 413–415   | 3    | 164–166 | public     |
| `isTerminalMutationDiscarded`            | 417–421   | 5    | 168–172 | protected  |
| `pauseGroupsForMutation`                 | 453–478   | 26   | 174–199 | public     |
| `resumeGroupsAfterMutation`              | 480–534   | 55   | 201–255 | public     |
| `discardGroupsAfterMutation`             | 536–580   | 45   | 257–301 | public     |
| `discardPendingTasks`                    | 582–595   | 14   | 303–316 | protected  |
| `setOnUnconsumedAgentIpc`                | 735–744   | 10   | 318–327 | public     |
| `setOnUnacknowledgedIpcDeliveries`       | 746–750   | 5    | 329–333 | public     |
| `setOnAbandonedIpcDeliveries`            | 752–759   | 8    | 335–342 | public     |
| `setIpcDeliveryCommitEligibilityChecker` | 761–765   | 5    | 344–348 | public     |
| `parkTaskForMutation`                    | 800–820   | 21   | 350–370 | protected  |
| `markIpcInjectedMessage`                 | 985–1002  | 18   | 372–389 | public     |
| `acknowledgeIpcDeliveries`               | 1004–1027 | 24   | 391–414 | public     |
| `flushAcknowledgedIpcDeliveries`         | 1029–1068 | 40   | 416–455 | public     |
| `resolveIpcInputDir`                     | 1440–1466 | 27   | 457–483 | protected  |
| `cleanupIpcSentinels`                    | 1708–1731 | 24   | 485–508 | protected  |
| `recoverUnconsumedIpc`                   | 1733–1785 | 53   | 510–562 | protected  |
| `recoverUnacknowledgedIpcDeliveries`     | 1787–1817 | 31   | 564–594 | protected  |
| `discardDeliveryIpcFiles`                | 1819–1850 | 32   | 596–627 | private    |
| `abandonUnacknowledgedIpcDeliveries`     | 1852–1876 | 25   | 629–653 | protected  |
| `hasRemainingIpcMessages`                | 1878–1894 | 17   | 655–671 | private    |
| `writeDrainSentinel`                     | 1896–1911 | 16   | 673–688 | protected  |

行数合计 586。区间之间的 `waitForRunnerTeardown` / `resolveRunnerTeardownWaiters`
（423–451）、`getRetryCount` 等（598–733）、`isShuttingDown`（767–798）、
`resolveActiveState`（884）、`runForGroup` 等全部保留在 `GroupQueue`。

### 4c. 搬运段依赖核对（已逐符号 grep）

- 搬运段内 `this.*` 只引用：上述基类方法/字段、§5a 的 8 个抽象钩子，
  无 `activeCount` / `shuttingDown` / `processMessagesFn` 等未搬成员。
- 运行时模块级符号：`logger`、`fs`、`path`、`DATA_DIR`、
  `compareIpcMessageCursors`（见 §4d）。
- `GroupQueue` 中仍在使用的基类成员（决定可见性）：
  - protected 方法：`getMutationPauseKey`（1261、1326）、`isMutationPaused`
    （1273、1350、1490、1962、2191、2396、2632、2717）、
    `isTerminalMutationDiscarded`（1489）、`discardPendingTasks`（1971、1994、2836）、
    `parkTaskForMutation`（1973、1996）、`resolveIpcInputDir`（1555、1699、1931）、
    `cleanupIpcSentinels`（2294、2479）、`recoverUnconsumedIpc`（2303、2488）、
    `recoverUnacknowledgedIpcDeliveries`（2302、2487）、
    `abandonUnacknowledgedIpcDeliveries`（2015）、`writeDrainSentinel`（920）。
  - protected 字段：`terminalDiscardMutationKeys`（1262、1327）、
    `mutationPreserveStopJids`（2002、2076、2315）、
    `mutationStoppedFolders`（846、1981–1983、2006–2008）、
    `recentlyStoppedFolders`（830–833、1985、2010、2216）、
    `isIpcDeliveryCommitEligibleFn`（`sendMessage`，原 1634 / 新 1179）。
- `discardDeliveryIpcFiles`、`hasRemainingIpcMessages` 只在基类内使用，保持 private。

### 4d. 与任务书 §5/§4 的差异（需用户批准）

1. **`compareIpcMessageCursors`（原 88–95）随基类搬走并 `export`。**
   `flushAcknowledgedIpcDeliveries`（搬运方法）调用它；它同时被保留方法
   `setMessageRetrySnapshot`（641）和 `sendMessage`（1566）调用。若留在
   `group-queue.ts`，基类只能运行时 import 反向依赖，形成环；因此把该函数
   逐字移入基类模块并导出，`group-queue.ts` 从基类模块 import
   （方向 `group-queue → group-queue-support`，无环）。函数体 8 行逐字不变。
2. **`IpcMessageCursor`（原 18–24）增加 `export`**，并加入基类的
   `import type`（`compareIpcMessageCursors` 的参数类型）。
3. **`GroupState`（115）、`ActiveGroupState`（191）增加 `export`**，
   供基类 `import type`；仅类型擦除，无运行时影响。
4. **三个字段用 protected 而非 private**：`terminalDiscardMutationKeys`、
   `mutationPreserveStopJids`、`mutationStoppedFolders` 仍被 `GroupQueue`
   的 `enqueueMessageCheck` / `enqueueTask` / `getRecentStopDisposition` /
   `stopGroup` / `restartGroup` / `runForGroup` 直接访问；按「编译通过 +
   最小可见性」取 protected。
5. **`isRecentlyStopped` 实现保持 public**：它当前就是 public，且
   `src/index.ts:5493` 直接调用；基类声明 `protected abstract`，TypeScript
   允许子类放宽为 public（已用 tsc 验证），方法体与可见性均不变。
6. **基类不 import `IpcDeliveryTarget`**：搬运段无使用，按「按实际使用裁剪」。
7. **`isIpcDeliveryCommitEligibleFn` 用 protected 而非 private**：
   `sendMessage`（原 1634 / 新 1179）仍直接读取该字段做同步资格观察。
8. **v1.1 清单订正**：v1.0 §4a 遗漏任务书 §3 已明确列出的四个 IPC 回调
   字段（`onUnconsumedAgentIpcFn`、`onUnacknowledgedIpcDeliveriesFn`、
   `onAbandonedIpcDeliveriesFn`、`isIpcDeliveryCommitEligibleFn`），
   实现时补入并按实际回填基类行号；不改变搬运范围、方法体或行为。
9. **`MutationPauseToken` 由基类模块 `export`**：任务书 §5 明确要求
   「搬走并在基类模块导出」；`pauseGroupsForMutation` 的 public 返回类型
   随之在基类声明。仓库内无其它引用，类型擦除，无运行时影响。

## 5. 基类结构与可见性

### 5a. 抽象钩子（基类 `protected abstract`，实现留在 `GroupQueue`）

| 钩子                                                | `GroupQueue` 实现行 | 实现可见性变化           |
| --------------------------------------------------- | ------------------- | ------------------------ |
| `getGroup(jid): GroupState`                         | 281                 | private → protected      |
| `getSerializationKey(jid): string`                  | 853                 | private → protected      |
| `clearRetryTimer(state): void`                      | 776                 | private → protected      |
| `cancelRetryTimer(state): void`                     | 792                 | private → protected      |
| `drainWaiting(): void`                              | 2710                | private → protected      |
| `isVirtualJid(jid): boolean`                        | 2706                | private → protected      |
| `resolveActiveState(jid): ActiveGroupState \| null` | 884                 | private → protected      |
| `isRecentlyStopped(folder): boolean`                | 829                 | public → public（§4d-5） |

### 5b. 任务书 §4 可见性表核对

- public 清单 14 项：与 §4b 完全一致。
- protected（GroupQueue 仍调用）清单 11 项：与 §4b 一致。
- private（只在基类内用）清单 4 项：与 §4b 一致。
- 差异只有 §4d 列出的字段与 `isRecentlyStopped`，方法可见性表本身无差异。

### 5c. 类型 import

```ts
import type {
  ActiveGroupState,
  GroupState,
  IpcDeliveryReceipt,
  IpcMessageCursor,
} from './group-queue.js';
```

`IpcDeliveryReceipt` / `IpcMessageCursor` 同时被基类字段与
`compareIpcMessageCursors` 使用；`GroupState` / `ActiveGroupState` 用于字段、
抽象钩子与搬运方法签名。`MessageRetrySnapshot` / `IpcPrePublishAdmission`
留在 `group-queue.ts`（`GroupQueue` 仍使用）。

## 6. `src/group-queue.ts` 接线

1. import 块新增：
   `import { GroupQueueSupport, compareIpcMessageCursors } from './group-queue-support.js';`
2. `export class GroupQueue {` → `export class GroupQueue extends GroupQueueSupport {`。
3. 删除 §4a/§4b 的字段、方法、`interface MutationPauseToken`（84–86）、
   `compareIpcMessageCursors`（88–95）；删除时连带删除每个块后的一个空行，
   保持剩余成员间单空行。
4. `GroupState` / `ActiveGroupState` / `IpcMessageCursor` 加 `export`；
   8 个钩子实现按 §5a 调整可见性（`isRecentlyStopped` 不动）。
5. 其余方法、字段、顺序、文案零改动。

## 7. 字段初始化顺序核对

- 基类字段初始化先于 `GroupQueue` 字段初始化（隐式构造函数 `super()`）。
- `GroupQueue` 保留字段初始化器均为字面量 / `new Map` / `new Set` / `null`，
  无一项读取 `this.groups`、`this.waitingGroups`、`this.recentlyStoppedFolders`
  或其他被搬字段；无 `Object.keys(queue)` / 实例枚举依赖（已 grep）。
- 基类字段初始化器同为字面量，无相互读取；`RECENTLY_STOPPED_WINDOW_MS`
  为 static，不参与实例初始化顺序。

## 8. 净行数与文件数

- `src/group-queue.ts`：2,945 → 2,288（−657，含删除块的尾随空行、四个
  回调字段；新增 import 经 `format:changed` 门禁折为 4 行）。
- `src/group-queue-support.ts`：新增 689 行（含文件头 3 行、import 8 行、
  `MutationPauseToken` 3 行、`compareIpcMessageCursors` 8 行、`abstract class`
  1 行、字段 32 行、抽象钩子 10 行、搬运方法 586 行、方法间空行 34 行、
  其余为类型 import 折行）。
- 生产净行数 **+32**（0 ~ +80 内）。
- 改动文件：`.gatescope.json`、本 plan、`src/group-queue-support.ts`、
  `src/group-queue.ts`，共 4 个；审查阶段追加 `docs/审查记录.md`，共 5 个，
  均在 allow 内。纯搬运不受「diff 1000 行」阈值限制。

## 9. 测试与验证

1. 静态 grep：

   ```
   grep -n "getMutationBaseJid\|pauseGroupsForMutation\|acknowledgeIpcDeliveries\|recoverUnconsumedIpc" src/group-queue.ts   # 定义应为空
   grep -n "from './group-queue.js'" src/group-queue-support.ts        # 仅 import type
   grep -n "export class GroupQueue extends GroupQueueSupport" src/group-queue.ts
   grep -n "MAX_RETRIES\|BASE_RETRY_MS\|setOnQueryStart\|announceQueryStart\|setOnQueryFinish" src/group-queue.ts
   grep -n "0o777" src/group-queue.ts src/group-queue-support.ts        # 应为空
   ```

2. 定向测试（任务书 §9.2 的 15 个 + `conversation-agent-warm-lifecycle`）：

   ```
   npx vitest run tests/group-queue-mutation-pause.test.ts \
     tests/group-queue-ipc-receipts.test.ts tests/group-queue-query-identity.test.ts \
     tests/group-queue-reentrancy.test.ts tests/group-queue-descendants.test.ts \
     tests/group-queue-stuck-recovery.test.ts tests/group-queue-close-retry.test.ts \
     tests/group-queue-task-injection.test.ts \
     tests/group-queue-host-session-concurrency.test.ts \
     tests/group-queue-context-overflow-removal.test.ts \
     tests/web-refresh-lifecycle-contract.test.ts \
     tests/container-image-unavailable-wiring.test.ts \
     tests/container-session-permissions.test.ts \
     tests/thesis-05-provider-credential-chain.test.ts \
     tests/thesis-19-single-account-gate.test.ts \
     tests/conversation-agent-warm-lifecycle.test.ts
   ```

3. 全批结束：`npm run verify` + `node scripts/check-scope.mjs`。
4. `git diff --numstat`：生产净 +29；新增行仅为文件头、import、`extends`、
   `abstract` 声明、可见性关键字与逐字搬入的方法/字段。

## 10. 审查与提交

- 实现后由本会话开两个不带实现上下文的独立子代理并行审查：
  - 规格符合性：遗漏验收、越过非目标、范围外修改、测试未覆盖；
  - 代码质量：Critical 必需 / Major 下一任务前修 / Minor 可延后。
- 输入限定为本 plan、`git diff 3350380`（工作树）与门禁输出；不重跑全量
  verify，有疑点只单跑相关测试。
- 用户指定的四个验收点单独核对：public 方法可调用（含继承）、基类只有
  `import type`、方法体逐字一致、15 个测试文件零 diff。
- 结论按 `docs/审查记录.md` 末尾格式追加。
- 一次提交，格式：`refactor: slim-batch8 - 拆出 GroupQueue 暂停与 IPC 回收支撑`。

## 11. 回滚与约束

- 回滚点：`3350380401e58b4e54bd0c7ffeea51b21d2cae66`；全程不 push、
  不合入 main、不删工作树；不跑 `make dev` / `make start`；不碰 `data/`、
  `dist/`、`node_modules/`、密钥与环境变量值。
- `.gatescope.json`：`base` = 回滚点；`allow` = `.gatescope.json`、
  `docs/SLIM-08-plan.md`、`docs/审查记录.md`、`src/group-queue-support.ts`、
  `src/group-queue.ts`。
- 依赖分析若与代码事实再冲突（新增 base 之外调用方、初始化顺序依赖、
  类型的运行时使用），停下贴证据，不自行扩大范围。
