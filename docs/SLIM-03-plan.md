# SLIM-03 DB 小合并与 Bun 兼容层移除 实施计划

> 来源：用户任务书（2026-12-02），依据只读审计（锚点基线 `1c07bf7`；`db/` 与
> `sqlite-compat` 自该 commit 未被 SLIM-01/02 改动，已用符号名复核，行号未漂移）。
> 基线 / 回滚点：`f519ace3bd35c6398ca8b3a8256bcaa1c7f3bdf7`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-03-db-cleanup` / `.claude/worktrees/slim-03`。
> 版本：v1.3（2026-12-02，审查 Major 修复：经用户批准新增 C 原子性回归测试）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（32.8s；403 文件 /
> 3,331 通过 / 23 跳过）。

## 1. 目标

以清理为主，降低 DB 层重复；唯一的行为改动是 C 项：删除聊天/代理/任务虚拟
会话时补事务，属于修缺陷，不是重构。

- A：删除永远不走的 Bun 兼容层 `src/sqlite-compat.ts`，5 处改为直接导入
  `better-sqlite3`。
- B：`src/db/web-accessors.ts` 中重复 6 次的 20 列 SELECT 清单抽为模块级常量。
- C：`deleteMessagesForChatJid` 委托 `deleteChatHistory`，保留两个导出名与签名，
  消除两条 DELETE 无事务的崩溃窗口。

## 2. 验收条件

1. A：`src/sqlite-compat.ts` 删除；以下 5 处改为直接导入 `better-sqlite3`
   （`tsconfig` 已开 `esModuleInterop`，默认导入即可）：
   - `src/db.ts:23` → `import Database from 'better-sqlite3';`
   - `src/db/connection.ts:12` → `import type Database from 'better-sqlite3';`（只改 import 行）
   - `src/db-schema/context.ts:1` → `import Database from 'better-sqlite3';`（只改 import 行）
   - `src/db/tasks.ts:11` → `import Database from 'better-sqlite3';`
   - `tests/schema-v46-migration.test.ts:5` → `import Database from 'better-sqlite3';`

   A 完成后跑 `make typecheck` 与
   `npx vitest run tests/schema-v46-migration.test.ts`，验证编译产物与测试链路。
   `grep -rn 'sqlite-compat' src tests scripts container Makefile` 零命中。
   1a. （v1.1 扩围，用户已批准）`src/memory-store.ts`、`src/channel-reliability-store.ts`、
   `src/owner-profile-store.ts` 的本地 `SqliteDatabase` 接口把
   `transaction<T extends (...args: never[]) => unknown>(fn: T): T;` 改为
   `transaction: InstanceType<typeof Database>['transaction'];`，各加 1 行
   `import type Database from 'better-sqlite3';`。纯类型对齐：不改运行时行为、
   DB schema、迁移链或对外 API。

2. B：`src/db/web-accessors.ts` 新增一个模块级 `MESSAGE_COLUMNS` 常量，6 处
   SELECT 列清单（`getMessagesPage` 两个分支、`getMessagesAfter`、
   `getMessagesPageMulti` 两个分支、`getMessagesAfterMulti`）改为
   `${MESSAGE_COLUMNS}` 插值。20 列的顺序、别名与 6 处 token 集合逐字不变；
   查询条件、LIMIT、排序、`normalizeMessageRow` 一律不动。
3. C：`deleteMessagesForChatJid` 改为 `deleteChatHistory(chatJid)` 委托，两个
   导出名与签名保留；调用方（`src/task-scheduler.ts:422`、`src/ipc/watcher.ts:694`、
   `src/routes/agents.ts:463`）不改。`tests/thesis-33-db-split-rest.test.ts` 的
   导出清单断言原样通过。
   3a. （v1.3，审查 Major 修复，用户已批准）`tests/channel-account-pairing.test.ts`
   新增真实 DB 回归测试：在 `BEFORE DELETE ON chats` 的 `RAISE(ABORT)` 触发器下
   调用 `deleteMessagesForChatJid`，断言抛出且 messages/chats 均保留；若实现退回
   两条无事务 DELETE，该断言失败。
4. B 完成后定向跑引用这些查询的测试（见 §6.2）；C 完成后定向跑
   `tests/thesis-33-db-split-rest.test.ts`、`tests/channel-account-pairing.test.ts`
   及调用方相关测试（见 §6.3）。
5. 整批：`npm run verify` 6/6、`node scripts/check-scope.mjs` 零范围外。
6. 不新增/删除依赖（本批 −0 依赖）、不关类型检查、不跳测试、不屏蔽 lint、
   不用 `--no-verify`；不改测试断言来让测试变绿。
7. 一次提交，格式：`refactor: slim-batch3 - 移除 Bun 兼容层并合并 DB 小重复`。
8. 预计 diff 11 个实现文件（含 v1.1 扩围的 3 个 store 文件）、< 100 行；超了
   停下重新分包。

## 3. 非目标（明确不做）

- 不删 `getRouterState` 的重复 SQL（`src/db.ts:126-135` 与
  `src/db/sessions.ts:10-15`，迁移前备份要用）。
- 不碰 `channel_mounts` / `agent_channel_mounts` 双写。
- 不改 DB schema、迁移链；`src/db-schema/context.ts` 只改第 1 行 import，
  接口与注释都不动。
- 不动 THESIS-33 的拆分结构与模块边界，不新增模块。
- 不顺手格式化、不改 SQL 文案、不改错误信息。
- 不删 `deleteMessagesForChatJid`、不改其调用方、不把两条 DELETE 抽成第三种新函数。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥与环境变量值。
- 不 push、不合入 main、不删工作树。

## 4. 改动范围（与 `.gatescope.json` allow 一致）

- `.gatescope.json`
- `docs/SLIM-03-plan.md`
- `docs/审查记录.md`（独立审查结论落档用）
- `src/sqlite-compat.ts`（删除）
- `src/db.ts`
- `src/db/connection.ts`
- `src/db/tasks.ts`
- `src/db/web-accessors.ts`
- `src/db/chats.ts`
- `src/db-schema/context.ts`
- `src/memory-store.ts`（v1.1 扩围：仅类型对齐）
- `src/channel-reliability-store.ts`（v1.1 扩围：仅类型对齐）
- `src/owner-profile-store.ts`（v1.1 扩围：仅类型对齐）
- `tests/schema-v46-migration.test.ts`
- `tests/channel-account-pairing.test.ts`（v1.3 扩围：仅新增 C 原子性回归测试）

## 5. 现状核对（开工前 grep / 阅读）

### A. sqlite-compat 引用

`grep -rn 'sqlite-compat' src tests scripts docs container Makefile package.json`：

- 代码引用 5 处，与任务书一致：`src/db.ts:23`、`src/db/connection.ts:12`、
  `src/db/tasks.ts:11`、`src/db-schema/context.ts:1`、
  `tests/schema-v46-migration.test.ts:5`。
- 文档残留 1 处：`docs/SLIM-01-plan.md:31`（「`sqlite-compat.ts` 的 Bun 分支：
  属批 3」历史记载），不在 allow，见 §6 裁决点。

`sqlite-compat.ts` 共 22 行，只在 `globalThis.Bun` 存在时走 `bun:sqlite`；
CLAUDE.md §10 明文只用 Node/npm，该分支不可达。5 处用途均为构造函数类型 /
`new Database(path)`；`@types/better-sqlite3` 已随项目安装。

### B. 20 列清单

脚本比对 6 处匹配段，空白归一后 `unique normalized: 1`（20 列顺序完全一致）：

```
id, chat_jid, source_jid, sender, sender_name, content, timestamp, is_from_me,
attachments, token_usage, channel_context, turn_id, session_id, source_kind,
finalization_reason, delivery_mode, delivery_status, delivery_run_id,
delivery_priority, delivery_updated_at
```

6 处位置：`web-accessors.ts:52-54`、`61-63`、`89-91`、`154-156`、`161-163`、
`191-193`。

### C. delete 两函数

- `src/db/chats.ts:750-756` `deleteChatHistory`：`DELETE FROM messages` +
  `DELETE FROM chats` 包在 `getDatabase().transaction(...)` 内。
- `src/db/chats.ts:758-761` `deleteMessagesForChatJid`：同样两条 DELETE，
  无事务。
- 调用方：`src/task-scheduler.ts:422`（完成后清理虚拟会话）、
  `src/ipc/watcher.ts:694`（隔离任务完成清理）、
  `src/routes/agents.ts:463`（删除 agent 会话）。均从 `db.js` 导入，本批不改。
- `tests/thesis-33-db-split-rest.test.ts:72-73` 将两个导出名列入契约清单；
  本批保留两个名字，断言不动。

## 6. 实施与定向验证

### 6.1 顺序

A → B → C。A 后 `make typecheck` + 定向迁移测试；B、C 后按下述范围定向跑。

### 6.2 B 的定向测试

`grep -rln 'getMessagesPage\|getMessagesAfter\|getMessagesPageMulti\|getMessagesAfterMulti' tests`：

- `tests/conversation-history.test.ts`（mock `getMessagesPage`）
- `tests/routes-messages-acl.test.ts`
- `tests/follow-up-queue-db.test.ts`
- `tests/task-scheduler-contract.test.ts`
- `tests/channel-turn-context.test.ts`
- `tests/schema-v64-feishu-reference-content.test.ts`
- `tests/thesis-33-db-split-rest.test.ts`（导出清单）

### 6.3 C 的定向测试

- `tests/thesis-33-db-split-rest.test.ts`（导出清单 + 模块边界）
- `tests/channel-account-pairing.test.ts`（直接调 `deleteChatHistory` 成功路径）
- `tests/task-scheduler-contract.test.ts`（任务完成后
  `getMessagesPage(virtualChatJid)` 为空、chat 记录删除；C 成功路径的间接运行时覆盖）
- `tests/routes-agents-acl.test.ts`（仅覆盖绑定阻断 409，不覆盖成功删除路径）
- `tests/isolated-task-ipc.test.ts`（仅覆盖 IPC 目录清理，不断言 DB 删除）
- `tests/channel-account-pairing.test.ts`（v1.3 新增）真实 DB 回归测试：触发器
  `RAISE(ABORT)` 下断言 `deleteMessagesForChatJid` 抛出且 messages/chats 均保留；
  实现退回两条无事务 DELETE 时该断言失败，锁住 C 的原子性。

### 6.4 整批门禁

`npm run verify` + `node scripts/check-scope.mjs` + `git diff --check`；交付贴
四门禁证据（测试、类型检查、构建、diff 范围）、净减行数（生产/测试分开）、
`git diff --stat`、跳过的项与剩余风险。

## 7. 已知差异与裁决点

1. `docs/SLIM-01-plan.md:31` 仍有一处 `sqlite-compat` 文字记载。该文件不在
   allow，按「只改 allow 路径」不能动。建议把它视为历史计划记载，A 的
   「零残留」按代码/导入残留验收；若要求字面零残留，需把该文件加入 allow
   并改写历史 plan（不推荐）。
2. 任务书估计 B −12 行、C −4 行；按实际改动 B 为 6×(−2 行) + 常量 3 行 +
   1 空行 ≈ −8 行，C 为 −1 行。以实际 `git diff --stat` 为准，不影响验收语义。
3. 任务书假定「5 处直接默认导入即可」；实测 `make typecheck` 失败 6 处
   （`src/db.ts:404,405,425,426`、`src/db-schema/auth-tables.ts:75,76`），原因：
   旧 `sqlite-compat.ts` 导出 `any`，掩盖了 `@types/better-sqlite3` 的
   `transaction<T>(fn: T): Transaction<T>` 与 3 个模块局部接口
   `transaction<T>(fn: T): T` 的泛型不兼容。最小修法为仅类型对齐这 3 个接口
   （仓库外探针 tsc 验证通过），已获用户批准扩 allow；不改运行时与 schema。

## 8. 回滚

工作树内 `git reset --hard f519ace3bd35c6398ca8b3a8256bcaa1c7f3bdf7`
（未提交前）；若已提交，回退本批提交即可。分支与工作树保留给用户验收，
不 push、不合并。
