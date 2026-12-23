# ISSUE-28 非 Home 来源可经 IPC 让任务在宿主机工作区执行

| 字段     | 值                                                                                         |
| -------- | ------------------------------------------------------------------------------------------ |
| 状态     | 进行中                                                                                     |
| 优先级   | P0                                                                                         |
| 类型     | 安全                                                                                       |
| 涉及文件 | `src/ipc/task-dispatch.ts`、`src/ipc/task-ops.ts`、`src/task-acl.ts`、`docs/ACL-MATRIX.md` |
| 来源     | 2026-12-23 全仓审计（基线 `c63a6a0`）                                                      |

## 现象

“只有 Home 能跨工作区派任务”只在 runner 侧检查，主服务侧不检查。

## 触发条件

非 Home 工作区的 Agent 绕过 MCP 工具层提交 IPC 请求。

## 修法

主服务侧拒绝非 Home 来源针对**其他 host 工作区**的 `schedule_task`、`update_task`、`resume_task`、`run_task_now`、`restore_task`。

## 验收条件

上述操作被拒；本工作区任务与 Home 来源行为不变。

## 非目标

`pause_task`、`cancel_task`、`stop_task_run`、`list_tasks`、`list_task_runs` 不会触发执行，保持现状。
