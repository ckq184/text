# SLIM-14 补齐边界检测器的 specifier 后缀与自检样例计划

## 目标

关闭 SLIM-13 代码质量审查登记、并在「终验（遗留项处置）」中确认未关闭的
1 个 Major 与 2 个 Minor。只改 `web/src/stores/chat-source.test.ts`，生产代码
零改动。

- **Major（C2 specifier 后缀）**：`CHAT_IMPORT_SPEC` 只匹配 `'./chat'`，漏掉
  `'./chat.ts'`、`'./chat.js'`、`'./chat.tsx'`。`web/tsconfig.json` 开启
  `allowImportingTsExtensions`，显式 `.ts` 后缀是真实可用的运行时 import，
  可同时通过 tsc 与 Vite，属可工作、静默的边界绕过。
- **m1（混合内联 type 无自检）**：`import { ChatState, type Message } from './chat';`
  含运行时 specifier，应判违规；`isAllTypeSpecifiers` 已能正确判否，但现有
  bad 样例没有覆盖该形态，退化实现可空过。
- **m3（真实源码用例缺正向锚点）**：`仅以 type-only 形式引用 store 模块` 用例
  只有负向断言 `toEqual([])`；若 `chat-stream.ts` 将来不再引用 `./chat`，
  用例会因“一处都没匹配到”而空通过。补一条 `toMatch` 正向锚点。

## 基线

- 仓库：`/Users/xy/Desktop/workspace/text-repo/.claude/worktrees/slim-14`
- 分支：`claude/slim-14-specifier-suffix`
- 基线提交：`d4bc07ab4c4817156f6af807290888e92cbcb717`（main，SLIM-13 合并提交）
- 基线门禁：`npm run verify` 6/6；405 文件 / 3,336 通过 / 23 跳过
  （46.4s，单跑 test 步 22.8s）。

## 改动对应表

| #   | 审查项 | 文件                                 | 改动                                                                                                                         | 验收                                                    |
| --- | ------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| A   | Major  | `web/src/stores/chat-source.test.ts` | `CHAT_IMPORT_SPEC` 改为 `['"]\.\/chat(?:\.(?:js\|ts\|tsx))?['"]`；其余检测逻辑不动                                           | 三种后缀的运行时 import 全部拦截，无后缀行为不变        |
| B   | m1     | 同上                                 | bad 追加 `import { ChatState, type Message } from './chat';`                                                                 | 该样例判为运行时 import（非空违规）                     |
| C   | m3     | 同上                                 | 真实源码用例在 `runtimeChatReferences(source)` 前加 `expect(source).toMatch(/from ['"]\.\/chat(?:\.(?:js\|ts\|tsx))?['"]/);` | 锚点命中至少一处 `./chat` specifier，负向断言不再空通过 |
| D   | 对称   | 同上                                 | good 追加 `import type { ChatState } from './chat.ts';`；bad 追加 `.ts` / `.js` / `.tsx` 三条运行时样例                      | bad 11 条全部拦截、good 6 条全部放行；原有样例一条不删  |

## 后缀覆盖矩阵

| specifier          | 运行时 import（bad）                          | type-only（good）                                  |
| ------------------ | --------------------------------------------- | -------------------------------------------------- |
| `./chat`（无后缀） | 保留原 8 条 bad                               | 保留原 5 条 good                                   |
| `./chat.ts`        | 新增 `import { x } from './chat.ts';`         | 新增 `import type { ChatState } from './chat.ts';` |
| `./chat.js`        | 新增 `import x from './chat.js';`（默认导入） | 无（`import type` 已由 `.ts` 覆盖）                |
| `./chat.tsx`       | 新增 `import { x } from './chat.tsx';`        | 无（同上）                                         |

- 正则 `(?:\.(?:js|ts|tsx))?` 对 `.tsx` 的回溯顺序为 `ts` 先试、失败后回退
  `tsx`，最终正确匹配整个后缀，不以 `.ts` 前缀误判。
- 无后缀形态由可选组 `?` 保持匹配，原行为不变。

## 接受风险（本批不写代码）

以下 SLIM-13 登记的 Minor 在 plan 中声明为接受风险，不再开批：

- **m2**：检测器直接跑原文，行首块注释 / 模板字符串内的 `import './chat';`
  会误报；type 项前带注释的全 type-only 形式也会误报。当前真实源码无触发。
- **m4**：`import type from './chat'`、`import { type as t } from './chat'`、
  `export { type as t } from './chat'` 被放行但 TS 语义为运行时；当前
  `chat.ts` 无对应导出，不可利用。
- **m5**：`tests/feishu-card-module-boundaries.test.ts` 的 C1 正则对注释 /
  字符串中的 `class CardKitBackend` 会误报；当前源码无此类文本，属测试脆弱性。
- **m6**：`^import\s+([^;]*?)\s+from\s+` 在病态长空白上呈三次方回溯；输入为
  仓库内受信源码，延后处理。
- **m7**：SLIM-13 计划自检计数 3 处、实际 4 处，属计划口径错误；本 plan 按
  实际调用点记录（定义 1 + 真实源码用例 1 + bad 循环 1 + good 循环 1）。

## 允许范围

`.gatescope.json` 的 `allow` 恰为：

1. `.gatescope.json`
2. `docs/SLIM-14-plan.md`
3. `docs/审查记录.md`
4. `web/src/stores/chat-source.test.ts`

## 非目标

- 不改任何生产代码（`src/`、`web/src/stores/*.ts`）。
- 不改其他测试文件（含 `tests/feishu-card-module-boundaries.test.ts`）。
- 不处理 m2/m4/m5/m6/m7（见「接受风险」）。
- 不新增用例（只扩自检样例），不改变检测函数其余分支。
- 不加依赖，不改 schema/API/ACL；不碰 `data/`、`dist/`、`node_modules/`、密钥/env。
- 不 `--no-verify`，不 push、不 merge、不删 worktree。

## 验证

定向：

```bash
npx vitest run \
  web/src/stores/chat-source.test.ts \
  tests/feishu-card-module-boundaries.test.ts \
  tests/chat-agent-messages.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

预期：verify 6/6；用例数与基线一致（405 文件 / 3,336 通过 / 23 跳过，
本批只扩样例不加用例）；check-scope 4 路径全部在 allow 内。

自检：

```bash
grep -n "chat(?:\\\\.(?:js|ts|tsx))?" web/src/stores/chat-source.test.ts
grep -n "./chat.ts'\|./chat.js'\|./chat.tsx'\|type Message }" web/src/stores/chat-source.test.ts
git diff --name-only <base>..HEAD -- src/ web/src/stores/chat.ts web/src/stores/chat-stream.ts web/src/stores/chat-agents.ts
```

第三条应为空。另确认真实 `chat-stream.ts` 检测结果仍为 `[]` 且正向锚点命中；
若检测非空，停下报告，不改生产代码掩盖。

## 回滚

- 本批只有测试与文档改动；回滚点即基线 `d4bc07a`。
- 单批回滚：`git revert <实现提交>`（仅测试/文档）或直接删除分支
  `claude/slim-14-specifier-suffix`，工作树无生产代码影响。
