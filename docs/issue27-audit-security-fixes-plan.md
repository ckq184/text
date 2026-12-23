# 审计安全修复（ISSUE-27～30）实施计划

> 来源：[ISSUE-27](issues/ISSUE-27-first-setup-lan-exposure.md)～[ISSUE-30](issues/ISSUE-30-request-body-limit.md)。
> 基线：`c63a6a0`（开工前 HEAD，回滚点）。
> 版本：v1.0。

## 1. 目标与完成条件

修复审计发现的前 4 条。每条有一个修复前失败、修复后通过的测试，并单独提交。各条的验收条件以对应 issue 为准；`npm run verify` 与 `node scripts/check-scope.mjs` 通过。

## 2. 改动范围

见 `.gatescope.json`。

## 3. 非目标

- ISSUE-31～38 只登记，不修。
- 不新增依赖，不改 DB schema。
- 各 issue 列出的非目标。

## 4. 行为变化

- 后端与 Vite 开发服务器默认只监听 `127.0.0.1`；依赖局域网访问的部署须设置 `WEB_HOST=0.0.0.0`。
- 非 Home 工作区的 Agent 不能再让任务在其他 host 工作区执行。
- 超大的登录、注册、上传请求返回 413。
