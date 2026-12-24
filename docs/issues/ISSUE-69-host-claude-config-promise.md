# ISSUE-69 「加载完整宿主机 Claude Code 配置」开关承诺了传不到智能体的内容

| 字段     | 值                                                                                                             |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| 状态     | 已完成                                                                                                         |
| 优先级   | P1                                                                                                             |
| 类型     | 缺陷修复、清理                                                                                                 |
| 涉及文件 | `src/claude-context-resolver.ts`、`src/container-runner.ts`、`src/agent-capability-preview.ts`、网页开关与预览 |
| 来源     | 全仓审查（基线 4756839）                                                                                       |

## 问题

界面说开启后会加载宿主机 `~/.claude` 的提示词、Rules、Agents、Commands、Hooks 等。服务只是把它们链接到
`<会话>/.claude/`，而 Pi 只读 `<会话>/.claude/agent/`。实际生效的只有 MCP 和 Skills。

## 处理结果

- 界面文字、能力预览和「最近真实运行」面板只写 MCP 和 Skills。开关改名为「使用宿主机 Claude Code 的 MCP」。
- 删除没有读取方的链接、挂载、会话 `settings.json` 合并和 `.claude.json` 处理。
- 能力预览的 `context` 只剩 `source`；运行快照去掉 `rules` 和 `claudeMd`。
- 每次启动会删掉旧版本写在会话目录里的 `settings.json`、`.ckqclaw-native-settings.json`、`.claude.json`
  （里面可能有 MCP 密钥）。只删文件或链接本身，不跟随链接。
- 旧会话里指向 `~/.claude` 的链接保留不动：Pi 不读，清理会话时只删链接。

## 遗留

- 宿主机的 `CLAUDE.md` 仍然不传给智能体。要不要传，由主人决定。
- 八个 `workspace-config` 路由已由 ISSUE-92 删除。
- `src/index.ts` 清理会话时保留 `settings.json` 的代码没有改（现在没有实际作用，无害）。
- 未用真实 Docker 和真实模型实测。
