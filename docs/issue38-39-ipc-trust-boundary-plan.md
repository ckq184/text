# IPC 信任边界修复（ISSUE-38、39）实施计划

> 来源：[ISSUE-39](issues/ISSUE-39-task-run-marker-trust.md)、[ISSUE-38](issues/ISSUE-38-ipc-input-write-symlink.md)。
> 基线：`fa6c909`（开工前 HEAD，回滚点）。
> 版本：v1.0。

## 1. 目标与完成条件

先修 ISSUE-39，再修 ISSUE-38，各一个提交，各有修复前失败、修复后通过的测试；验收条件以对应 issue 为准。`npm run verify` 与 `node scripts/check-scope.mjs` 通过。

## 2. 修法

- 清理隔离任务：目标只由 IPC 目录名、工作区名和数据库运行记录推出，不读标记内容；不安全的目录名不清理；本次尝试仍在运行或运行属于其他工作区时不清理。
- `data/ipc` 下的目录逐级创建，不创建也不穿过链接；标记与消息文件独占创建；哨兵先删后建，可重复写。

## 3. 非目标

- 不改 IPC 投递协议、DB schema，不新增依赖。
- 检查与使用之间的竞态（Node 无 `openat`）。
- 本次另行发现的问题只登记。
