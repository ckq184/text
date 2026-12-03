# SLIM-09d 清理 9b/9c 审查遗留：文档漂移与恢复链路单测

## 1. 目标

收口 SLIM-09b、SLIM-09c 审查登记的全部 Minor：修正文档漂移、补齐新模块的
依赖边界说明与 JSDoc、加强卡死恢复测试断言、为会话恢复模块补直接单测。

本批生产逻辑零改动：`src/` 只允许注释/JSDoc 行增删，不改变任何可执行语句、
签名、阈值、日志文案或启动顺序。

## 2. 基线

- 仓库：`text-repo`
- 基线提交：`c76155b9d00d2f198957b942bad227099fc23124`
  （SLIM-09c 合入点）
- 分支：`claude/slim-09d-review-leftovers`（worktree
  `.claude/worktrees/slim-09d`）

## 3. 遗留项对应表

来源：`docs/审查记录.md` 中 SLIM-09b / SLIM-09c 各轮 Minor 登记。下表按
“来源 Minor 编号 → 本批文件:行（当前基线） → 处置”列出。

| 来源       | 内容                                                                               | 本批文件:行                                          | 处置                                                                                     |
| ---------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 09b 规格 1 | `src/index.ts:13` 导览仍列 `registerGroup` 为 index 职责                           | —                                                    | 已在 09c 随调用点接线修正（`git diff -U0` 仅 `@@ -13 +13 @@`），本批复核确认无残留，不改 |
| 09b 规格 2 | `group-registration` 依赖 `./web.js` 的依赖方向合理性                              | —                                                    | 09b 质量轮已复核为单向且模块求值顺序未变；本批在 A2 头注释中把该不变量写入文档           |
| 09b 规格 3 | plan 未回填实现行号                                                                | —                                                    | 09b 终验节已回填行号映射，无剩余动作                                                     |
| 09b 质量 1 | `src/group-registration.ts:1` 缺文件头注释，未按 `src/index.ts:24-26` 约定标注来源 | `src/group-registration.ts:1`                        | A2：补模块头注释（Extracted from src/index.ts、职责、依赖方向）                          |
| 09b 质量 2 | `src/stuck-runner-recovery.ts:243/256` 两个新 export 缺 JSDoc                      | `src/stuck-runner-recovery.ts:243,256`               | A3：补 `StuckRecoveryQueue` 与 `recoverStuckPendingGroups` 的 JSDoc                      |
| 09b 质量 3 | `src/web.ts:2095-2096` 注释仍写“经 src/index.ts 的 registerGroup”                  | `src/web.ts:2094-2096`                               | A1：改为 `src/group-registration.ts`                                                     |
| 09b 质量 4 | `recoverStuckPendingGroups` 无直接单测                                             | `tests/stuck-runner-recovery-policy.test.ts:250-337` | 09c 已补 4 个编排用例；本批 B1 加强断言（chatJid / restartReason / deferReason）         |
| 09c 质量 1 | `conversation-agent-recovery.ts` 无直接单测                                        | `tests/conversation-agent-recovery.test.ts`（新建）  | B2：fake deps + 模块 mock 覆盖 3 个用例                                                  |
| 09c 质量 2 | idle-ceiling 用例未断言 `restartReason: 'idle_ceiling'` 与文案                     | `tests/stuck-runner-recovery-policy.test.ts:263-284` | B1：补 `logger.warn` 全参断言                                                            |
| 09c 质量 3 | skip/defer 用例未校验 `chatJid` / `deferReason`                                    | `tests/stuck-runner-recovery-policy.test.ts:286-314` | B1：补 `chatJid` 与 `deferReason: 'container_grace'` 断言                                |
| 09c 质量 4 | 新模块文件头未列直接依赖边界；两个 export 接口缺 JSDoc                             | `src/conversation-agent-recovery.ts:1-39`            | A4：扩文件头依赖边界；补两个接口 JSDoc                                                   |
| 09c 终验 5 | 9b 遗留的 web.ts 注释漂移与 group-registration 头注释                              | 同 09b 质量 1/3                                      | A1 + A2                                                                                  |

## 4. 允许范围

`.gatescope.json` 的 `allow` 限定为 9 个路径：

- `.gatescope.json`
- `docs/SLIM-09d-plan.md`
- `docs/审查记录.md`
- `src/web.ts`
- `src/group-registration.ts`
- `src/stuck-runner-recovery.ts`
- `src/conversation-agent-recovery.ts`
- `tests/stuck-runner-recovery-policy.test.ts`
- `tests/conversation-agent-recovery.test.ts`

## 5. 非目标

- 不改任何生产函数体、类型签名、阈值、日志文案、启动顺序。
- 不重构 `src/web.ts`、`src/index.ts`、`src/group-registration.ts` 的既有逻辑。
- 不新增依赖，不改 DB schema/迁移/公开 API/ACL/IM 准入。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥/env。
- 不放宽或删除已有测试断言；不 `--no-verify`；不 push、不 merge、不删 worktree。

## 6. 验证

定向：

```bash
npx vitest run \
  tests/conversation-agent-recovery.test.ts \
  tests/stuck-runner-recovery-policy.test.ts \
  tests/group-created-ws.test.ts
```

全量：

```bash
npm run verify
node scripts/check-scope.mjs
```

自检：

```bash
git diff c76155b..HEAD -- src/ | grep '^[+-]' | grep -v '^[+-][+-]'
grep -n "Extracted from src/index.ts" src/group-registration.ts src/conversation-agent-recovery.ts
grep -n "restartReason: 'idle_ceiling'\|deferReason: 'container_grace'" tests/stuck-runner-recovery-policy.test.ts
grep -c "test(" tests/conversation-agent-recovery.test.ts
```

预期：`src/` 改动逐行仅为注释/JSDoc；新测试文件含 3 个 `test(`；verify 6/6；
check-scope 9 路径全部在 allow 内。

## 7. 回滚

- 回滚点：基线 `c76155b`。本批仅注释与测试，回滚即 `git reset --hard c76155b`
  （或丢弃分支）；无数据迁移、无 schema 变化、无运行时副作用。

## 8. 风险

- 低：注释/JSDoc 不影响运行时；测试只增断言与新增用例。
- 新测试依赖模块 mock 的字段形状；若与 `src` 实际签名漂移，类型检查或定向
  测试会立即暴露。
- 既有断言若与源码日志字段冲突，以源码实际日志为准调整，且不放宽已有断言。
