# SLIM-09b 从 index.ts 外移 registerGroup 与 recoverStuckPendingGroups（审计 #8 第二批）实施计划

> 来源：用户任务书（2026-12-03），接 SLIM-09a（已合入 main `cbc4be2`）。
> 基线 / 回滚点：`cbc4be2493bb19a86194de4b7620f4248377e3d2`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-09b-registration-recovery` / `.claude/worktrees/slim-09b`。
> 版本：v1（2026-12-03）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（45.8s）。
> 行号以当前 main `cbc4be2` 实测为准，任务书行号已逐一核对无漂移。

## 1. 目标

把 `src/index.ts` 中的注册与卡死恢复逻辑逐字搬出，只改所在模块、导出与
必要的结构化依赖参数：

| #   | 符号                                                                                   | 源行号（实测）                                                       | 目标                                |
| --- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------- |
| A   | `isAdminHostOnlyPolicyActive` + `registerGroup`                                        | `src/index.ts:1785-1788`、`src/index.ts:2019-2085`                   | 新建 `src/group-registration.ts`    |
| B   | `recoverStuckPendingGroups` + `STUCK_RUNNER_IDLE_MS` / `STUCK_RUNNER_FORCE_RESTART_MS` | `src/index.ts:8775-8844`、`src/index.ts:660`、`src/index.ts:661-664` | 既有 `src/stuck-runner-recovery.ts` |

本批是纯搬运：函数体、校验顺序、错误文案、日志字段、常量数值全部逐字保留；
`index.ts` 只保留 import 与调用点。

## 2. 验收条件

1. `src/index.ts` 不再定义 `registerGroup`、`isAdminHostOnlyPolicyActive`、
   `recoverStuckPendingGroups`、`STUCK_RUNNER_IDLE_MS`、
   `STUCK_RUNNER_FORCE_RESTART_MS`；改为
   `import { isAdminHostOnlyPolicyActive, registerGroup } from './group-registration.js';`
   与
   `import { recoverStuckPendingGroups } from './stuck-runner-recovery.js';`。
2. 两个函数改为 `export`，函数体逐字一致。`registerGroup` 必须保留：
   - folder 名校验与错误文案
     `` `registerGroup: invalid folder name: ${group.folder}` ``；
   - host-only 策略下 `group = { ...group, executionMode: 'host' }` 覆盖；
   - `containerConfig` 解析、`additionalMounts` 校验与两条拒绝文案；
   - 先 `getRegisteredGroups()[jid] = group` + `setRegisteredGroup(jid, group)`，
     再 `mkdirSync(logs)`，再 `broadcastGroupCreated(...)`，最后 `logger.info`。
3. `recoverStuckPendingGroups` 函数体逐字一致：CPU 探测、`revalidate`、defer
   分支、warn 字段、`restartGroup` 的 `.catch` 错误日志全部保留；仅新增
   `queue: StuckRecoveryQueue` 参数并去掉对 index 私有常量的引用。
4. 两个常量作为 `src/stuck-runner-recovery.ts` 模块级私有常量搬走，数值与
   注释原样；`index.ts` 不再引用。
5. 依赖方向：`src/group-registration.ts`、`src/stuck-runner-recovery.ts` 均
   不 import `./index.js`；`src/web.ts` 不 import `group-registration.ts`；
   不新增类型断言（`as any` 等）。
6. `STUCK_RUNNER_CHECK_INTERVAL_POLLS`、`STUCK_RUNNER_SCAN_INTERVAL_MS`、
   `startStuckRunnerScan` / `stopStuckRunnerScan` 留在 `index.ts` 不动；
   `setInterval` 回调只改为 `void recoverStuckPendingGroups(queue);`。
7. index 内既有引用（`loadState` 内调用、`imCommandRuntime` 与
   `setImCallbacksHost` 的对象成员、`ipcSkillRegistryDeps`、`processTaskIpc`
   透传）保持原样，不改名、不改顺序。
8. 测试仅迁移 `tests/group-created-ws.test.ts` 的源码锚点读取路径（§7）；
   `tests/thesis-31-im-callbacks-split.test.ts` 不改并应继续通过。
9. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；定向测试通过。
10. 语义净行数约 0（±40）。

## 3. 非目标（用户任务书 §3 逐条）

- 不搬 `loadState`、`recoverConversationAgents`、`recoverPendingMessages`、
  `recoverStartupTypedIpcDeliveries`。
- 不搬 `queue` / `consecutiveOomExits` / `lastCommittedCursor` / `EMPTY_CURSOR`。
- 不改任何函数体逻辑、日志字段、错误文案、常量数值。
- 不改 `im-callbacks/host.ts` 的接口；不改 `web.ts`、`host-state.ts`、`db.ts`。
- 不改 `registerGroup` 的签名与返回类型；不改 index 里 wiring 的对象结构。
- 不做格式化、不重命名、不调整目标模块内既有代码顺序。
- 不新增依赖、不新增抽象层。

## 4. 搬运内容与依赖清单

### 4a. `src/group-registration.ts`（新建）

```ts
export function isAdminHostOnlyPolicyActive(): boolean;
export function registerGroup(jid: string, group: RegisteredGroup): void;
```

依赖（全部为既有导出）：

| 符号                                                     | 来源                                      |
| -------------------------------------------------------- | ----------------------------------------- |
| `getActiveAccount`、`setRegisteredGroup`                 | `./db.js`                                 |
| `canExecuteOnHost`                                       | `./host-execution-policy.js`              |
| `getSystemSettings`                                      | `./runtime-config.js`                     |
| `getRegisteredGroups`                                    | `./host-state.js`                         |
| `parseContainerConfig`、`validateAdditionalMountsStrict` | `./mount-security.js`                     |
| `isValidWorkspaceFolderName`                             | `./workspace-folder.js`                   |
| `broadcastGroupCreated`                                  | `./web.js`                                |
| `GROUPS_DIR`                                             | `./config.js`                             |
| `logger`、`fs`、`path`、`type RegisteredGroup`           | `./logger.js`、`fs`、`path`、`./types.js` |

### 4b. `src/stuck-runner-recovery.ts`（既有文件追加）

新增接口与函数（签名按任务书）：

```ts
export interface StuckRecoveryQueue {
  getStuckPendingGroups(
    idleThresholdMs: number,
    ipcForceThresholdMs?: number,
  ): StuckRecoveryCandidate[];
  revalidateStuckRecoveryCandidate(
    candidate: StuckRecoveryCandidate,
    idleThresholdMs: number,
    ipcForceThresholdMs?: number,
  ): StuckRecoveryCandidate | null;
  restartGroup(jid: string): Promise<void>;
}

export async function recoverStuckPendingGroups(
  queue: StuckRecoveryQueue,
): Promise<void>;
```

模块级私有常量：

```ts
const STUCK_RUNNER_IDLE_MS = 3 * 60 * 1000;
// Recovery grace is bounded at 10 minutes. ...
const STUCK_RUNNER_FORCE_RESTART_MS = 10 * 60 * 1000;
```

兼容性核对：`GroupQueue` 的 `getStuckPendingGroups` /
`revalidateStuckRecoveryCandidate` / `restartGroup` 均为同名参数的 public
方法（`src/group-queue.ts:760/786/1433`），结构化赋值无需断言。该文件已被
`group-queue.ts` 以 `import type` 引用，不构成运行时循环。

### 4c. `src/index.ts` 变更

- 删除 A 两函数与 B 函数、两常量定义。
- 新增两条 import（见验收条件 1）。
- 删除因搬运而不再使用的 import：
  `isValidWorkspaceFolderName`（整条 import）、
  `parseContainerConfig` / `validateAdditionalMountsStrict`（整块）、
  `broadcastGroupCreated`（仅此成员）、
  `decideStuckRunnerRecovery` / `resolveRunnerCpuActivity`（整块改为函数导入）。
- `canExecuteOnHost`、`getSystemSettings`、`getRegisteredGroups`、
  `getActiveAccount`、`setRegisteredGroup` 仍有其它使用，保留。

## 5. 行号映射

| 符号                                      | 旧位置                   | 新位置                         |
| ----------------------------------------- | ------------------------ | ------------------------------ |
| `isAdminHostOnlyPolicyActive`             | `src/index.ts:1785-1788` | `src/group-registration.ts`    |
| `registerGroup`                           | `src/index.ts:2019-2085` | `src/group-registration.ts`    |
| `STUCK_RUNNER_IDLE_MS`                    | `src/index.ts:660`       | `src/stuck-runner-recovery.ts` |
| `STUCK_RUNNER_FORCE_RESTART_MS`（含注释） | `src/index.ts:661-664`   | `src/stuck-runner-recovery.ts` |
| `recoverStuckPendingGroups`               | `src/index.ts:8775-8844` | `src/stuck-runner-recovery.ts` |

新模块实际行号在实现后回填交付。

## 6. 测试锚点改动

仅 `tests/group-created-ws.test.ts` 用例
「registerGroup (single exit for IM /new and agent register_group) emits the broadcast」
（`tests/group-created-ws.test.ts:80-121`）：

- 读取对象由 `src/index.ts` 改为 `src/group-registration.ts`。
- 切片起点字面量不变（`'function registerGroup(jid: string, group: RegisteredGroup): void {'`
  仍命中 `export function registerGroup(...)` 中的子串），终止条件
  `'\n}\n'` 不变。
- 广播在 `setRegisteredGroup` 之后的顺序断言逐字保留。
- 后置断言 `im-commands/change.ts` / `ipc/skill-registry-ops.ts` 内容不动。

`tests/thesis-31-im-callbacks-split.test.ts` 断言 index wiring 含
`registerGroup,` / `isAdminHostOnlyPolicyActive,` 与 host 接口成员：搬运后
index 仍引用这两个 import 符号，预期不改。若实际失败，停下报告。

无其它测试读取 `recoverStuckPendingGroups` 源码或两个常量。

## 7. 验证与证据

1. grep：`src/index.ts` 不再定义 5 个符号；新/目标模块已 export；
   两个模块无 `from './index.js'`；`web.ts` 无 `group-registration`。
2. 定向：`npx vitest run tests/group-created-ws.test.ts tests/thesis-31-im-callbacks-split.test.ts tests/thesis-20-drop-role-backend.test.ts tests/thesis-34-drop-ownership-checks.test.ts tests/thesis-36-single-dir-skills.test.ts tests/ipc-task-ops-revision.test.ts tests/group-queue-stuck-recovery.test.ts`
3. `npm run verify` 6/6 + `node scripts/check-scope.mjs`。
4. `git diff --numstat` 与净行数。
5. 独立审查（本会话子代理，两轮：规格符合性 / 代码质量），结论按
   `docs/审查记录.md` 末尾格式追加。

## 8. 回滚与提交

- 回滚点：`cbc4be2493bb19a86194de4b7620f4248377e3d2`。
- 一次提交：`refactor: slim-batch9b - 外移注册与卡死恢复函数`。
- 不 push、不合入 main、不删工作树。
