# 对话型 Agent 路径容器环境失败立即告知 实施计划

> 来源：NEW-04 审查记录"遗留"——对话型 Agent 路径无容器环境失败的确定性处理，用户决定另行立项；
> 2026-12-03 用户批准本方案。
> 基线：`3673e91`（`claude/new-04-docker-daemon` 收口提交，NEW-04 尚未合入 main；回滚点）。
> 版本：v1.0（2026-12-03）。
> 分支：`claude/agent-path-container-env`。
> 档位：完整档（任务池遗留项）。

## 1. 目标与完成条件

现象（只读排查，行号为基线 `src/index.ts`）：容器模式的对话型 / spawn Agent 遇到镜像不可用或 Docker 未运行时：

- `agent-output-parser.ts` 错误收口直接 `resolve({status:'error', error})`，不经 `onOutput`，
  故 `processAgentConversation` 内 `hadError=false`、`lastError=''`。
- `processAgentConversation`（约 7999–8099）只处理 `unrecoverable_transcript:`：不发 Web / IM 提示，不提交游标。
- 流式卡片因 `runnerError=false`、`silentSuccess=true` 被 `complete()` 成一张空 "..." 完成卡。
- IM 回合走 `runtime.retry` 进入 `retry_wait`，处理中指示不清除。
- 默认模式下游标滞后，失败消息在下次触发（新消息、追问、重启恢复）时被静默重放；
  proactive 模式置 `retryUnfinishedTurn=true`，队列退避重试 5 次全部注定失败。

完成条件：

1. Agent 路径 runner 输出 `status==='error'` 且 `containerEnvironmentFailureNotice(output.error)` 非空时：
   - 向 Agent 虚拟会话（`virtualChatJid`）发 `agent_error` 系统消息，文案取自返回值，不含原始错误；
   - 沿当前 Turn 的 Agent IM 路由用 `deliverContainerImageUnavailableNotice` 发同文案（Web-only 不发，
     投递异常只记告警）；
   - 置 `hadError`/`lastError`（卡片收口为"处理出错"，状态广播带文案）；
   - 置 `agentDeterministicTerminalError`（IM 回合 `fail` 终态、清处理中指示）；
   - 提交游标、清处理中指示；
   - proactive 模式不重新打开重试。
2. 非容器环境类错误、`unrecoverable_transcript:`、closed 重放、主路径行为不变。
3. `npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。

## 2. 设计决定

1. 新分支紧接 `unrecoverable_transcript:` 分支之后、游标/停止/closed 处理之前，判定以
   `containerEnvironmentFailureNotice(output.error ?? '')` 为锚点（只看本次 runner 输出，前缀在串首）。
2. 复用 NEW-04 的纯模块映射与 IM helper，不改两者。
3. 不自动重放：告知后提交游标，用户恢复环境后需重新发送（与主路径一致）。

## 3. 非目标

- 定时任务终态投影：Agent 路径当前无 `projectCurrentScheduledGroupTerminal` 等价物，新增属扩功能。
- 主路径、识别规则、文案、helper 改名、`agent-output-parser` 调整。
- Host 模式失败处理。

## 4. 改动范围

- 编辑：`src/index.ts`
- 测试：`tests/container-image-unavailable-wiring.test.ts`（新增 Agent 路径源码接线断言，风格同主路径）
- 文档：本 plan、`docs/审查记录.md`、`.gatescope.json`

## 5. 验证

- TDD：先补接线断言（实现前为红），再实现。
- `npm run verify`、`node scripts/check-scope.mjs`。
- 人工冒烟（用户）：关闭 Docker 后向容器模式工作区的对话型 Agent（Web 与飞书私聊）发消息，应立即收到
  「Docker 未运行」提示、卡片显示"处理出错"、无重试；启动 Docker 后重发正常回复。
