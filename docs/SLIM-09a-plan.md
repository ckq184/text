# SLIM-09a 从 index.ts 外移 3 个非管线函数（审计 #8 第一批）实施计划

> 来源：用户任务书（2026-12-02），接 SLIM-08（已合入 main `63f5cf5`）。
> 基线 / 回滚点：`63f5cf5d62db03ab1480276c1e24adb51b4fc3f8`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-09a-index-helpers` / `.claude/worktrees/slim-09a`。
> 版本：v1.1（2026-12-02）。v1.1 处置：`src/terminal-manager.ts` 在基线
> 自建仓后未被改动且非 Prettier-clean，`npm run verify` 的
> `format:changed --write` 一旦触碰即整文件重排（129+/79-）。经用户拍板
> 接受门禁格式化；该文件的纯格式噪音不计入语义净行数，±40 预算只约束
> 语义改动。同时确认 `src/index.ts:1652` 错位注释原样保留。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（44.4s）。
> 锚点：只读审计报告行号 @ `1c07bf7`；任务书行号以当前 main 复核，存在漂移，
> 实际行号见 §4（均以符号名 grep 定位）。

## 1. 目标

把 `src/index.ts` 中三个非管线函数逐字搬入各自的目标模块，只改所在模块与
必要的依赖注入：

| #   | 符号                                                     | 源             | 目标                      |
| --- | -------------------------------------------------------- | -------------- | ------------------------- |
| A   | `ensureDockerRunning`                                    | `src/index.ts` | `src/container-runner.ts` |
| B   | `runTerminalWarmup`                                      | `src/index.ts` | `src/terminal-manager.ts` |
| C   | `extractLocalImImagePaths` + `RELATIVE_IMAGE_EXTENSIONS` | `src/index.ts` | `src/im-downloader.ts`    |

本批是纯搬运：函数体、正则、扩展名白名单、超时值、日志与文案、错误分支
全部逐字保留；`index.ts` 只保留 import 与调用点。

## 2. 验收条件

1. `src/index.ts` 不再定义三个函数与 `RELATIVE_IMAGE_EXTENSIONS`；改为分别
   从 `./container-runner.js`、`./terminal-manager.js`、`./im-downloader.js`
   导入。三个目标符号均 `export`。
2. `ensureDockerRunning` 函数体逐字一致，特别是：
   - `void warnIfContainerImageMissing({...})` 保持不 `await`；
   - `getImageId` 闭包与 `{ timeout: 10000 }` 保留；
   - `pgrep` 杀孤儿进程、`docker ps` / `docker stop` 清孤儿容器、
     `{ timeout: 5000 }` / `{ timeout: 10000 }` 全部保留；
   - 无容器组跳过日志、Docker 不可用告警文案逐字不变。
3. `runTerminalWarmup` 函数体逐字一致，仅 `queue.` / `runAgent(` /
   `sendMessage(` / `broadcastStreamEvent(` 改为 `deps.x`；`dequeue` 的
   结构化签名见 §5，不使用 `as any`、非空断言或修改 `runAgent` 签名。
4. `extractLocalImImagePaths` 函数体逐字一致：两个正则、候选清洗、
   扩展名白名单、workspace 边界、`isRealpathInside` symlink escape 检查、
   `seen` 去重、返回顺序全部保留。
5. 依赖方向：`container-runner.ts` / `terminal-manager.ts` /
   `im-downloader.ts` 均不得 import `./index.js`。
6. 调用点：`ensureDockerRunning`（`src/index.ts:9649`）与
   `extractLocalImImagePaths`（4368 / 6036 / 7891 / 8612 / 9926，以及
   6292 的 deps 简写）参数与顺序不变；`runTerminalWarmup`（5718）只改为
   §5 的 deps 对象。
7. 测试仅迁移 `tests/container-image-unavailable-wiring.test.ts` 的读取路径
   （§7）；其余测试零改动。
8. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 全绿；全量测试数与
   基线一致（403 文件 / 3,324 通过 / 23 跳过）。
9. 语义净行数约 0（±40）；`src/terminal-manager.ts` 因门禁自动格式化产生的
   纯重排噪音（129+/79-，用户已拍板接受）不计入语义净行数。

## 3. 非目标（用户任务书 §4 逐条）

- 不搬 `loadState`、`registerGroup`、`recoverStuckPendingGroups`、
  `recoverConversationAgents`（依赖未解，留给后续批次）。
- 不改这三个函数之外的任何 `src/index.ts` 逻辑。
- 不改函数体里的文案、日志字段、超时值、错误分支。
- 不改 `RunAgentOutcome` / `sendMessage` / `broadcastStreamEvent` 的定义。
- 不改 `src/web.ts`、`src/host-state.ts`、`src/db.ts`、`src/config.ts`。
- 不做格式化、不重命名、不调整目标模块内既有代码顺序。
- 不新增依赖、不新增抽象层。

## 4. 行号映射与搬运清单（当前 main `63f5cf5`）

| 符号                        | 源行号（实测）           | 目标位置                                |
| --------------------------- | ------------------------ | --------------------------------------- |
| `RELATIVE_IMAGE_EXTENSIONS` | `src/index.ts:1223-1231` | `src/im-downloader.ts` 末尾             |
| `extractLocalImImagePaths`  | `src/index.ts:1653-1714` | `src/im-downloader.ts` 末尾（常量之后） |
| `runTerminalWarmup`         | `src/index.ts:5620-5702` | `src/terminal-manager.ts` 末尾          |
| `ensureDockerRunning`       | `src/index.ts:9201-9290` | `src/container-runner.ts` 末尾          |

任务书给的行号（1653-1735 / 5620-5703 / 9201-9291 / 1223 起）与当前 main
有少量漂移，按任务书"以符号名 grep 定位"执行，函数体按实际起止整段搬运。
目标行号在实现后回填交付。

**观察项（不改）**：`src/index.ts:1652` 有一行错位的既有注释
`/** Send a message to an IM channel with automatic fail-count tracking and auto-unbind. */`，
不属于任务书 §3 指定的两个符号；按"不改文案、纯搬运"原样保留在 index.ts，
不随函数搬迁、不删除。如要求清理请单独指示。

### 4a. 依赖清单

`ensureDockerRunning` 使用：`hasContainerModeGroups`、`isDockerAvailable`、
`CONTAINER_IMAGE`、`warnIfContainerImageMissing`、`execFileAsync`、`logger`、
`process`。

`runTerminalWarmup` 使用：`getRegisteredGroups`、`getSystemSettings`、
`resolveRunnerLivenessTimeouts`、`stripAgentInternalTags`、`queue.closeStdin`、
`runAgent`、`sendMessage`、`broadcastStreamEvent`。

`extractLocalImImagePaths` 使用：`GROUPS_DIR`、`fs`、`path`、
`isRealpathInside`、`RELATIVE_IMAGE_EXTENSIONS`。

## 5. 依赖注入签名（runTerminalWarmup）

```ts
export interface TerminalWarmupDeps {
  queue: { closeStdin(chatJid: string): void };
  runAgent: (
    group: RegisteredGroup,
    prompt: string,
    chatJid: string,
    turnId: string | undefined,
    onOutput: (output: ContainerOutput) => Promise<void>,
  ) => Promise<{ status: string; error?: string }>;
  sendMessage: (chatJid: string, text: string) => Promise<unknown>;
  broadcastStreamEvent: (chatJid: string, event: StreamEvent) => void;
}

export async function runTerminalWarmup(
  chatJid: string,
  deps: TerminalWarmupDeps,
): Promise<void>;
```

`src/index.ts:5718` 调用点改为：

```ts
await runTerminalWarmup(chatJid, {
  queue,
  runAgent,
  sendMessage,
  broadcastStreamEvent,
});
```

结构化类型兼容性已核对，无需断言：

- `runAgent` 返回 `Promise<RunAgentOutcome>`，其 `status` 为
  `'success' | 'error' | 'closed'`（⊂ `string`），`error?: string`，额外的
  `output?` 字段不影响赋值。
- `sendMessage` 返回 `Promise<string | undefined>`，可赋给
  `Promise<unknown>`。
- `broadcastStreamEvent(chatJid, event, agentId?)` 第三参数可选，可赋给
  两参数函数类型。
- `queue`（`GroupQueue`）的 `closeStdin(groupJid: string): void` 为 public。

## 6. import 变更

### src/index.ts

- `./config.js`：移除 `isDockerAvailable`（删除函数后仅此一处使用）。
- `./db.js`：移除 `hasContainerModeGroups`（仅此一处使用）。
- `./container-image-failure.js`：移除 `warnIfContainerImageMissing`
  （仅此一处使用），保留同块另两个符号。
- `./container-runner.js`：在既有导入块追加 `ensureDockerRunning`。
- 新增 `import { runTerminalWarmup } from './terminal-manager.js';`
- 新增 `import { extractLocalImImagePaths } from './im-downloader.js';`
- `CONTAINER_IMAGE`、`stripAgentInternalTags`、`resolveRunnerLivenessTimeouts`、
  `isRealpathInside`、`GROUPS_DIR`、`fs`、`path` 仍有其它使用，保留。

### src/container-runner.ts

- `./config.js` 追加 `isDockerAvailable`。
- `./container-image-failure.js` 追加 `warnIfContainerImageMissing`。
- `./db.js` 追加 `hasContainerModeGroups`（经 `db.ts` 门面，不直接 import
  `src/db/**`）。
- `util` 追加 `promisify`；模块内新增
  `const execFileAsync = promisify(execFile);`（与 index 原写法一致）。
- `execFile`、`logger`、`CONTAINER_IMAGE` 已存在。

### src/terminal-manager.ts

- `getRegisteredGroups`（`./host-state.js`）
- `getSystemSettings`（`./runtime-config.js`）
- `resolveRunnerLivenessTimeouts`（`./runner-liveness.js`）
- `stripAgentInternalTags`（`./utils.js`）
- `type RegisteredGroup`（`./types.js`）
- `type ContainerOutput`（`./container-runner.js`，仅类型）
- `type StreamEvent`（`./stream-event.types.js`，仅类型）
- `logger` 已存在。

### src/im-downloader.ts

- `./utils.js` 追加 `isRealpathInside`。
- `GROUPS_DIR`、`fs`、`path` 已存在。

## 7. 测试锚点改动

仅 `tests/container-image-unavailable-wiring.test.ts` 的
「ensureDockerRunning 在 Docker 可用后检查镜像并告警」用例（134-145）：

- 读取对象由 `src/index.ts` 改为 `src/container-runner.ts`。
- 切片锚点仍为 `'async function ensureDockerRunning()'`，终止条件仍为
  `'\n}\n'`。
- `isDockerAvailable()` 先于 `warnIfContainerImageMissing(` 的顺序断言、
  `image: CONTAINER_IMAGE` 断言逐字保留。
- 该文件其它用例读取 `src/index.ts` 的断言不动。

## 8. 验证与证据

1. grep：`src/index.ts` 不再定义三个函数与常量；三个目标模块已 export。
2. import 方向：三个目标模块均无 `from './index.js'`。
3. 定向：
   `npx vitest run tests/container-image-unavailable-wiring.test.ts tests/container-image-failure.test.ts tests/im-downloader-sanitize.test.ts tests/container-runner-host-mount.test.ts`
4. `npm run verify` + `node scripts/check-scope.mjs`。
5. `git diff --numstat` 与净行数；新增行只允许 index 删除对应项、文件头、
   import 与 deps 转发。
6. 独立审查会话两轮（规格符合性 / 代码质量），结论按
   `docs/审查记录.md` 末尾格式追加。

## 9. 回滚与提交

- 回滚点：`63f5cf5d62db03ab1480276c1e24adb51b4fc3f8`。
- 一次提交：`refactor: slim-batch9a - 外移 index 启动辅助函数`。
- 不 push、不合入 main、不删工作树。
