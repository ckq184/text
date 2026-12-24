# ISSUE-60 每个容器都能读到主人的 `~/.claude.json` 副本

| 字段     | 值                                                                             |
| -------- | ------------------------------------------------------------------------------ |
| 状态     | 已完成                                                                         |
| 优先级   | P0                                                                             |
| 类型     | 安全修复                                                                       |
| 涉及文件 | `src/container-runner.ts`、`tests/thesis-05-provider-credential-chain.test.ts` |
| 来源     | 全仓审查（基线 4756839）                                                       |

## 问题

服务把主人 `~/.claude.json` 的副本只读挂进每个容器，里面可能有其他服务的令牌和项目路径。容器里没有代码读这个文件。

## 处理结果

- 删除这个挂载和生成副本的 `getContainerClaudeJsonPath`。

## 遗留

- 以前生成的副本 `data/config/container-claude-json.json` 不会自动删除，可以手动删。
- 同一段里其余不再使用的旧代码没有清理。
- 未用真实 Docker 实测。
