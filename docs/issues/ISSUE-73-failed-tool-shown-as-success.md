# ISSUE-73 CKQClaw 工具失败却显示成功

| 字段     | 值                                                                                           |
| -------- | -------------------------------------------------------------------------------------------- |
| 状态     | 已完成                                                                                       |
| 优先级   | P1                                                                                           |
| 类型     | 缺陷修复                                                                                     |
| 涉及文件 | `container/agent-runner/src/runtime/pi/pi-tools.ts`、`tests/agent-runtime-migration.test.ts` |
| 来源     | 2026-12-23 全仓审查 `agent-runner-4`                                                         |

## 问题

适配层丢掉了工具返回的 `isError`。网页和飞书卡片打勾，服务商也被告知调用成功。

## 处理结果

适配层带上 `isError`。

## 行为变化

定时任务、发文件等工具失败时，现在显示叉。

## 验证

`tests/agent-runtime-migration.test.ts` 新增一项，修复前失败。
真实服务加假模型调用 `send_file` 发不存在的文件：发给服务商的 `is_error` 修前为 `false`，修后为 `true`。
未实际查看网页和飞书卡片的图标。
