# 清理 A：删除分享图与图标生成脚本 实施计划

> 来源：2026-12-01 会话，用户从"可删清单"里选定第 1 项（分享图）与第 7 项（图标生成脚本与 `sharp`），并批准方案。
> 基线：`250c004`（分支 `claude/cleanup-a-web-share-icons` 开工前 HEAD，回滚点）。
> 版本：v1.0（2026-12-01）。
> 档位：完整档（含删除功能）。不分配 THESIS 编号，避免与并行立项的 THESIS-39 撞号；需要入任务池由用户登记。
> 关联：清理 B（BUG-05 诊断与 13 个裁减期契约测试）在本任务验收后另行立项。

## 1. 目标与完成条件

目标：删掉网页聊天里的"生成分享图片"功能，以及只为它存在的依赖；删掉图标生成脚本和 `sharp` 开发依赖（图标 PNG 已入库）。

完成条件：

1. 消息右键菜单与消息操作栏不再有"生成分享图片"入口；`ShareImageDialog.tsx`、`ShareCardRenderer.tsx` 删除。
2. 只被分享图使用的东西一并清掉：`web/src/utils/download.ts` 的 `downloadFromDataUrl`、`MessageBubble.tsx` 里随之不再使用的 `lazy` 与 `Suspense` 导入。
3. `web/package.json` 不再声明 `html-to-image` 与 `sharp`，不再有 `generate-icons` 脚本；`web/package-lock.json` 由 `npm uninstall` 重新生成。
4. `web/scripts/generate-icons.js` 删除；`web/public/icons/README.md` 改为说明图标是已提交的静态文件。
5. `git grep -w` 复查：`ShareImageDialog`、`ShareCardRenderer`、`onShareImage`、`downloadFromDataUrl`、`generate-icons` 在 `web/src`、`web/scripts`、`tests` 零出现；`html-to-image` 只剩 lockfile 历史之外的零出现。
6. `npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。

## 2. 执行前核实（base `250c004`）

- **分享图入口**：`MessageContextMenu.tsx`（属性 `onShareImage` 与菜单项）和 `MessageBubble.tsx`（懒加载导入、`showShareDialog` 状态、两处对话框挂载、操作栏按钮）。`MessageBubble.tsx` 里的 `lazy`、`Suspense` 只服务于分享对话框。
- **依赖**：`html-to-image` 只被 `ShareImageDialog.tsx` 导入。`downloadFromDataUrl` 只被它使用；`download.ts` 的另一个导出 `downloadFromUrl` 被 `FilePanel.tsx` 使用，文件保留。
- **`isIOSDevice`**（`web/src/utils/url.ts`）：外部只有 `ShareImageDialog.tsx` 导入，但同文件的 `shouldUseHashRouter()` 仍在调用，函数保留，只去掉 `export`。
- **测试**：只有 `tests/frontend-agent-identity.test.ts` 把 `ShareImageDialog.tsx` 列入读取清单；没有测试断言分享入口。
- **图标**：`web/scripts/generate-icons.js` 只被 `web/package.json` 的 `generate-icons` 脚本调用；`web/` 没有 `prebuild`，`web/public/icons/README.md` 里"构建时会自动运行此脚本"与现状不符；`sharp` 没有其他引用。
- **文档**：`docs:check` 的路径校验只覆盖长期文档，其中没有引用被删文件。`docs/task-thesis-lite-plan.md` 对"会话分享图"的描述属历史记录，不改。

## 3. 设计决定

1. **不新增测试**（用户认可）：本仓库删除功能的惯例是加一条"断言不存在"的契约测试，而清理 B 正是在删这类测试。本次以既有测试全绿、typecheck、build 作验证。
2. **不留死导出**（方案 §11.4 前端清扫规则）：`downloadFromDataUrl` 删除；`isIOSDevice` 去掉对外导出。
3. **lockfile 只经 npm 重新生成**，不手改；提交前核对 diff 只涉及这两个包。
4. 图标 PNG 与 `logo-1024.png` 保留。

## 4. 改动范围

与 `.gatescope.json` 的 `allow` 一致：

- 删除：`web/src/components/chat/ShareImageDialog.tsx`、`web/src/components/chat/ShareCardRenderer.tsx`、`web/scripts/generate-icons.js`
- 编辑：`web/src/components/chat/MessageContextMenu.tsx`、`web/src/components/chat/MessageBubble.tsx`、`web/src/utils/download.ts`、`web/src/utils/url.ts`、`web/package.json`、`web/package-lock.json`、`web/public/icons/README.md`、`tests/frontend-agent-identity.test.ts`

## 5. 非目标

- 不动 `EmojiAvatar`、`MarkdownRenderer`、`resolveAgentDisplayIdentity`、`downloadFromUrl`（仍有其他使用者）。
- 不改历史文档，不改 CI、hooks、Makefile，不涉及后端与 runner。
- 清理 B 的内容不在本任务。

## 6. 测试计划

- 基线：立项后在未改代码的分支上跑一次 `npm run verify`，结果记入 §8。
- 实现后：`npm run verify`、`node scripts/check-scope.mjs`；`cd web && npm run test:e2e`（Playwright 浏览器未装则如实注明未跑）。
- 人工冒烟（用户）：消息右键菜单无"生成分享图片"；AI 消息操作栏无分享按钮；消息与文件下载正常。

## 7. 风险

- 低。纯删除，入口两处，无后端改动。
- lockfile 由本机 npm 11.19.1 重新生成，若与原生成版本不同可能出现无关改动，提交前核对。
- 以后换图标需要手工替换 PNG。
