# THESIS-36 Skills 与 feishu-cli 单一目录 实施计划

> 来源：[THESIS-36](issues4/THESIS-36-single-dir-skills.md)、[personal-slim 方案 P2、P8、§8.3](issues4/task-personal-slim-plan.md)。
> 依赖：THESIS-19、20 已完成并合入 main。
> 基线：原开工 HEAD `234ad7f`；THESIS-35 合入 main 后，本分支按"后合入方先 rebase"变基到 `340520b`，最终评审/门禁与回滚点均以 `340520b` 为准。基线实测：`234ad7f` 上 `npm run verify` 6/6 全绿（377 文件，3138 通过 / 23 跳过，45.2s）；变基后最终门禁结果见交付记录。
> 分支 / 工作树：`claude/thesis-36-single-dir-skills` / `.claude/worktrees/thesis-36`。
> 版本：v1.2（2026-11-27）。v1.1 在实现中对 D2 做必要更正：账户锁键必须在 `agent-profiles`/`mcp-servers`/`agent-builder` 同步使用，否则 Skills 变更与 Agent 策略写入不再互斥；v1.2 记录 THESIS-35 合入后变基、上述三处与 `capability-lock.ts` 改由 THESIS-35 提供，本包不再重复修改。

## 1. 目标与完成条件

个人托管 Skills 只存在一个固定目录 `data/skills/`（含 `.skills-manifest.json`），feishu-cli 登录态只存在一个固定目录 `data/config/user-cli/feishu-cli/`；Skills 的派生运行时缓存不再按账号分目录。旧的按账号目录不再读取，不写搬迁（方案 P8）。单账号下所有路径与沿途参数不再携带用户 id。

完成条件：

1. `src/` 不再构造 `data/skills/{userId}`、`data/config/user-cli/{ownerId}`；`data/skills/` 与 `data/config/user-cli/feishu-cli/` 成为唯一读写位置。`data/skills/{userId}` 的旧目录不被读取（其下没有根级 `SKILL.md`，扫描器自然不会把它当 Skill）。
2. Skills 派生缓存改为 `data/agent-profile-runtime/{profileId}/v{N}/skills`，不再带 owner 段；旧缓存不被新代码读取。
3. `src/routes/skills.ts` 的 install/list/detail/toggle/delete/import/reinstall 全程不再需要 userId；导出的 `installSkillForUser`、`deleteSkillForUser` 去掉 userId 参数，IPC 不再为安装 Skill 查找工作区 owner。
4. `agent-profile-policy`、`agent-builder`、`agent-capability-preview`、`claude-context-resolver`、`container-runner` 的 Skills 路径与 `container-runner` 的 feishu-cli 挂载源都指向固定目录。
5. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过；`CLAUDE.md` §7 与 `docs/ACL-MATRIX.md` 的存储口径同步。
6. 人工冒烟（用户）：能力页安装 Skill，挂到 Agent，在容器模式与宿主机模式各调用一次。

基线实测：`npm run verify` 6/6 全绿（377 文件，3138 通过 / 23 跳过，45.2s）。

## 2. 执行前核实（base `234ad7f`，issue 行号基于 `607d1b6` 已漂移）

### 2.1 本机数据目录（只读）

| 项                            | 核实结果                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------- |
| `data/skills/`                | **不存在**。没有旧的按账号子目录，新固定目录与旧路径不会同名冲突，直接使用 `data/skills/` |
| `data/config/user-cli/`       | **不存在**。没有旧的按账号 feishu-cli 状态，直接使用 `data/config/user-cli/feishu-cli/`   |
| `data/agent-profile-runtime/` | **不存在**。没有旧派生缓存，不存在符号链接被误读的风险                                    |
| `data/config/`                | 只有 provider、pi-agent、session secret；未读取内容，未写入                               |

结论：issue §执行前核实 的两种冲突都不存在，不启用"专用子目录"备选。

### 2.2 代码现状（按符号重定位）

| 项                                | 现状                                                                                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/routes/skills.ts`            | 1,551 行，`userId` 50 处；`getUserSkillsDir`/`getSkillsManifestPath` 在 :111/:119；锁 :563–:600；全部路由取 `authUser.id` 只为往下传                                            |
| `src/ipc/skill-registry-ops.ts`   | 安装/卸载前查 `created_by` 作为 userId（:110–:135、:188–:212）；无 owner 时直接失败                                                                                             |
| `src/agent-profile-policy.ts`     | `validateRuntimePolicyReferences` 用 `DATA_DIR/skills/{userId}`（:58）校验 Skill；userId 同时用于 MCP（THESIS-37 范围）                                                         |
| `src/agent-builder.ts`            | 能力目录扫描 `DATA_DIR/skills/{actor.user.id}`（:199）                                                                                                                          |
| `src/agent-capability-preview.ts` | managed 层 `DATA_DIR/skills/{owner_user_id}`（:160）；owner_user_id 同时用于 MCP 预览（THESIS-37 范围）                                                                         |
| `src/claude-context-resolver.ts`  | `userSkillsDir` 由 `mountUserSkills && ownerId` 决定（:262–:267）；ownerId 只服务这一处                                                                                         |
| `src/container-runner.ts`         | 自定义策略源 `DATA_DIR/skills/{ownerId}`（:578）、派生缓存 `agent-profile-runtime/{ownerId}/...`（:611–:621）、feishu-cli `config/user-cli/{ownerId}/feishu-cli`（:1157–:1170） |
| 容器内路径                        | `/workspace/effective-skills/{id}`、`/home/node/.feishu-cli` 不含用户 id，`container/agent-runner` 不改                                                                         |

受影响测试：`routes-skills-governance`、`routes-skills-reinstall-runtime`、`routes-skills-import`、`claude-context-resolver`、`agent-capability-preview`、`effective-skill-resolver`（路径夹具）；`agent-builder`、`routes-agent-profiles` 不直接断言 Skills 路径，预计不改。

## 3. 设计决定

**D1 固定目录与 manifest。**

```ts
function getUserSkillsDir(): string {
  return path.join(DATA_DIR, 'skills');
}
function getSkillsManifestPath(): string {
  return path.join(DATA_DIR, 'skills', '.skills-manifest.json');
}
```

保留函数名（"user-level/managed Skill" 语义仍在，只是不再按账号隔离）。`validateSkillPath` 的 root 同步变为固定目录；`.skills-manifest.json` 是文件、隐藏备份目录以 `.` 开头，扫描器只看目录且要求根级 `SKILL.md`，不会误报。

**D2 Skills 模块内锁去用户维度。**

- `skillMutationLocks: Map<string, State>` 收成单个模块级 `State`（单账号下同一把进程内串行锁）。
- `withUserSkillMutationLock(userId)` → `withSkillMutationLock()`；能力作用域锁键用 `ACCOUNT_CAPABILITY_LOCK_KEY`。为保持"能力变更与 Agent 策略写入互斥"不变（`capability-lock.ts` 的约定），`agent-profiles`、`mcp-servers`、`agent-builder` 的同一作用域锁同步改用账户键；与并行 THESIS-35 的同一设计一致，合并时取同值。`userCapabilityLockKey` 暂留（仅测试可达），由 THESIS-35 删除。

**D3 派生缓存去 owner 段。**

`data/agent-profile-runtime/{profileId}/v{N}/skills`。缓存仍按 Agent 版本不可变；单账号下删掉 owner 段不会碰撞。`resolveAgentProfileUserSkillsPolicy(agentProfile?)` 不再接收 ownerId；`inherit`/无策略 → `{ mountUserSkills: true }`，`disabled` → `false`，`custom` → 校验固定目录并建缓存。

**D4 挂载不再以 owner 身份为门槛。**

`claude-context-resolver` 的 `userSkillsDir` 只由 `mountUserSkills` 与 override 决定；`container-runner` 的 feishu-cli 状态目录无条件挂载。原因是路径已与账号无关，继续用 `created_by` 决定是否挂载会保留"按用户"语义；单账号下所有工作区都应有同一份 Skills 与 CLI 登录态。IM 侧访问控制（`owner_im_id`、发送者白名单、Feishu 账号归属校验）不动。

**D5 IPC 安装/卸载去 owner 查找。**

`installSkillForUser(pkg)`、`deleteSkillForUser(skillId)` 直接操作固定目录；`skill-registry-ops` 删除 `created_by` 查找与"no user associated"失败分支。结果文件路径与 requestId 校验不变。

**D6 兼容范围（须写进交付记录）。**

- 旧 `data/skills/{userId}/`、`data/config/user-cli/{ownerId}/`、`data/agent-profile-runtime/{ownerId}/` 不再读取，不删除、不搬迁（方案 P8，用户已接受重新安装/重新登录）。
- 本机实测这些目录都不存在，因此实际兼容影响为零；测试库/其他部署按方案 P8 处理。
- Agent 档案的 `runtime_policy.skills.ids` 存储格式不变，仍是不带前缀的 Skill id。

## 4. 改动范围

| 文件                              | 改动                                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `src/routes/skills.ts`            | 路径与 manifest 去 userId；锁收敛；所有路由删除 `authUser`；导出函数签名去 userId；删除/重装备份目录隐藏化；单条删除要求根级定义 |
| `src/capability-lock.ts`          | `ACCOUNT_CAPABILITY_LOCK_KEY` 由已合入的 THESIS-35 提供，本包变基后不再新增                                                      |
| `src/skill-utils.ts`              | 扫描跳过 `.` 开头的事务/备份目录，避免被当成 Skill                                                                               |
| `src/skill-import-service.ts`     | `replace` 只覆盖真实 Skill 目录，旧账号目录/任意目录不被导入替换                                                                 |
| `src/ipc/skill-registry-ops.ts`   | 删除 owner 查找与 userId 透传；uninstall 补失败结果文件                                                                          |
| `src/agent-profile-policy.ts`     | Skills 校验根改固定目录（MCP 部分不动）                                                                                          |
| `src/agent-builder.ts`            | 能力目录 Skills 根改固定目录                                                                                                     |
| `src/agent-capability-preview.ts` | managed Skill 层根改固定目录（MCP 部分不动）                                                                                     |
| `src/claude-context-resolver.ts`  | `userSkillsDir` 改固定目录并去掉 ownerId 门槛                                                                                    |
| `src/container-runner.ts`         | 自定义策略源改固定目录；派生缓存去 owner 段；feishu-cli 固定目录                                                                 |
| `CLAUDE.md`                       | §7 `skills/{userId}/` → `skills/`；补 `config/user-cli/` 说明                                                                    |
| `docs/ACL-MATRIX.md`              | `/api/skills/*` 的存储口径改为固定托管目录                                                                                       |
| `tests/**`                        | 上列路径夹具改为固定目录；新增 THESIS-36 契约测试                                                                                |
| `docs/**`                         | 本 plan、issue 状态与交付记录、README 索引、审查记录                                                                             |

## 5. 非目标

- 不动 builtin（`data/builtin-skills`）、宿主机（`~/.claude/skills`）、项目（`container/skills`）、工作区（`.claude/skills`）四层 Skills。
- 不删除磁盘上的旧目录、不写数据搬迁、不改数据库 schema。
- 不动 MCP（THESIS-37）、不动 IM 访问控制与 Feishu 账号归属校验。
- 不拆 `src/routes/skills.ts`、不改容器内路径、不新增依赖。
- 不改 `src/index.ts`（THESIS-28 至 31 的范围）。

## 6. TDD 用例

新增 `tests/thesis-36-single-dir-skills.test.ts`：

1. **Red（路由）**：mock 登录用户 id 为 `single-dir-user`，ZIP 导入 Skill 后目录落在 `data/skills/review`、manifest 落在 `data/skills/.skills-manifest.json`，且 `data/skills/single-dir-user` 不存在；列表、禁用、删除都在固定目录生效。
2. **Red（Agent 选择与挂载）**：`buildVolumeMounts` 使用 custom Skills 策略时，`/workspace/effective-skills/{id}` 的宿主源指向 `data/skills/{id}`（经派生缓存符号链接 realpath），派生缓存路径不含 owner 段；`/home/node/.feishu-cli` 的宿主源为 `data/config/user-cli/feishu-cli`。
3. **Red（resolver）**：`buildClaudeContextPlan` 在无 `created_by` 的工作区也返回固定 `userSkillsDir`，且该目录等于 `dataDir/skills`。
4. **批量删除边界**：`DELETE /api/skills/user-all` 只删除真正的 Skill 目录；旧 `data/skills/{userId}/` 这类无根级 `SKILL.md` 的目录保留（与"不删旧目录"一致）。
5. **IPC 无 owner**：`processIpcUninstallSkill` 在来源工作区没有 `created_by` 时仍能卸载固定目录中的 Skill 并写结果文件，验证 owner 查找已移除。
6. **单条删除边界**：`DELETE /api/skills/{legacyDirName}` 对旧按账号目录返回 404 且不删除。
7. **隐藏事务目录**：`.delete-*` / `.reinstall-bak-*` 这类根级含 `SKILL.md` 的隐藏目录不出现在列表，也不进入 effective Skills 挂载。
8. **安装入口**：`POST /api/skills/install` 与 `processIpcInstallSkill` 都落在 `data/skills/` 并写 manifest；IPC install 在无 owner 时仍成功。

既有测试同步改路径夹具；断言强度不降：`container-session-permissions` 对入口脚本的断言不变，`routes-skills-*` 的安全与运行时失效断言保留。

## 7. 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. 新增与改写用例覆盖：安装/列出/详情/禁用/删除/导入/重装均在固定目录；Agent 选择后可挂载；feishu-cli 挂载源固定。
3. `git grep -n "skills', userId\|skills', ownerId\|user-cli', ownerId" -- src` 无命中；`data/skills/{userId}` 类路径只出现在测试的"不应存在"负向断言。
4. **人工冒烟（用户）**：能力 → Skills 安装一个 Skill，给 Agent 选上并对话调用；容器模式与宿主机模式各一次。

## 8. 风险与回滚

- 合入后本机原先按账号安装的个人 Skills 与 feishu-cli 登录态不再显示/不再复用，需要重新安装与登录（方案 P8 已接受；本机当前无这些目录）。
- 派生缓存路径变化后旧缓存不被读取；新路径首次使用会重建，旧目录留在磁盘不清理。
- 回滚：`git revert <提交号>`。
- 并行：THESIS-35 已完成但基线未含（main 正在合入），两者都改 `src/routes/skills.ts` 的锁导入与 `capability-lock.ts`；后合入方按"固定目录 + 账户锁键"合并。THESIS-37 与本包共享 `agent-profile-policy`/`agent-builder`/`agent-capability-preview`/`container-runner` 文件但不同区域（MCP vs Skills）。

## 9. 执行偏差与审查处置

- **D2 扩为账户锁键统一（v1.1，变基后由 THESIS-35 承接）**：只把 Skills 的锁键换成 `'account'` 会让 `agent-profiles`/`mcp-servers`/`agent-builder` 继续用 `user:{id}`，两类能力变更不再与 Agent 策略写入互斥。v1.1 曾同步改 5 个调用点；THESIS-35 先合入 main 后，这些改动由 35 提供，本包变基后只保留 Skills 侧使用（测试断言 5 个消费方共用账户键，防回退）。
- **批量/单条删除边界**：`DELETE /api/skills/user-all` 只删除根级有 `SKILL.md`/`SKILL.md.disabled` 的真实 Skill 目录；单条删除也要求根级定义，旧 `data/skills/{userId}/` 这类目录返回 404 并保留。原实现会把固定根下所有非隐藏目录都搬走。
- **导入替换边界**：`installSkillDirectoriesTransactionally` 的 `replace` 只覆盖真实 Skill 目录；包/ZIP 顶层目录名撞上旧账号目录时返回 409，不再整棵删除。
- **隐藏事务目录**：`scanSkillDirectory` 跳过 `.` 开头条目；重装备份从 `<dir>.reinstall-bak` 改为隐藏且唯一的 `.reinstall-bak-{id}-{pid}-{ts}`，失败残留不会被扫描成 "ghost Skill" 或挂载进容器。该过滤对四层扫描共用，但合法 Skill id 不含 `.`，实际只影响事务残留。
- **测试补强**：新增详情、`POST /install`、单条删除旧目录、导入 replace 冲突、隐藏 ghost、IPC install/uninstall、ownerless 挂载、账户锁接线用例；`tests/thesis-36-single-dir-skills.test.ts` 共 12 条。
- **行数口径**：变基后生产 `src/` `+207 / −227`，净 **−20**（9 文件；`skills.ts` 净 +12 主要来自删除/导入边界守卫与注释，`skill-registry-ops` −28、`container-runner` −17、`skill-import-service` +15、其余 −2）。低于 issue 估算 −150~200：issue 计数基于 `607d1b6`，而基线 `340520b` 上大部分 userId 已由 THESIS-26/35 收掉（`skills.ts` 仅剩 50 处）；本包按实际需要删除并补边界守卫，未为凑数扩大范围。
- **IPC 行为变化**：`install_skill`/`uninstall_skill` 不再要求来源工作区有 `created_by`，也不再写 "No user associated with this group" 失败结果；install/uninstall 异常都写 `success:false` 结果文件；新增无 owner 用例。
- **变基（v1.2）**：THESIS-35 合入 main（`340520b`）后，本分支 rebase 到该提交并解决 4 处冲突：`.gatescope.json`（取本任务声明、base 改 `340520b`）、`docs/issues4/README.md`（保留 35 已完成 + 36 进行中）、`src/routes/skills.ts`（取本包去 userId 的实现）、`agent-builder`/`agent-profiles`/`mcp-servers`（锁键改动已由 35 提供，取主线版本）。`capability-lock.ts` 的账户键与上述三处锁消费方因此不再出现在本包 diff。
- **审查处置**：规格审查 Critical 0 / Major 1 / Minor 4（Major 为审查期间工作树未提交，已固化为 `8335eb7`；Minor 的单条删除守卫、install 用例、重装备份、CLAUDE 目录层级均已修）；质量审查 Critical 0 / Major 0 / Minor 3（幽灵备份目录、IPC install 用例、`userCapabilityLockKey` 暂留均已处置或登记）；窄范围复核追加的导入 replace 冲突、IPC uninstall 异常结果、ownerless 挂载用例、锁接线断言均已修，共享扫描器口径与行数偏差在本节登记。详见 `docs/审查记录.md` 末尾 THESIS-36 一节。

## 10. 审查

两轮独立会话审查（规格符合性 / 代码质量），输入限本 plan、`git diff 340520b..HEAD` 与门禁输出；结论追加到 `docs/审查记录.md`。变基前另做过两次窄范围复核，发现并入 §9。
