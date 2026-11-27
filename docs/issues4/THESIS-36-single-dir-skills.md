# THESIS-36 Skills 与 feishu-cli 单一目录

| 字段          | 值                                                                                                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态          | 已完成                                                                                                                                                                                                                                  |
| 领取人 / 分支 | ZCode 会话 / `claude/thesis-36-single-dir-skills`（worktree `.claude/worktrees/thesis-36`）                                                                                                                                             |
| 优先级        | P2                                                                                                                                                                                                                                      |
| 类型          | 裁减（按用户存储）                                                                                                                                                                                                                      |
| 依赖          | THESIS-19、20（`src/routes/skills.ts` 的宿主机 Skills 角色判断先删）                                                                                                                                                                    |
| 阻塞          | 28 至 31                                                                                                                                                                                                                                |
| 可并行        | 见 [README 3.1](README.md#31-并行矩阵) 第 36 行                                                                                                                                                                                         |
| 预计改动路径  | `src/routes/skills.ts`、`src/agent-profile-policy.ts`、`src/agent-builder.ts`、`src/agent-capability-preview.ts`、`src/claude-context-resolver.ts`、`src/container-runner.ts`、`src/ipc/skill-registry-ops.ts`、`tests/**`、`CLAUDE.md` |
| 需用户决策    | 否（方案 P8 已定）                                                                                                                                                                                                                      |
| 来源          | 方案 P8、§8.3                                                                                                                                                                                                                           |

## 目标

个人 Skills 存在一个固定目录 `data/skills/`，不再按账号分目录；feishu-cli 的登录状态存在一个固定目录。旧的按账号目录不再读取，不写搬迁（方案 P8）。

## 现状（`607d1b6`）

- `data/skills/{userId}/` 与 `.skills-manifest.json`：路径在 `src/routes/skills.ts:112`、:116、:120 构造；另有 `src/agent-profile-policy.ts:85`、`src/agent-builder.ts:209`、`src/agent-capability-preview.ts:160`、`src/claude-context-resolver.ts` 265–268、`src/container-runner.ts:578` 各一处。`src/routes/skills.ts` 约 85 处只是把用户 id 往下传。
- 派生缓存 `data/agent-profile-runtime/{ownerId}/{profile}/v{N}/skills`（`src/container-runner.ts:615`），里面是指向 `data/skills/{ownerId}` 的符号链接。
- feishu-cli 状态 `data/config/user-cli/{ownerId}/feishu-cli/`（`src/container-runner.ts:1161` 起），读写挂载到容器内 `/home/node/.feishu-cli`。
- 容器里看到的路径（`/workspace/effective-skills/{id}`、`/home/node/.feishu-cli`）都不含用户 id，Runner 不受影响。

## 非目标

- 不动 builtin（`data/builtin-skills`）、宿主机（`~/.claude/skills`）、项目（`container/skills`）、工作区（`.claude/skills`）这几层 Skills。
- 不删磁盘上的旧目录（用户自行处理）。
- 不动 MCP（THESIS-37）。

## 执行前核实

- 只读查看本机 `data/skills/` 下现有子目录，确认新固定目录与旧的按账号子目录不会同名冲突（例如账号 id 恰好与某个 skill 名相同）；冲突时改用 `data/skills/` 下的一个专用子目录并写进交付记录。
- 派生缓存改路径后，确认旧缓存里的符号链接不会被新代码误读。

## 实现步骤（TDD）

1. **Red**：安装、列出、删除一个 Skill 都落在固定目录；Agent 选择该 Skill 后容器内 `/workspace/effective-skills/{id}` 可读；feishu-cli 挂载源为固定路径。
2. **Green**：去掉路径里的用户段与沿途的用户 id 参数。
3. 同步 `CLAUDE.md` §7 的 `data/` 目录树（`skills/{userId}/` 改为 `skills/`）。

## 验收条件

1. `npm run verify` 六步全绿；`node scripts/check-scope.mjs` 通过。
2. **人工冒烟（用户）**：在"能力 → Skills"安装一个 Skill，给某个 Agent 选上并对话调用；容器模式与宿主机模式各一次。

## 风险与回滚

- 合入后本机原来按账号安装的个人 Skills 不再显示，需要重新安装（方案 P8 已接受）。
- 回滚：`git revert <提交号>`。

## 交付记录

**状态：已完成。** 立项 `02d274e`，实现 `8e60391`，自检 `ec80ffd`，审查处置 `8335eb7`，变基/复核 `9073f73`，交付 `823622a`，已合入 main `2794d79`（未推送）。原开工基线 `234ad7f`；THESIS-35 合入 main 后按“后合入方先 rebase”变基到 `340520b`，解决 4 处冲突（`.gatescope.json`、README、`src/routes/skills.ts`，以及三处锁键文件取主线版本），账户锁键由 THESIS-35 提供。

- **改动范围**：`data/skills/` 固定目录与 `.skills-manifest.json`；`data/config/user-cli/feishu-cli/` 固定目录；派生缓存改 `data/agent-profile-runtime/{profileId}/v{N}/skills`；skills 路由与 IPC 去 userId/owner 查找（install/uninstall 无 owner 仍可用）；agent-policy/builder/preview/context-resolver/container-runner 的 Skills 路径与挂载去 owner 段；删除/批量删除/导入 replace 只作用于真实 Skill 目录，旧账号目录保留；重装备份隐藏化，扫描器跳过隐藏事务目录。同步 `CLAUDE.md` §7、`docs/ACL-MATRIX.md` 与既有测试夹具，新增 `tests/thesis-36-single-dir-skills.test.ts` 12 条。
- **验收 1**：`npm run verify` 六步全绿（378 文件，3162 通过 / 23 跳过，36.0s）；`node scripts/check-scope.mjs` 23 个路径通过（全在 `.gatescope.json` allow）；`docs:check` 166 个 Markdown 通过。
- **验收 2（人工冒烟，用户）**：能力 → Skills 安装一个 Skill，给某个 Agent 选上并对话调用；容器模式与宿主机模式各一次。本机 `data/skills/`、`data/config/user-cli/`、`data/agent-profile-runtime/` 在开工前均不存在，无旧目录兼容影响。
- **验收 3（行数口径）**：`git diff 340520b..HEAD` 生产 `src/` `+207 / −227`，净 **−20**；测试 `+457 / −30`。低于 issue 估算 −150~200：issue 基于 `607d1b6`，基线 `340520b` 上大部分 userId 已由 THESIS-26/35 收掉；本包按实际需要删除并补边界守卫，未为凑数扩范围。
- **四门禁证据**：
  - ① 测试：`npm run verify` 第 4 步 `npx vitest run` → 378 文件，3162 通过 / 23 跳过（36.0s，无失败）。
  - ② 类型检查：`npm run verify` 第 3 步 `make typecheck` 等价链（root/web/runner `tsc --noEmit`）全部退出 0。
  - ③ 构建：`npm run verify` 第 5 步 `npm run build:all`（后端/web/runner）退出 0。
  - ④ 范围：`node scripts/check-scope.mjs` 23 路径通过；`git diff --check` 通过。
- **行为变化**：旧 `data/skills/{userId}/`、`data/config/user-cli/{ownerId}/`、`data/agent-profile-runtime/{ownerId}/` 不再读取（不搬迁、不删除）；旧按账号 Skills 需重新安装，feishu-cli 需重新登录（方案 P8 已接受，本机当前无这些目录）；无 owner 工作区现在也挂载固定 Skills 与 feishu-cli 状态；IPC install/uninstall 不再因无 `created_by` 失败；派生缓存首次使用会按新路径重建；批量/单条删除与导入 replace 不会误删旧账号目录。
- **审查**：规格符合性有条件通过（Critical 0 / Major 1 / Minor 4，Major 为审查期间工作树未提交、已固化）；代码质量有条件通过（Critical 0 / Major 0 / Minor 3）；窄范围复核追加的导入 replace 冲突、IPC uninstall 异常、ownerless 挂载用例、锁接线断言均已修。详见 `docs/审查记录.md` 末尾 THESIS-36 一节与 plan §9。
- **风险/未做**：未跑真实容器/宿主机 Skill 调用（待用户冒烟）；旧目录不清理；派生缓存旧 owner 段不读取也不清理；变基后基线改为 `340520b`；范围声明增列 `src/skill-utils.ts`、`src/skill-import-service.ts`、`docs/ACL-MATRIX.md` 需用户追认；已合入 main `2794d79`，未推送。
