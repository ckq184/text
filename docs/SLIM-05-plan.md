# SLIM-05 删除 10 条无调用方 HTTP 路由 实施计划

> 来源：用户任务书（2026-12-02），依据只读审计 #2（锚点 `1c07bf7`）。
> 基线 / 回滚点：`4fdb9406b7069765e5cdeb01e81bc30f6b276164`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-05-route-prune` / `.claude/worktrees/slim-05`。
> 版本：v1.0（2026-12-02）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（44.4s），
> 测试 403 文件 / 3,332 通过 / 23 跳过（3,355）。

## 1. 目标

删除仓内无生产调用方的 10 条 HTTP 路由及其 route-exclusive 符号，测试与文档
同提交同步。这是对外 API 变更：不提供替代路由、兼容层或 410 占位。

保留 `POST /api/groups/:jid/reset-owner` 与 `POST /api/groups/:jid/stop`；
`src/routes/groups.ts` 完全不动。

## 2. 锚点核对（开工前）

- `git diff 1c07bf7 HEAD -- src/routes/config.ts src/routes/workspaces.ts
src/runtime-config.ts src/schemas.ts`：空，行号锚点有效。
- 三个测试文件与 `docs/API.md`、`docs/ACL-MATRIX.md`、
  `docs/workspace-memory-v2.md` 自 `1c07bf7` 起同样零改动。
- 符号唯一性 grep（`src`、`tests`、`web/src`、`scripts`、`container`）：
  - `saveBalancingConfig`、`BalancingConfigSchema`、`applyClaudeConfigToAllGroups`：
    仅定义处 + `src/routes/config.ts` 被删路由/函数使用。
  - `serializeMount`、`resolveOwnerProfileAccess`、`ownerProfileError`、
    `CkqclawOwnerProfileMutationSchema`：仅 `src/routes/workspaces.ts`。
  - `set|clear|skipCkqclawOwner...`：`src/ipc/memory-owner-ops.ts` 的生产调用
    保留；删除路由只移除 `workspaces.ts` 的 import。
  - `getCkqclawOwnerProfileProjection`：除 `owner-profile-store.ts` 内部多处调用
    外，还有两份测试（`tests/ckqclaw-owner-profile-store.test.ts`、
    `tests/routes-groups-rebuild-memory.test.ts`）直接使用，**不是零引用**，
    本批不删。交付的「剩余可删项」按事实写明。
  - `getBalancingConfig`（`config.ts`、`container-runner.ts` 在用）、
    `getEffectiveExternalDir`（agent-builder、container-runner、skills/mcp
    路由等在用）、`withClaudeConfigMutationLock`、
    `mutateClaudeConfigForAllGroups`（其余 provider 路由在用）：全部保留。
- `web/src`、`web/tests` 对这 10 条路径零引用，前端不受影响。
- 审计“156 → 146”计数口径无法复现：按可复现命令
  `grep -rE "^[A-Za-z]+Routes\.(get|post|put|patch|delete)\(" src/routes/*.ts | wc -l`
  在 `1c07bf7` 与 `4fdb940` 均为 127；删除 10 条后应为 117（Δ −10）。
  交付同时附该命令与结果，绝对数与审计口径差异按事实说明。

### 2a. 待用户裁决：审计遗漏的测试依赖

`tests/routes-workspace-interaction-mode.test.ts:129` 在用例
「creation persists proactive and groups/workspaces serialize it」中调用
`GET /api/workspaces/:jid`，断言 `workspace.interaction_mode`。该文件不在任务书
§3/§6 的 allow 列表内。

**用户裁决（2026-12-02）：改为列表断言，并把该文件加入 `.gatescope.json`
allow。** 用例 1 的 detail 断言改为调用仍保留的 `GET /api/workspaces` 列表，
从 `workspaces` 中按 `jid` 断言 `interaction_mode`（列表已返回该字段），用例
意图不变。

### 2b. 开工后补记：路由计数锚点测试

`tests/api-route-caller-contract.test.ts:279` 的结构锚点硬编码
`routes.length > 150`。删除 10 条后扫描器实测 146，与任务书 §8.4 的
「156 → 146」口径完全吻合（该测试就是审计计数来源）。把下界调整为
`> 140` 并更新注释；该文件加入 `.gatescope.json` allow。仅改结构锚点，
不动匹配规则与契约断言。

## 3. 10 条路由与连带符号

### 范围 A：`src/routes/config.ts`（4 条）

| 路由                           | 连带删除                                                                                       | 保留                                                             |
| ------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `PUT /claude/balancing`        | `saveBalancingConfig`（runtime-config.ts）、`BalancingConfigSchema`（schemas.ts）、两处 import | `getBalancingConfig`                                             |
| `POST /claude/apply`           | `applyClaudeConfigToAllGroups`（config.ts）                                                    | `mutateClaudeConfigForAllGroups`、`withClaudeConfigMutationLock` |
| `GET /external-resources`      | 路由本体                                                                                       | `getEffectiveExternalDir`（runtime-config.ts）                   |
| `GET /external-resources/rule` | 路由本体、config.ts 的 `getEffectiveExternalDir` import                                        | `fs` / `path` import（config.ts:1285 另有使用）                  |

### 范围 B：`src/routes/workspaces.ts`（6 条）

删除 `GET /mounts`、`GET /:jid/owner-profile`、`PATCH /:jid/owner-profile`、
`GET /:jid`、`GET /:jid/runtime-sessions`、`GET /:jid/channel-mounts`。

连带删除：`serializeMount`、`resolveOwnerProfileAccess`、`ownerProfileError`、
`CkqclawOwnerProfileMutationSchema`（schemas.ts），以及 `workspaces.ts` 中
`zodBadRequest`、`type Context`、`AuthUser`、`AgentChannelMountRecord`、
owner-profile-store 全部六个 import。

保留：`GET /api/workspaces`、`serializeWorkspaceSummary`、`listWorkspaces`、
`listWorkspaceRecords`、`resolveWorkspaceAccess`、`getAgentProfileSnapshot`、
`listAgentChannelMountsByWorkspace`、`listWorkspaceRuntimeSessionsByWorkspace`
（summary 计数在用）。文件头路由注释同步改为仅 `GET /`。

## 4. 测试处理（逐条说明删除理由）

1. `tests/routes-workspaces.test.ts`（3 → 1）
   - 保留并只留 `GET /api/workspaces` 列表断言；删除同用例 detail 的
     `runtime_sessions` / `channel_mounts` 断言，fixture 保留（列表计数仍需要）。
     用例标题改为「owner can list workspace summaries with session and mount counts」。
   - 删除「an unknown workspace is a 404 on the detail and sub-resource routes」：
     目标路由已不存在，404 不再验证任何准入逻辑。
   - 删除「mount listing covers every workspace regardless of created_by」：
     `GET /mounts` 已删除。
   - 顺带移除因删用例而不再使用的 `OTHER_OWNER_ID` 与用户 fixture 循环。
2. `tests/routes-ckqclaw-owner-profile.test.ts`（4 → 1）
   - 删除 get/set/update/clear、skip onboarding、non-Home/custom 404 三个用例：
     被测 HTTP 路由已删除；store 行为仍由
     `tests/ckqclaw-owner-profile-store.test.ts` 覆盖。
   - 保留「generic Workspace Memory API cannot create, update, or forget the
     reserved item」。其 setup 原通过 PATCH owner-profile 路由创建保留项，
     改为直接调用 `setCkqclawOwnerPreferredAddress()`（context 用
     `web_user` + `actorId: OWNER_ID`），这是唯一 fixture 改动。
   - 移除 `workspaceRoutes` import、`ownerProfileRequest` helper 与不再使用的
     `homeJid`；`describe` 标题改为通用 Memory 保留项语义。
3. `tests/routes-provider-runtime-apply.test.ts`（−3）
   - 删除「serializes manual apply with a concurrent provider mutation」
     （1 个）与 test.each 的 2 个「returns a non-2xx status when manual apply
     fails ...」：仅入口 `POST /claude/apply` 已删除。
   - 其余 provider PATCH/toggle/delete 用例全部保留。
   - 覆盖缺口：删除手动 apply 入口后，「manual apply 与 provider mutation 串行」
     不再有 HTTP 层测试；`withClaudeConfigMutationLock` 仍被其它路由使用，
     本批不为补缺口新写测试。
4. `tests/routes-workspace-interaction-mode.test.ts`（仅 2a 获批时）
   - 用例 1 的 detail 断言改为列表断言，其余三个用例不动。
5. balancing / external-resources 本来无测试，不新增。

## 5. 文档同步（同提交）

1. `docs/API.md`
   - Agent-first 工作区投影：只保留 `GET /api/workspaces`；删除 4 条路由条目
     与「`/:jid/runtime-sessions` 与 `/:jid/channel-mounts` …保留给运维与外部
     调用方」整段。
   - CKQClaw Owner Profile 小节：删除 2 条路由条目与 PATCH 示例；保留一句现行
     事实——Owner Profile 仅由 Home Workspace 的 `miniclaw_owner_profile`
     运行时工具管理，`ckqclaw.owner.preferred_address` 仍不能通过通用 Memory API
     创建、更新或忘记。
   - Provider 段删 `PUT /claude/balancing`、`POST /claude/apply`。
   - 系统段删两条 `external-resources`。
   - `POST /api/groups/:jid/stop` 与 `reset-owner` 条目保持不动。
2. `docs/ACL-MATRIX.md` §1.5.5：写明 HTTP 路由已删除；保留 runtime IPC 的
   Home/默认 CKQClaw 约束与 set/clear/skip 的 active-batch 约束，不再引用已删路由。
3. `docs/workspace-memory-v2.md`：只把「专用工具或
   `/api/workspaces/:jid/owner-profile` 管理」改为「专用工具管理」；存储/ACL
   语义不动。
4. 历史文档（`docs/issues*`、`docs/thesis*`、`docs/issue*`、`docs/SLIM-0*-plan.md`
   等）不改。

## 6. 非目标（任务书 §5 逐条）

- 不动 `src/routes/groups.ts`、`reset-owner`、`stop`。
- 不删 `getBalancingConfig`、`getEffectiveExternalDir`、
  `withClaudeConfigMutationLock`、`mutateClaudeConfigForAllGroups`、
  owner-profile-store 的任何导出。
- 不改剩余路由的 ACL、响应结构、错误码、日志。
- 不改 DB schema、迁移链、前端 `web/src`。
- 不为被删能力提供替代路由、兼容层或 410 占位。
- 不顺手格式化、不改历史文档。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥与环境变量值。
- 不新增/删除依赖（−0）；不关类型检查、不跳测试、不屏蔽 lint、不用
  `--no-verify`；不 push、不合入 main、不删工作树。

## 7. 验收条件

1. 10 条路由路径字符串在 `src`、`tests`、`web/src`、`scripts`、`container`
   零残留（历史 docs 除外）。
2. 被删符号在 `src`、`tests` 零残留；保留符号仍有生产调用方。
3. 逐文件清理 import（tsconfig 未开 `noUnusedLocals`，typecheck 不会代劳），
   交付给出 import 变化清单。
4. 定向测试：
   `npx vitest run tests/routes-workspaces.test.ts tests/routes-ckqclaw-owner-profile.test.ts tests/routes-provider-runtime-apply.test.ts`
   （2a 获批时追加 `tests/routes-workspace-interaction-mode.test.ts`）。
   预期测试数从 3,355 降到 3,347（−8，含 2a 的用例改写不删）。
5. `npm run verify` 6/6 + `node scripts/check-scope.mjs` 零范围外。
6. 路由注册数按 §2 的可复现命令 127 → 117（Δ −10）。
7. 一次提交，格式 `refactor: slim-batch5 - 删除 10 条无调用方路由`。

## 8. 回滚点

开工前 HEAD：`4fdb9406b7069765e5cdeb01e81bc30f6b276164`（`.gatescope.json`
`base`）。未提交前 `git checkout -- .` 即可回滚；提交后 revert 该提交。

## 9. 改动范围（与 `.gatescope.json` allow 一致）

`.gatescope.json`、`docs/SLIM-05-plan.md`、`docs/审查记录.md`、`docs/API.md`、
`docs/ACL-MATRIX.md`、`docs/workspace-memory-v2.md`、`src/routes/config.ts`、
`src/routes/workspaces.ts`、`src/runtime-config.ts`、`src/schemas.ts`、
`tests/routes-workspaces.test.ts`、`tests/routes-ckqclaw-owner-profile.test.ts`、
`tests/routes-provider-runtime-apply.test.ts`；
2a 获批时追加 `tests/routes-workspace-interaction-mode.test.ts`；
2b 追加 `tests/api-route-caller-contract.test.ts`。

预计 15 个文件（含两个补记测试文件）、生产净减约 −380 行；生产 diff 超约
600 行或总文件超过约 18 个时停下重新分包。

## 10. 实施顺序

范围 A（删完 grep + `make typecheck`）→ 范围 B（删完 grep + `make typecheck`）→
测试同步 → 文档同步 → 定向测试 → `npm run verify` → `check-scope` → 一次提交。
