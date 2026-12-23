# ISSUE-44 升级有公开漏洞的依赖

| 字段     | 值                                                                              |
| -------- | ------------------------------------------------------------------------------- |
| 状态     | 已完成                                                                          |
| 优先级   | P1                                                                              |
| 类型     | 依赖安全                                                                        |
| 涉及文件 | 三份 `package-lock.json`、`package.json`、`container/agent-runner/package.json` |
| 来源     | 2026-12-23 `npm audit`                                                          |

## 处理结果

`npm audit` 报告的包数：主服务 23 → 0，网页 36 → 5（均为低危），agent-runner 9 → 0。

- `hono`、`ws`、`zod`、`cron-parser`、`axios`、`mermaid`、`dompurify` 等在原有版本范围内升级；`undici` 6.27.0 → 6.29.2。
- `happy-dom` 20 → 21（跨大版本，仅测试使用）。
- `@earendil-works/pi-coding-agent` 保持 1.3.0，用 `overrides` 只替换它依赖的 `cross-spawn`、`minimatch`、`semver`、`undici`。
  升级该包时应复查并删除这些 `overrides`。
- 只采用 2026-12-18 之前发布的版本，避开刚发布的包。

## 遗留

- 网页端 `katex` 低危：须先存在其他原型污染才能利用，现有的数学公式插件尚无兼容修复版，不强升。
- `pi-coding-agent` 的命令行打包文件内嵌了旧版依赖，`overrides` 管不到；本项目经库入口调用，不走该文件。
