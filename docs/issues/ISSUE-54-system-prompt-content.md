# ISSUE-54 系统提示词里有假话、漏了网页守则、混进了开发规则

| 字段     | 值                                                                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 状态     | 已完成                                                                                                                                                                  |
| 优先级   | P1                                                                                                                                                                      |
| 类型     | 缺陷                                                                                                                                                                    |
| 涉及文件 | `container/agent-runner/prompts/security-rules.md`、`container/agent-runner/src/pi-index.ts`、`container/agent-runner/src/runtime/pi/pi-runtime.ts`、`src/sdk-query.ts` |
| 来源     | 2026-12-24 全仓审查（基线 `4756839`）                                                                                                                                   |

## 问题

- `security-rules.md` 说有运行时门禁拦危险命令，但门禁已删除。
- `web-fetch.md`（网页里的指令不是用户指令）从未进系统提示词。
- 宿主机工作区在仓库的 `data/` 下，Pi 向上查找时读到仓库自己的 `AGENTS.md`；一次性查询（标题、/recall、任务解析）也读到。

## 处理结果

- 守则改为实情：没有东西拦截，先在聊天里问；定时任务不执行并报告。红线、黄线清单不变。
- 系统提示词加入 `web-fetch.md`。
- 只排除 CKQClaw 代码根目录的文件；自定义目录工作区照常继承自己项目的文件，工作区就是代码根目录时也保留。
- 一次性查询不再加载任何上下文文件。

## 验收条件

`tests/agent-runner-sentinels.integration.test.ts`、`tests/sdk-query-context-files.test.ts` 检查发给假模型的真实请求。
