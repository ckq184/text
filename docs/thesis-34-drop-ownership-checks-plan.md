# THESIS-34 去数据归属：检查与过滤 实施计划

> 来源：[THESIS-34](issues4/THESIS-34-drop-ownership-checks.md)、[personal-slim 方案 §8.1](issues4/task-personal-slim-plan.md) 与台账 P2、P10。方案定范围与裁决，本文件定怎么落地。
> 依赖：THESIS-19、20 已完成并合入 main（`efcf4ba`）。
> 基线：`efcf4ba`（main，开工前 HEAD，回滚点）。基线测试实测：372 文件，3059 通过 / 23 跳过。
> 版本：v1（2026-11-27）。

## 1. 目标与完成条件

Web 账号侧不再判断"这个资源属于哪个用户"：归属检查收成"资源存在"检查，查询不再按归属列过滤。归属列保留不删，写入时仍填唯一账号 id（方案 P10）。单账号下"属主可访问"与"资源存在"是同一个结论，所以对唯一账号行为不变；被删掉的只是多账号下的隔离分支。

完成条件（与 issue 验收一致）：

1. `src/`、`web/src/` 不再出现 `canAccessGroup`、`canModifyGroup`、`canDeleteGroup`、`groupAccessDeniedResponse`、`owner-gate`、`checkOwnerActive`、`getUserHomeGroup`、`is_my_home`、`getGroupsByOwner`、`resolveTaskOwner` 及 `*ForUser` 访问器（否定断言除外）。
2. 不存在的工作区仍返回 404；主工作区仍不可删除。
3. 任务输出仍路由到 IM（direct 与 broadcast 两种模式）。
4. 归属列的写入路径全部保留（`created_by`、`owner_user_id`、`user_id`），不触发 `NOT NULL` 约束失败。
5. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
6. 文档同步：`docs/ACL-MATRIX.md` 改写为三层，`CLAUDE.md` §8 去掉"数据归属检查"，`README.md`、`docs/API.md` 同步，`tests/thesis-13-personal-docs.test.ts` 断言随之更新。

## 2. 执行前核实（按符号名在 `efcf4ba` 重定位）

issue 的行号是 `607d1b6` 的；19、20、22、24、25、27 合入后已漂移，以下按符号重新定位。

### 2.1 数量复核

| 项                                                 | issue（`607d1b6`）  | 现状（`efcf4ba`）                                                                                                                                      |
| -------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `canAccessGroup`/`canModifyGroup`/`canDeleteGroup` | 约 99 处            | 131 处 / 15 个文件（`routes/agents` 33、`routes/groups` 28、`routes/config` 15、`routes/files` 10、…）                                                 |
| `groupAccessDeniedResponse`                        | 36 处               | 36 处 / 6 个文件                                                                                                                                       |
| 按归属列过滤的 SQL                                 | 约 29 条            | 30 条：`agent_profiles` 6、`agent_builder_drafts` 5、`channel_accounts` 11、`registered_groups` 6、置顶 2                                              |
| `getUserHomeGroup`                                 | 11 处调用           | 定义 1 + 调用 10 处（`channel-mount-service` 2、`index` 4、`ipc/task-dispatch` 1、`ipc/watcher` 1、`routes/tasks` 2，另 `ensureUserHomeGroup` 内部 1） |
| `is_my_home`                                       | 后端 3、前端 8 文件 | 后端 3（`routes/groups.ts`）、前端 9 文件（THESIS-27 新增 `useAgentWorkspaceSections.ts`）                                                             |
| `src/owner-gate.ts`                                | 6 处调用            | 5 处调用（`index.ts` 3、`task-scheduler.ts` 2）                                                                                                        |
| 隔离测试套件                                       | 约 3.85k 行         | 8 个文件 3,820 行，但纯隔离用例只有 8 条，另有 3 个整文件（见 2.3）                                                                                    |

### 2.2 等价归属判断（issue 未逐条列出，按"或其等价归属判断"一并处理）

直接比较归属列与当前账号 id 的 21 处：

| 位置                                                       | 现状                                      | 处理                       |
| ---------------------------------------------------------- | ----------------------------------------- | -------------------------- |
| `src/routes/config.ts:2042`                                | `imGroup.created_by !== user.id` → 403    | 删（存在性已在上方检查）   |
| `src/routes/agent-profiles.ts:231`、`:743`                 | 工作区 `created_by !== user.id` 过滤      | 删                         |
| `src/routes/channel-accounts.ts:248`、`:736`、`:763`       | 默认工作区 / 已配对聊天的属主判断         | 删                         |
| `src/routes/workspaces.ts:134`、`:138`                     | Owner Profile 的 `owner_user_id` 属主判断 | 删（保留 `is_home` 判断）  |
| `src/routes/groups.ts:337`、`:341`、`:2227`                | 隐藏他人主工作区、可见性过滤、消息合并    | 删（见 D6、D7）            |
| `src/memory-service.ts:221`                                | 读写授权                                  | 收成存在性 + active        |
| `src/channel-mount-service.ts:189`、`:216`、`:805`、`:811` | 恢复默认挂载与账号一致性里的属主比对      | 删属主比对，保留账号一致性 |
| `src/channel-account-routing.ts:21`                        | 默认工作区属主比对                        | 删                         |
| `src/agent-profile-runtime.ts:187`                         | 档案工作区清单按属主过滤                  | 删                         |
| `src/ipc/memory-owner-ops.ts:172`                          | Home 登记 IM owner 的属主前置条件         | 删属主条件，保留 IM 侧条件 |
| `src/agent-builder-turn-auth.ts:176`、`:220`               | IM 来源登记的属主比对                     | 删属主比对，保留 IM 侧比对 |

### 2.3 测试套件核实（与 issue 的偏差）

issue 把 8 个文件约 3.85k 行整体记为"隔离测试"。逐条看标题后，纯隔离用例只有这些：

| 文件                                    | 纯隔离用例                                 | 其余（行为用例，必须保留）                                    |
| --------------------------------------- | ------------------------------------------ | ------------------------------------------------------------- |
| `tests/routes-agents-acl.test.ts`       | 3 条（非成员 404 ×2、属主变更并发拒绝 ×1） | 25 条：会话、IM 绑定、话题容器、并发写、原生话题导航          |
| `tests/routes-groups-owner-acl.test.ts` | 1 条（非属主读写 env）                     | 20 条：reset-owner、执行模式静默、删除、档案迁移、发布锁、env |
| `tests/routes-messages-acl.test.ts`     | 1 条（非属主 `/clear` 403）                | 7 条：参数校验、404、`/clear`、运行中插话与排队编辑           |
| `tests/routes-workspace-config-acl`     | 2 条（非属主 404 ×2）                      | 2 条正向用例                                                  |
| `tests/routes-stop-interrupt-acl`       | 1 条（非属主 404）                         | 1 条正向用例                                                  |
| `tests/task-acl.test.ts`                | 整个文件（旧 owner 语义）                  | 按 D4 改写为存在性契约                                        |
| `tests/user-home-isolation.test.ts`     | 整个文件（"不复用另一个账号的主工作区"）   | 按 D5 改写为"取唯一主工作区"                                  |
| `tests/owner-gate.test.ts`              | 整个文件                                   | 随 `owner-gate.ts` 删除                                       |

处置原则：**不整文件删**。带 ACL 后缀的 5 个路由套件只删或改写纯隔离用例，行为用例原样保留（文件名暂不改，避免无谓 churn）；`task-acl`、`user-home-isolation` 改写；`owner-gate` 删除。THESIS-22 审查的 Major 1（删文件时连带删掉仍被使用的用例）是前车之鉴。

## 3. 设计决定

以下是实现前定下的口径，均属方案 P2、P10 的落地方式；标 ★ 的需要在交付时由用户追认。

**D1 ★ 唯一账号的来源：新增 `getActiveAccount()`（`src/db.ts`）。**
非请求上下文（IM、IPC、调度器、启动回填）现在都靠读 `created_by` 反查账号，P10 禁止读路径再用归属列。新增一个只读访问器：`SELECT * FROM users WHERE status = 'active' ORDER BY created_at ASC LIMIT 1`，返回唯一 active 账号，没有则 `undefined`。按 `created_at` 升序是为了在遗留的测试账号库上结果确定。写路径上"填唯一账号 id"也用它（调用方手头有 `authUser.id` 的仍直接传）。

**D2 宿主机执行闸门改看唯一账号。**
`canExecuteOnHost()` 保留，实参从"工作区 `created_by` 对应的账号"换成 `getActiveAccount()`。THESIS-20 留下的"无 owner 的工作区仍拒绝宿主机执行"随之统一：不再按归属列拒绝，只看账号是否 active。涉及 `container-runner.ts`、`index.ts`（含 `isAdminHostOnlyOwner`）、`task-scheduler.ts`、`ipc/task-ops.ts`、`ipc/skill-registry-ops.ts`。

**D3 `isAdminHostOnlyOwner(ownerId)` 改名 `isAdminHostOnlyPolicyActive()`。**
它不再接 owner 参数，名字继续带 Owner 会误导；调用点与 3 个 IPC 依赖注入面同步改名（测试里只有 2 处引用）。

**D4 `src/owner-gate.ts` 与 5 处 owner 闸门删除。**
闸门的用途是"被管理员停用的属主，其消息与定时任务立即停摆"。现在已没有任何代码路径能把账号置为 `disabled`/`deleted`（THESIS-10、19 删掉了用户管理；`reset-admin` 只会置回 active），这个状态不可达。

**D5 `src/task-acl.ts` 收成存在性判断。**
`canIpcActorAccessGroup` 去掉 actor 解析与 `canAccessGroup` 依赖，目标工作区存在即可达；`canIpcActorManageTask` 保留"任务属于本工作区目录，或其绑定会话存在"两条路径。Home 能力边界（脚本任务、跨组投递）仍在调用点，不动。

**D6 `getUserHomeGroup(userId)` → `getHomeGroup()`：取唯一主工作区（`is_home = 1`，优先 `web:` JID）。**
`ensureUserHomeGroup(userId, username?)` 保留参数，用于新建时写 `created_by`；内部改调 `getHomeGroup()`。现有主工作区目录名（`web:main` / `web:home-{id}`）不改。

**D7 `is_my_home` → `is_home`，`can_modify` 与监控页 `ownerUsername` 删除。**

- `is_my_home`：后端字段删除，前端 9 个文件改读既有的 `is_home`。
- `can_modify` ★：`canModifyGroup` 没了之后恒为 `true`，从 3 个响应里删除（`GET/POST /api/groups`、`/api/workspaces`、Workspace Memory 工作区清单），前端约 8 个组件的只读门控一并裁掉。该字段未在 `docs/API.md` 记录，只有内置前端消费。
- `ownerUsername`：单账号下每行都是同一个名字，从 `GET /api/status` 删除，前端监控卡片改显示 `-`。

**D8 `*ForUser` / `*ByOwner` 访问器去归属参数与 SQL 过滤。**

| 现签名                                        | 新签名                                 |
| --------------------------------------------- | -------------------------------------- |
| `getAgentProfileForUser(id, userId)`          | `getActiveAgentProfile(id)`            |
| `listAgentProfilesForUser(userId)`            | `listAgentProfiles()`                  |
| `getAgentBuilderDraftForUser(id, userId)`     | `getAgentBuilderDraft(id)`             |
| `listReadyAgentBuilderDraftsForUser(userId)`  | `listReadyAgentBuilderDrafts()`        |
| `getChannelAccountForUser(id, userId)`        | 删除，用既有的 `getChannelAccount(id)` |
| `listChannelAccountsForUser(userId)`          | `listChannelAccounts()`                |
| `getDefaultChannelAccount(userId, provider)`  | `getDefaultChannelAccount(provider)`   |
| `getLegacyChannelAccount(userId, provider)`   | `getLegacyChannelAccount(provider)`    |
| `getGroupsByOwner(userId)`                    | 删除，用 `getAllRegisteredGroups()`    |
| `getUserPinnedGroups(userId)`                 | `getPinnedGroups()`                    |
| `updateAgentProfile(…, ownerUserId)` 等写路径 | 去掉 WHERE 里的 `owner_user_id = ?`    |
| `updateChannelAccount(id, userId, patch)`     | `updateChannelAccount(id, patch)`      |
| `deleteChannelAccount(id, userId)`            | `deleteChannelAccount(id)`             |
| `archiveAgentProfile(id, userId)`             | `archiveAgentProfile(id)`              |

`createAgentProfile`、`createChannelAccount`、`saveAgentBuilderDraft`、`pinGroup`、`unpinGroup` 的 INSERT 保留归属列传参；`listEnabledChannelAccounts` 的 `ORDER BY owner_user_id` 改为 `provider, created_at`。

**D9 四处附加含义的改写。**

| 位置                                                                                                                                  | 改写                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主工作区与内置档案的绑定：`assignWorkspaceAgentProfile`、`peekAgentProfileForWorkspace`、`getAgentProfileForWorkspace`、启动回填      | Home 判定只看 `is_home = 1`；默认档案查询不带 owner；回填不再按用户循环，`created_by IS NOT NULL` 过滤删除                                                                                               |
| 飞书白名单回填：`findEmptyAllowlistFeishuGroupsForUser`、`backfillEmptyAllowlistsForUser`、`backfillEmptyAllowlistsForChannelAccount` | 前两个删除（THESIS-22 后已零调用）；第三个去掉 `created_by = ?` 与 `userId` 参数，只按渠道账号过滤                                                                                                       |
| 渠道账号默认工作区：`resolveChannelAccountFallbackWorkspace`、`buildRestoreDefaultChannelMountUpdate`、`deleteGroupData` 的重指向 SQL | `default_workspace_jid` 指向的工作区存在即采用；兜底取唯一主工作区；删除工作区后的重指向同理。`ownerUserId` 参数与 `missing_owner` 原因删除，`account_mismatch` 只保留"JID 编码账号与行上账号不一致"一种 |
| 任务输出路由：`resolveTaskOwner`、`resolveTaskRoutingDecision` 的 `hasCreatedBy`、调度器的 `taskOwnerId` / `workspaceOwnerId`         | `src/task-utils.ts` 删除；`hasCreatedBy` 参数删除；通知 IM 用的账号取 `getActiveAccount()`                                                                                                               |

**D10 `hasConsistentChannelAccount(userId, imJid, group)` → `hasConsistentChannelAccount(imJid, group)`。**
只保留渠道多账号的一致性（JID 编码账号与行上账号、legacy 默认账号的历史 JID），属主比对删除。渠道多账号不是多用户代码，保留。

**D11 主工作区删除的响应保持 404。**
`DELETE /api/groups/:jid` 与 `GET …/delete-impact` 遇到 Home 仍返回 404 `Group not found`，与现状逐字一致；前端靠 `deletable: false` 不暴露入口。

### 明确不动（归其他包）

- **THESIS-35（运行时结构）**：`src/im-manager.ts` 的"用户→渠道"映射与 `getConnectedChannelTypes(userId)`、`src/group-broadcast-acl.ts` 与 `src/web.ts` 的 `allowedUserIds`、`buildOnNewChat`、配对码、`buildIsChatAuthorized` / `matchesChannelAccountAuthorization`、`src/index.ts` 里"可信私聊学 owner"的 `created_by` 比对（`:4583`）。本包只在访问器签名变化时机械改调用实参。
- **THESIS-36、37（按用户存储）**：`container-runner.ts`、`claude-context-resolver.ts`、`ipc/skill-registry-ops.ts`、`ipc/*-delivery.ts`、`feishu-cli-runtime.ts`、`script-runner.ts` 里把 `created_by` 当作存储路径或运行登记键的用法。
- **IM 侧访问控制**（方案 §3 第 2 条）：`owner_im_id`、`sender_allowlist`、`audience_mode`、`activation_mode`、`OWNER_REQUIRED_IM_COMMANDS`、`im-owner-gate`。
- **schema 与迁移**：不删列、不改唯一索引、不加版本。
- **`buildIsChatAuthorized` 之外不在上表的 `created_by` 读取**：实现中若遇到，先登记再决定，不顺手扩。

## 4. 测试策略（TDD）

1. **Red 契约**：新增 `tests/thesis-34-drop-ownership-checks.test.ts`，在基线上失败：
   - 源码扫描：`src/`、`web/src/` 对 §1.1 的符号零出现（扫描目录不含 `tests/`）；
   - 行为：不存在的工作区在 `GET /api/groups/:jid/messages`、`DELETE /api/groups/:jid`、`POST /api/groups/:jid/stop`、`POST /api/tasks` 上仍返回 404；`DELETE` 与 `delete-impact` 对 Home 返回 404；
   - 行为：`getHomeGroup()`、`listAgentProfiles()`、`getDefaultChannelAccount()`、`getPinnedGroups()` 不看归属列（插入第二账号名下的行后仍能读到）；
   - 行为：`resolveTaskRoutingDecision` 的 direct / broadcast / none 三态，`broadcastToOwnerIMChannels` 用全量登记群匹配；
   - 行为：`getActiveAccount()` 与 `canExecuteOnHost(getActiveAccount())`；无 active 账号时拒绝宿主机执行。
2. **Red 证据**：实现前在基线工作树上跑该文件，保存失败输出，写进交付记录。
3. **Green**：只写让契约通过的最小实现，再跑全量。
4. **既有用例的收敛**（按 2.3）：
   - 5 个带 ACL 后缀的路由套件：删或改写纯隔离用例，正向用例把"owner"措辞改成"登录账号"；两条用户夹具收成一条；
   - `tests/thesis-20-drop-role-backend.test.ts` 里"两个 admin 互相访问不到对方工作区"的断言改为"不再有归属隔离"；
   - `tests/thesis-13-personal-docs.test.ts` 按 ACL 文档的三层结构更新；
   - `tests/helpers/route-test-user.ts` 的多用户夹具若无调用方则删。
5. **文档契约**：`tests/frontend-agent-product-contract.test.ts`、`tests/thesis-13-personal-docs.test.ts` 等读源码文本的测试随实现更新，不删断言来让测试通过。

## 5. 任务拆解

| #   | 任务               | 主要文件                                                                                                                                                                                                                                     | 独立验收                                                   |
| --- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| T1  | 立项               | 本文件、`.gatescope.json`、issue、`docs/issues4/README.md`                                                                                                                                                                                   | base `efcf4ba`；check-scope 通过                           |
| T2  | Red 契约           | `tests/thesis-34-drop-ownership-checks.test.ts`                                                                                                                                                                                              | 在基线上失败，失败原因定位到归属残留                       |
| T3  | DB 访问器          | `src/db.ts`（D1、D8、D9 的 SQL 部分）、`src/host-execution-policy.ts`                                                                                                                                                                        | 契约里的访问器用例通过；归属列写入路径不变                 |
| T4  | Web 路由与服务     | `src/web-context.ts`、`src/routes/**`、`src/web.ts`、`src/memory-service.ts`、`src/channel-mount-service.ts`、`src/channel-account-routing.ts`、`src/agent-profile-runtime.ts`、`src/agent-builder.ts`、`src/capability-runtime-mutation.ts` | `can*Group` 零出现；404 与 Home 不可删用例通过             |
| T5  | 任务、IPC 与运行时 | `src/task-acl.ts`、`src/owner-gate.ts`、`src/task-utils.ts`、`src/task-routing.ts`、`src/task-scheduler.ts`、`src/index.ts`、`src/ipc/**`、`src/container-runner.ts`、`src/agent-builder-turn-auth.ts`                                       | owner 闸门零出现；任务路由用例通过；非 Home 脚本任务仍拒绝 |
| T6  | 前端               | `web/src/**`（9 个 `is_my_home` 文件、`can_modify` 门控、监控页）                                                                                                                                                                            | 前端类型检查通过；无孤儿导出                               |
| T7  | 测试收敛           | `tests/**`                                                                                                                                                                                                                                   | 全量 vitest 通过；行为用例无丢失                           |
| T8  | 文档               | `docs/ACL-MATRIX.md`、`docs/API.md`、`CLAUDE.md`、`README.md`、`docs/审查记录.md`                                                                                                                                                            | `npm run docs:check` 通过                                  |
| T9  | 门禁、审查与交付   | 全范围                                                                                                                                                                                                                                       | verify 六步 + check-scope；两轮独立审查；三处状态同步      |

回滚点：base `efcf4ba`；实现提交可单独 `git revert`。

## 6. 范围声明（`.gatescope.json` allow）

`.gatescope.json`、本文件、`docs/issues4/THESIS-34-drop-ownership-checks.md`、`docs/issues4/README.md`、`docs/审查记录.md`、`docs/ACL-MATRIX.md`、`docs/API.md`、`CLAUDE.md`、`README.md`、`src/routes/**`、`src/ipc/**`、`web/src/**`、`tests/**`，以及 `src/` 下 20 个具名文件：`web-context.ts`、`web.ts`、`db.ts`、`task-acl.ts`、`owner-gate.ts`、`task-utils.ts`、`task-routing.ts`、`task-scheduler.ts`、`index.ts`、`container-runner.ts`、`host-execution-policy.ts`、`memory-service.ts`、`channel-mount-service.ts`、`channel-account-routing.ts`、`agent-profile-runtime.ts`、`agent-builder.ts`、`agent-builder-turn-auth.ts`、`capability-runtime-mutation.ts`、`im-manager.ts`、`group-owner.ts`。

与 issue 预计路径的差异：

- 增列 `src/task-routing.ts`（`hasCreatedBy` 参数与 `getGroupsByOwner` 依赖）、`src/web.ts`、`src/memory-service.ts`（三处都有归属检查）、`src/agent-builder.ts`、`src/agent-builder-turn-auth.ts`、`src/agent-profile-runtime.ts`、`src/capability-runtime-mutation.ts`（`*ForUser` 调用方）、`src/host-execution-policy.ts`（错误文案）；
- 增列 `src/im-manager.ts`：只改 `getDefaultChannelAccount` / `getLegacyChannelAccount` 两处调用实参，不改映射结构；
- 增列 `src/group-owner.ts`：只改一条引用了被删函数的注释；
- `src/index.ts`、`src/container-runner.ts` 只改 §3 登记的调用点，不动归 THESIS-35、36、37 的部分。

## 7. 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. `git grep -n -E "canAccessGroup|canModifyGroup|canDeleteGroup|getUserHomeGroup|is_my_home|owner-gate" -- src web/src` 只剩否定断言；契约测试另外锁定 `groupAccessDeniedResponse`、`checkOwnerActive`、`getGroupsByOwner`、`resolveTaskOwner`、`*ForUser`。
3. 四门禁证据：① 测试 ② 类型检查 ③ 构建 ④ diff 范围，均附实际命令与输出。
4. 写入路径抽查：新建工作区、新建 Agent 档案、新建渠道账号、新建定时任务、置顶后，归属列均有值。
5. 人工冒烟（用户）：工作区列表、新建与删除工作区（主工作区不可删）、Agent 档案列表与编辑、渠道账号列表、定时任务列表与运行结果推送到 IM。

## 8. 风险与回滚

- **改动面大**：后端约 40 个文件。靠"类型检查 + 全量测试 + 源码扫描契约"三重兜底；每改完一组就跑定向测试。
- **行为变化只发生在多账号数据上**：遗留库里另一个账号名下的工作区、档案、渠道账号、置顶，升级后会出现在唯一账号的列表里。方案 v1.1 已接受（本机均为测试账号）；交付记录里会写明。
- **`can_modify`、`ownerUsername`、`is_my_home` 三个响应字段删除**：只有内置前端消费，已随包改前端；若有外部脚本读这些字段会失效。
- **Home 删除返回 404 而非 403**：与现状一致，不新增错误码。
- **`isAdminHostOnlyOwner` 改名**：IPC 依赖注入面同步，`tests/ipc-type-bidirectional-contract` 等扫描测试随改。
- 回滚：`git revert` 任务提交区间；归属列数据未被改写，回滚后旧逻辑可直接工作。

## 9. 执行偏差（实现后补记）

（待填）
