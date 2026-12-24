# ISSUE-74 带 / 的模型名被截掉

| 字段     | 值                                                                                   |
| -------- | ------------------------------------------------------------------------------------ |
| 状态     | 已完成                                                                               |
| 优先级   | P1                                                                                   |
| 类型     | 缺陷修复                                                                             |
| 涉及文件 | `container/agent-runner/src/runtime/pi/pi-provider.ts`、`src/sdk-query.ts`、对应测试 |
| 来源     | 2026-12-23 全仓审查 `agent-runner-7`                                                 |

## 问题

运行器和服务端的一次性调用都把第一个 `/` 之前的部分当作服务商名删掉。
`deepseek-ai/DeepSeek-V3` 发出去变成 `DeepSeek-V3`。

## 处理结果

模型名原样发送，服务商固定登记为 `ckqclaw-anthropic`。

## 行为变化

原来写成 `zai/glm-4.6` 这种前缀写法、靠系统去掉前缀的配置，现在会整个发给网关。
网关只认 `glm-4.6` 时，需在设置页把模型名改一次。
2026-12-24 查看本机服务商配置的模型名：不含 `/`，不受影响。

## 验证

`tests/sdk-query-third-party-only.test.ts` 改为期望原样发送；`tests/pi-runtime-settings-and-credentials.test.ts` 新增一项。
真实服务和运行器加假服务商，模型 `Pro/zai-org/GLM-4.7`：修前主回答和子 Agent 发出 `zai-org/GLM-4.7`，修后为完整名称。
未用真实网关测试。
