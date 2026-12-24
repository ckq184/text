# ISSUE-53 回答没结束时就收了新消息

| 字段     | 值                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------- |
| 状态     | 已完成                                                                                         |
| 优先级   | P0                                                                                             |
| 类型     | 缺陷                                                                                           |
| 涉及文件 | `container/agent-runner/src/pi-index.ts`、`container/agent-runner/src/runtime/pi/pi-runner.ts` |
| 来源     | 2026-12-24 全仓审查（基线 `4756839`）                                                          |

## 问题

运行器在一轮没结束时就把新输入交给 Pi，但 Pi 一次运行只给一个结果。压缩期间到达的消息会跑两次；群组模式的定时任务会顶掉正在回答的问题。

## 处理结果

- 运行中不读输入文件，本轮结束后由 `waitForNextInput` 读。
- 还有文件在等时，结果带 `queryIdle=false`。
- 结果发出后到达的停止信号，留给等待中的那条消息：它开始后立即停止。
- 定时任务排在当前回答之后执行。

## 验收条件

`tests/agent-runner-sentinels.integration.test.ts`（真实进程）：回答中到达的消息单独成轮，只执行一次。
`tests/pi-queued-input.test.ts`：等待输入时不报空闲，停止信号不浪费。

## 已知限制

主服务插入定时任务时，会把正在回答的原问题一起带进任务那一轮（`src/channel-session-owner.ts` 的 `splitWhileRunning`），模型可能再看到一次原问题。本任务未改主服务。
