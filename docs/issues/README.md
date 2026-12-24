# 任务池：死代码与臃肿审查 R2 的后续工作

> 来源：[死代码与臃肿审查 R2](../dead-code-review-r2.md)，基线 `3f34cf7`。
> 拆分原则：每个 issue 是一个可以独立验收、单独立项的工作包，标明了依赖关系和预计改动的文件，尽量避免两个会话同时改同一批文件。
> 派发方式：由用户在新的 agent 会话里指定 issue 编号来领取。

---

## 一、领取与交付流程（所有 issue 通用）

1. **确认可以开工**：issue 状态为“待领取”，依赖的 issue 已完成；或者 issue 里注明“可并行”。
2. **准备环境**：新 worktree 缺少 `web/` 和 `container/agent-runner/` 的依赖，先在这两个目录和根目录各执行一次 `npm ci`，否则 `npm run verify` 会在 typecheck 阶段失败。
3. **领取**：在你的分支里修改 issue 文件的元信息：状态改为“进行中”，领取人写会话名或分支名；同时更新本文件索引表里对应的那一行。这个改动随立项提交一起提交。
4. **按 `docs/workflow.md` 的标准流程执行**：
   - 需求采访：凡是 issue 中标注“需用户决策”的项，**先列出方案请用户拍板，不要自行决定**；
   - 立项：编写 `docs/<任务名>-plan.md`，并写入 `.gatescope.json`（`base` 填开工前的 HEAD，`allow` 列出允许改动的路径）；
   - 实现；
   - 验证：依次执行 `npm run verify`（六步门禁）和 `node scripts/check-scope.mjs`。
5. **提交**：提交信息首行格式为 `type: 范围 - 摘要`（例如 `fix: Pi事件 - 流事件补盖turnId`），由 commit-msg 钩子校验。合入 main 由用户决定。
6. **交付**：把 issue 状态改为“已完成”，在 issue 文件末尾的“交付记录”里写明提交号、验证结果，以及与 issue 描述的偏差。
7. **发现范围外的新问题**：不要扩大本 issue 的范围。在本目录新建 issue（编号顺延），或者在交付记录里登记。

### 用户定下的审查口径（所有 issue 都必须遵守）

- **掉线逻辑**（消费者还在，生产者没了）：不要直接删，先让用户决定是补生产者，还是连消费端一起下线。
- **意图信号**（有专门测试，或注释写明了设计动机）：默认保留，删除前必须经用户确认。
- **删除前要再次交叉核实**：用 `git grep -w` 检查调用方，同时检查它的产出还有没有下游在用；搜索范围要包括 `tests/` 和 `docs/`。

### 其他约束（摘自 CLAUDE.md）

- 修改共享类型后执行 `make sync-types`；修改 Prompt 后要确保 `scripts/check-agent-runner-prompts.sh` 通过；修改文档后执行 `npm run docs:check`。
- 修改数据库：新增 migration、升级 `CURRENT_SCHEMA_VERSION`、补迁移测试，并在**同一个提交**里更新 `tests/db-upgrade-safety.test.ts` 的 head pin。
- 真实 Provider 测试会产生费用。不要把凭据、Endpoint、模型名或未脱敏的回复写进日志或 issue。

---

## 二、索引

| 编号                                                                     | 标题                                                                 | 优先级 | 依赖                | 需用户决策           | 状态   |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------- | ------ | ------------------- | -------------------- | ------ |
| [ISSUE-01](ISSUE-01-p0-runtime-confirmation.md)                          | P0 实机确认（只读诊断）                                              | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-02](ISSUE-02-pi-stream-stamping-and-message-boundary.md)          | Pi 事件契约（一）：流式盖章与消息边界                                | P0     | 01                  | 部分（已决策 a1）    | 已完成 |
| [ISSUE-03](ISSUE-03-pi-subagent-and-tool-card.md)                        | Pi 事件契约（二）：子代理与工具卡                                    | P0     | 01、02              | 部分（已决策 A）     | 已完成 |
| [ISSUE-04](ISSUE-04-pi-runtime-settings-and-credentials.md)              | Pi 运行时设置与凭据（6 项“设置不生效”）                              | P0     | 01（仅 OAuth 一项） | **是**               | 已完成 |
| [ISSUE-05](ISSUE-05-behavior-small-fixes.md)                             | 行为级小修：孤儿结果文件、溢出标记、/pair 正则、safeRoot             | P1     | 无                  | 部分                 | 已完成 |
| [ISSUE-06](ISSUE-06-frontend-dropped-logic.md)                           | 前端掉线逻辑修复                                                     | P1     | 无                  | 部分                 | 已完成 |
| [ISSUE-07](ISSUE-07-backend-dropped-logic-decisions.md)                  | 后端掉线逻辑与意图项：决策与落地                                     | P1     | 无                  | **是**               | 已完成 |
| [ISSUE-08](ISSUE-08-dead-code-batch1-orphans.md)                         | 死代码批 1：孤儿函数、局部死代码、类成员（不涉及 DB）                | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-09](ISSUE-09-dead-code-batch2-billing-and-db.md)                  | 死代码批 2：billing 残留与 DB 死表死列迁移                           | P2     | 07（仅 3 个列）     | 部分                 | 已完成 |
| [ISSUE-10](ISSUE-10-dead-code-batch3-legacy-consumers.md)                | 死代码批 3：Claude SDK 遗留消费端与无人消费的链路                    | P2     | 02、03、04          | 部分                 | 已完成 |
| [ISSUE-11](ISSUE-11-compat-and-duplicate-convergence.md)                 | 兼容层下线与重复实现收敛                                             | P3     | 06                  | **是**               | 已完成 |
| [ISSUE-12](ISSUE-12-structural-refactor.md)                              | 结构重构：镜像函数收敛与巨型函数拆分                                 | P3     | 02、03、05、08、10  | **是**（已三项拍板） | 已完成 |
| [ISSUE-13](ISSUE-13-docs-drift-and-regression-contracts.md)              | 文档漂移修正与防回归契约测试                                         | P3     | 04（仅文档部分）    | 否                   | 已完成 |
| [ISSUE-14](ISSUE-14-channel-outbox-worker.md)                            | Channel Outbox 后台 worker：重启后 retry_wait 自动重投               | P2     | 无                  | **是**               | 已完成 |
| [ISSUE-15](ISSUE-15-windows-test-compat.md)                              | Windows 测试兼容性：CRLF 源码锚点与路径分隔符归一                    | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-16](ISSUE-16-r2-closeout-leftovers.md)                            | R2 收尾遗留：group_created 掉线逻辑、待决策项与零散清理              | P2     | 无                  | **是**               | 已完成 |
| [ISSUE-17](ISSUE-17-stream-event-consumer-only-fields.md)                | StreamEvent 只有消费者的字段：逐字段决定补生产者还是下线             | P3     | 无                  | **是**               | 已完成 |
| [ISSUE-18](ISSUE-18-pi-custom-provider-headers.md)                       | Pi 运行时读取 ANTHROPIC_CUSTOM_HEADERS：自定义供应商请求头           | P1     | 无                  | **是**（已四项拍板） | 已完成 |
| [ISSUE-19](ISSUE-19-wechat-context-token-restart.md)                     | 微信 context_token 重启丢失与“无 token”被误判为 uncertain            | P2     | 无                  | **是**               | 已完成 |
| [ISSUE-20](ISSUE-20-container-image-unavailable-error.md)                | 容器镜像不可用时快速失败并明确告知用户                               | P2     | 无                  | **是**               | 已完成 |
| [ISSUE-21](ISSUE-21-registered-leftovers.md)                             | 各 issue 交付记录中登记的零散遗留：逐项决策与落地                    | P2     | 无                  | **是**               | 已完成 |
| [ISSUE-22](ISSUE-22-subagent-custom-provider-401.md)                     | 子代理没有沿用自定义 Provider：Explore 与显式 model 报 401           | P1     | 无                  | **是**               | 已完成 |
| [ISSUE-23](ISSUE-23-wechat-ilink-error-classification.md)                | iLink 非零错误码的归类：哪些属于确定拒绝                             | P3     | 无                  | **是**               | 已完成 |
| [ISSUE-24](ISSUE-24-provider-multi-custom-headers.md)                    | 供应商表单无法配置多个自定义请求头                                   | P3     | 无                  | **是**               | 已完成 |
| [ISSUE-25](ISSUE-25-legacy-scheduler-lease-retirement.md)                | 旧调度租约簇退役：enqueueIsolatedScheduledTask 与 running_until 列   | P3     | 无                  | **是**               | 已完成 |
| [ISSUE-26](ISSUE-26-scheduler-legacy-finalize-and-manual-reservation.md) | 调度器旧收尾残留：finalizeRecurringRun 恒早退与 pendingManualTaskIds | P3     | 25                  | **是**               | 已完成 |
| [ISSUE-27](ISSUE-27-first-setup-lan-exposure.md)                         | 首次注册接口默认暴露在局域网                                         | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-28](ISSUE-28-ipc-task-host-escalation.md)                         | 非 Home 来源可经 IPC 让任务在宿主机工作区执行                        | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-29](ISSUE-29-ipc-symlink-follow.md)                               | IPC 扫描跟随符号链接，可能删除 IPC 目录外的文件                      | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-30](ISSUE-30-request-body-limit.md)                               | 登录、注册与文件上传没有请求体大小上限                               | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-31](ISSUE-31-late-message-skipped.md)                             | 晚入库的聊天消息不被处理                                             | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-32](ISSUE-32-signal-killed-script-success.md)                     | 被信号终止的脚本记为成功                                             | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-33](ISSUE-33-web-file-save-tmp.md)                                | 网页保存文件使用固定临时名并丢失权限                                 | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-34](ISSUE-34-history-pagination-same-timestamp.md)                | 历史翻页漏掉同一时间戳的消息                                         | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-35](ISSUE-35-adm-zip-advisory.md)                                 | `adm-zip` 存在公开漏洞 GHSA-rcw4-f5rp-g42v                           | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-36](ISSUE-36-duplicated-turn-processing.md)                       | 两套回合处理函数大量重复                                             | P3     | 无                  | 否                   | 已完成 |
| [ISSUE-37](ISSUE-37-script-output-mojibake.md)                           | 脚本输出的多字节字符被分块切断                                       | P3     | 无                  | 否                   | 已完成 |
| [ISSUE-38](ISSUE-38-ipc-input-write-symlink.md)                          | 主服务写 IPC input 目录时跟随符号链接                                | P1     | 29                  | 否                   | 已完成 |
| [ISSUE-39](ISSUE-39-task-run-marker-trust.md)                            | 隔离任务清理信任容器可写的完成标记                                   | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-40](ISSUE-40-session-delete-linked-parent.md)                     | 删除会话时的递归删除可能穿过链接目录                                 | P3     | 无                  | 否                   | 已完成 |
| [ISSUE-41](ISSUE-41-same-chat-late-message.md)                           | 同一聊天内晚入库的消息仍不处理                                       | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-42](ISSUE-42-feishu-retry-followup.md)                            | 飞书入库重试可能使追问被处理两次                                     | P3     | 无                  | 否                   | 已完成 |
| [ISSUE-43](ISSUE-43-zip-deep-directory-memory.md)                        | 层级极深的技能压缩包会耗尽内存                                       | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-44](ISSUE-44-dependency-advisories.md)                            | 升级有公开漏洞的依赖                                                 | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-45](ISSUE-45-stop-does-not-reach-runner.md)                       | 点停止后命令继续跑，会话长时间卡住                                   | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-46](ISSUE-46-queued-follow-up-lost.md)                            | 排队的消息可能永远没有回复                                           | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-47](ISSUE-47-smoke-test-ui-fixes.md)                              | 冒烟测试发现的界面与提示问题                                         | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-48](ISSUE-48-reply-where-asked.md)                                | 在哪里问就在哪里答                                                   | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-49](ISSUE-49-chat-deleted-when-offline.md)                        | 断网或机器人离线会删掉已绑定的聊天                                   | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-50](ISSUE-50-turn-failure-silent.md)                              | 模型调用失败时用户收不到提示                                         | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-51](ISSUE-51-malformed-upgrade-exit.md)                           | 一个畸形请求让服务退出                                               | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-52](ISSUE-52-compaction-retry-result-dropped.md)                  | 压缩重试后的好回答被丢掉                                             | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-53](ISSUE-53-input-accepted-during-turn.md)                       | 回答没结束时就收了新消息                                             | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-54](ISSUE-54-system-prompt-content.md)                            | 系统提示词里有假话、漏了网页守则、混进了开发规则                     | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-55](ISSUE-55-session-replies-hidden.md)                           | 会话的回答不显示，直到刷新页面                                       | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-56](ISSUE-56-scroll-pulled-to-bottom.md)                          | 往上翻聊天记录时被拉回底部                                           | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-57](ISSUE-57-file-editor-data-loss.md)                            | 文件编辑器覆盖读不出的文件、丢掉未保存的修改                         | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-58](ISSUE-58-container-planted-links.md)                          | 服务跟随容器放下的链接改宿主机文件                                   | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-59](ISSUE-59-skill-ipc-home-only.md)                              | 非主工作区可以经 IPC 安装和卸载技能                                  | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-60](ISSUE-60-container-claude-json-mount.md)                      | 每个容器都能读到主人的 `~/.claude.json` 副本                         | P0     | 无                  | 否                   | 已完成 |
| [ISSUE-61](ISSUE-61-task-time-after-edit-resume.md)                      | 任务修改或恢复后时间不对                                             | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-62](ISSUE-62-sleep-kills-running-task.md)                         | 电脑睡眠后把正在跑的任务判为失败                                     | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-63](ISSUE-63-session-ipc-watch.md)                                | 会话每轮多等约 4 秒                                                  | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-64](ISSUE-64-memory-block-and-search.md)                          | 长记忆挤掉其他记忆，多个关键词搜不到                                 | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-65](ISSUE-65-qq-group-pair-owner.md)                              | QQ 群配对后没有记录主人                                              | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-66](ISSUE-66-channel-sleep-disconnect.md)                         | 电脑睡眠或渠道短暂断开后回答发不出去                                 | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-67](ISSUE-67-web-task-notify.md)                                  | 网页创建的任务结果发不到聊天软件                                     | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-68](ISSUE-68-main-pipeline-test.md)                               | 主消息流程没有测试                                                   | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-69](ISSUE-69-host-claude-config-promise.md)                       | 宿主机配置开关承诺了传不到智能体的内容                               | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-70](ISSUE-70-runner-output-decoding.md)                           | 回答里偶尔出现乱码，10 MB 上限不起作用                               | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-71](ISSUE-71-second-message-while-starting.md)                    | 启动中发的第二条消息要等很久                                         | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-72](ISSUE-72-stop-swallows-next-question.md)                      | 停止或立即发送吞掉下一个问题                                         | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-73](ISSUE-73-failed-tool-shown-as-success.md)                     | CKQClaw 工具失败却显示成功                                           | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-74](ISSUE-74-model-id-with-slash.md)                              | 带 / 的模型名被截掉                                                  | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-75](ISSUE-75-qq-offline-after-first-connect.md)                   | QQ 首次连接失败后一直离线                                            | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-76](ISSUE-76-qq-long-reply-overlap.md)                            | QQ 私聊长回答分成三条重叠消息                                        | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-77](ISSUE-77-qq-attachments.md)                                   | QQ 附件只读第一个，下载出错处理不当                                  | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-78](ISSUE-78-feishu-long-plain-message.md)                        | 飞书长消息丢结尾，网络出错时会发两遍                                 | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-79](ISSUE-79-named-pipe-freeze.md)                                | 在文件面板打开命名管道会卡死服务                                     | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-80](ISSUE-80-env-save-restarts-all-runners.md)                    | 保存工作区环境变量后，别的会话还在用旧值                             | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-81](ISSUE-81-script-task-survives-shutdown.md)                    | 停服后长脚本任务继续在后台跑，重启后可能跑出第二份                   | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-82](ISSUE-82-list-tasks-completed-forever.md)                     | list_tasks 永远返回所有执行完的一次性任务                            | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-83](ISSUE-83-foreign-task-id-delivery.md)                         | 访客智能体填别的任务编号，能把内容发进别的工作区聊天                 | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-84](ISSUE-84-home-docker-project-mount.md)                        | 主工作区的 Docker 任务能改写整个项目目录                             | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-85](ISSUE-85-terminal-helper-epipe.md)                            | 终端辅助进程刚退出时按键会让服务崩溃                                 | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-86](ISSUE-86-backup-never-finishes.md)                            | 数据库一直在写时 make backup 不结束                                  | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-87](ISSUE-87-backup-blocked-by-special-file.md)                   | 工作区里一个硬链接文件或命名管道让所有备份失败                       | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-88](ISSUE-88-make-start-needs-image.md)                           | 拉不到 Docker 镜像时 make start 和 make dev 不启动服务               | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-89](ISSUE-89-composer-text-erased-or-shared.md)                   | 发送中输入的字被清掉，主对话没发出的字出现在会话标签                 | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-90](ISSUE-90-streaming-answer-rebuilt.md)                         | 回答流式更新时整段重建，选中的文字丢失                               | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-91](ISSUE-91-terminal-ime-input-dropped.md)                       | 网页终端收不到中文输入法输入的文字                                   | P1     | 无                  | 否                   | 已完成 |
| [ISSUE-92](ISSUE-92-remove-workspace-config-routes.md)                   | 删除没有调用方的 workspace-config 接口                               | P2     | 无                  | 否                   | 已完成 |
| [ISSUE-93](ISSUE-93-smoke-test-leftovers.md)                             | 人工冒烟测试遗留问题                                                 | P2     | 无                  | 是                   | 待领取 |

状态取值：待领取、进行中、待用户决策、已完成、已取消。

---

## 三、建议的启动顺序

| 波次   | 可以同时开的 issue                                  | 说明                                                                                                                                                               |
| ------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 第一波 | 01、05、06、07、08，以及 13 的契约测试部分          | 彼此没有依赖。01 是只读诊断，结论会决定 02、03、04 的范围；05 与 13（契约测试部分）已完成                                                                          |
| 第二波 | 02（等 01）、04（等 01）                            | 04 和 02 都要改 `pi-index.ts`，但改的是不同区域，可以并行；合入前先 rebase 最新的 main                                                                             |
| 第三波 | 03（等 02）、09（等 07）、11（等 06）               | 03 和 02 改同一个事件映射函数，必须串行                                                                                                                            |
| 第四波 | 10（等 02、03、04）                                 | 先确定哪些消费端被救活，再删剩下的                                                                                                                                 |
| 第五波 | 12（等 02、03、05、08、10）、13 的文档部分（等 04） | 结构重构放在行为修复全部完成之后；13 已完成，其 4 个挂靠子项（上下文窗口行、/mcp 不持久化描述、user-im 标注、uncertain outbox 描述）由 04/07/11 的实现提交顺带更新 |

**为什么不能先删死代码**：10 号要删的消费端（hook、raw_sdk_event 等），有一部分可能要在 02、03 里复用；`extractSkillName`、`summarizeToolInput` 也可能被 03 接回生产链路。所以 08 号明确排除了这几项，10 号必须等 02、03、04 完成后再开工。

---

## 四、文件冲突提示

| 文件                                                 | 涉及的 issue               | 建议                                                                                                                                                                            |
| ---------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `container/agent-runner/src/runtime/pi/pi-runner.ts` | 02、03、10                 | 按 02 → 03 → 10 串行                                                                                                                                                            |
| `container/agent-runner/src/pi-index.ts`             | 02、04、07                 | 改动区域不同，可以并行，合入前 rebase                                                                                                                                           |
| `src/index.ts`                                       | 02、03、05、07、08、10、12 | 各 issue 改的区域不同。12 必须最后做                                                                                                                                            |
| `web/src/stores/chat.ts`                             | 03、06、08、10、11         | 03 先做，其余合入前 rebase                                                                                                                                                      |
| `src/group-queue.ts`                                 | 05、07、08                 | 改的方法不同，可以并行                                                                                                                                                          |
| `src/db.ts`                                          | 08、09                     | 09 涉及迁移，建议在 08 之后做                                                                                                                                                   |
| `shared/stream-event.ts`                             | 02、10、13                 | 改动后执行 `make sync-types`；13 已完成（其契约测试只读本文件）——02/10 增删事件类型会使 `tests/stream-event-producer-contract.test.ts` 按设计报红，须按其失败提示同步更新白名单 |
