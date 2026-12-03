# SLIM-13 修复模块边界契约覆盖盲区计划

## 目标

关闭 SLIM-12 代码质量审查登记的两个模块边界契约缺口，只改测试：

- **Major 1（C2）**：`web/src/stores/chat-source.test.ts` 的 chat-stream 负向正则只覆盖
  `import ... from './chat';`，漏掉副作用 import、运行时 re-export、动态
  `import()` / `require()`、双引号与内联 type 修饰符误报。
- **Minor 1（C1）**：`tests/feishu-card-module-boundaries.test.ts` 的本地定义正则
  以 `^` 锚定且缺 `\b`，漏掉缩进 class、`export default/abstract/declare class`
  与 class 表达式。
- **Minor 2（C1）**：controller 正向 import 断言只认单引号。
- **Minor 3（C2）**：正则对 `import  type`（多空格）与内联 type 修饰符会误报。

生产代码零改动；`git diff --name-only 8d4eee7..HEAD -- src/ web/src/stores/chat.ts
web/src/stores/chat-stream.ts web/src/stores/chat-agents.ts` 应为空。

## 基线

- 仓库：`/Users/xy/Desktop/workspace/text-repo/.claude/worktrees/slim-13`
- 分支：`claude/slim-13-boundary-hardening`
- 基线提交：`8d4eee782b83ff1b9dbc67811ce410e22c304d26`（SLIM-12 HEAD）
- 基线门禁：`npm run verify` 6/6；405 文件 / 3,335 通过 / 23 跳过。
- 事实核对：主仓库 `main` 已推进到 `b1fbe8f`（SLIM-12「终验（遗留项处置）」
  docs 提交）。本批按任务书指定的基线与 `.gatescope.json` 的 `base` 保持
  `8d4eee7`，不自行 rebase；合入时 `b1fbe8f` 在「收口」前插入、本批在文末追加，
  预期可干净合并。

## 改动对应表

| #   | 审查项  | 文件                                          | 改动                                                                                                                                                           | 验收                                                                                                              |
| --- | ------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| A   | Major 1 | `web/src/stores/chat-source.test.ts`          | 保留 NUL 编码用例；`describe('chat stream module boundary')` 整段替换为 `runtimeChatReferences` 检测器 + 真实源码用例 + 检测器自检用例（bad 8 种 / good 5 种） | 真实 `chat-stream.ts` 返回空；bad 全部拦截、good 全部放行；`runtimeChatReferences` 出现 3 处（定义 + 两用例调用） |
| B1  | Minor 1 | `tests/feishu-card-module-boundaries.test.ts` | 本地定义检测改为 `\bclass\s+(?:...)`，不锚定行首、带 `\b`                                                                                                      | 命中缩进 class、`export default/abstract/declare class`、class 表达式；不误伤 `CardKitBackendExtra`               |
| B2  | Minor 2 | 同上                                          | controller 正向 import 改为 `/from ['"]\.\/feishu-card-backends\.js['"]/`                                                                                      | 单/双引号均通过                                                                                                   |
| B3  | Minor 3 | `web/src/stores/chat-source.test.ts`          | 检测器以 `\s+` 兼容多空格，`/^type\b/` 与 `isAllTypeSpecifiers` 放行 type-only 形式                                                                            | `import  type`、内联 `type` 修饰符、`export type` 均放行                                                          |
| B4  | 保留    | `tests/feishu-card-module-boundaries.test.ts` | backends 三个类逐名 `^export class <Name>\b` 各 1 处断言保留                                                                                                   | 断言只增不减                                                                                                      |

## 检测器覆盖矩阵

| 引用形式                                         | 检测分支                          | 自检用例（bad/good）                    |
| ------------------------------------------------ | --------------------------------- | --------------------------------------- |
| `import { x } from './chat'`（具名）             | `^import ... from`                | bad 1                                   |
| `import x from "./chat"`（默认 / 双引号）        | 同上，`['"]` 兼容                 | bad 1                                   |
| `import * as x from './chat'`（命名空间）        | 同上                              | bad 1                                   |
| `import './chat'`（副作用）                      | `^import <spec>;`                 | bad 1                                   |
| `export { x } from './chat'`（运行时 re-export） | `^export ... from`                | bad 1                                   |
| `export * from './chat'`（星号 re-export）       | 同上                              | bad 1                                   |
| `import('./chat')`（动态）                       | `\b(?:import\|require)\s*\(`      | bad 1                                   |
| `require("./chat")`（CommonJS）                  | 同上，`['"]` 兼容                 | bad 1                                   |
| `import type { ... } from './chat'`              | `/^type\b/` 放行                  | good 1                                  |
| `import  type { ... }`（多空格）                 | `\s+` + `/^type\b/` 放行          | good 1                                  |
| `import { type A, type B } from './chat'`        | `isAllTypeSpecifiers` 放行        | good 1                                  |
| `export type { ... } from './chat'`              | `/^type\b/` 放行                  | good 1                                  |
| `export { type ... } from './chat'`              | `isAllTypeSpecifiers` 放行        | good 1                                  |
| 混合 `import { type A, B }`（B 为运行时）        | `isAllTypeSpecifiers` 判否 → 拦截 | 由 A 的真实源码用例兜底（非新增自检项） |

## 允许范围

`.gatescope.json` 的 `allow`：

- `.gatescope.json`
- `docs/SLIM-13-plan.md`
- `docs/审查记录.md`
- `web/src/stores/chat-source.test.ts`
- `tests/feishu-card-module-boundaries.test.ts`

## 非目标

- 不改任何生产代码（`src/`、`web/src/stores/chat-stream.ts`、`chat.ts` 等）。
- 不改其他测试文件；`git diff --name-only -- src/ web/src` 应为空。
- 不碰 `src/feishu-capability.ts:409` 的同名 `feishuErrorCode`。
- 不加依赖，不改 schema/API/ACL；不碰 `data/`、`dist/`、`node_modules/`、密钥/env。
- 不 `--no-verify`，不 push、不 merge、不删 worktree。

## 验证

定向：

```bash
npx vitest run \
  web/src/stores/chat-source.test.ts \
  tests/feishu-card-module-boundaries.test.ts \
  tests/feishu-card.test.ts \
  tests/chat-agent-messages.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

预期：verify 6/6；用例数比基线 +1（检测器自检），约 405 文件 / 3,336 通过 /
23 跳过（以实际为准）；check-scope 全部路径在 allow 内。

自检：

```bash
git diff --name-only 8d4eee7..HEAD -- src/ web/src/stores/chat.ts web/src/stores/chat-stream.ts web/src/stores/chat-agents.ts
grep -n "runtimeChatReferences" web/src/stores/chat-source.test.ts
grep -n "应拦截\|应放行" web/src/stores/chat-source.test.ts
grep -n "import ('\\|from ['\"]" tests/feishu-card-module-boundaries.test.ts
```

额外确认：真实 `chat-stream.ts` 检测结果为空；bad 8 种全部拦截、good 5 种全部放行；
C1 本地定义正则能命中缩进 / `export default` / class 表达式（用 node 临时验证，
不写入源码）；生产代码 diff 为零。

## 回滚

- 回滚点即基线 `8d4eee7`：`git reset --hard 8d4eee7` 或删除 worktree 重来。
- 两次提交互不依赖运行逻辑，可单独 revert。

## 风险

- **自检列表漏形式**：检测器是枚举式正则，未来新语法（如 `import source`、
  `?raw` 后缀）可能绕过。缓解：自检用例锁住已知 8 种运行时形式与 5 种 type-only
  形式；真实源码当前仅 1 处 `./chat` 且为 `import type`；verify 的 typecheck
  可兜底类型层依赖。
- **正则误伤合法 type-only 形式**：good 列表 5 种全部覆盖；真实源码用例为空即证明
  未误报。
- **C1 正则放宽后误报**：生产 backends 三个类名精确匹配，`\b` 保证不误伤
  `CardKitBackendExtra` 一类前缀相同标识符。
- **提交信息偏差**：commit-msg hook 要求 `type: 范围 - 摘要`，任务书字面
  `test: 修复模块边界契约覆盖盲区` 缺「 - 」会被拒；按 house style 改为
  `test: 模块边界 - 修复契约覆盖盲区`，不使用 `--no-verify`，在落档记录偏差。
