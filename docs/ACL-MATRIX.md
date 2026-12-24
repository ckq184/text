# CKQClaw 个人版访问边界

本文描述单账号部署下的访问边界。具体中间件与条件分支以代码为准：

- Cookie 会话中间件：`src/middleware/auth.ts`
- Host 执行策略：`canExecuteOnHost()`（`src/host-execution-policy.ts`），实参取唯一账号 `getActiveAccount()`（`src/db.ts`）
- 定时任务可达性：`src/task-acl.ts`
- IM owner 命令：`src/im-command-utils.ts`
- 渠道响应对象：`src/im-audience-policy.ts`
- 路由实现：`src/routes/` 与 `src/web.ts`

个人版的访问边界只有三层：

1. **登录会话**：Web/HTTP/WebSocket 侧的有效登录、来源校验与管理操作。
2. **宿主机执行**：Host Runner、Host 目录挂载与 Script 任务的执行许可。
3. **IM 侧访问控制**：渠道消息的发送者身份与命令约束。

Web 账号侧没有“这个资源属于哪个用户”的判断：登录之后，工作区、Agent、渠道账号、定时任务等资源只要存在就可达，不存在返回 404。`created_by`、`owner_user_id`、`user_id` 这类归属列仍在写入时填入唯一账号 id，但 Web 路由与 DB 访问器的读路径、列表过滤与授权不再使用它们。运行时结构也不再按用户分组：IM 连接池按渠道账号（`channel_accounts.id`）管理，WebSocket 广播发给所有已登录会话。按用户存储已收口为单一位置（Skills 在 `data/skills/`、MCP 在 `data/mcp-servers/`、feishu-cli 登录状态在 `data/config/user-cli/feishu-cli/`），不再按账号分目录。AgentProfile 的 Host 上下文与 Host Skills 开关只看唯一账号是否 active（`canExecuteOnHost(getActiveAccount())`），没有 active 账号时回落 managed 并关掉宿主机 Skills；飞书 CLI 绑定渠道账号时也不再比对归属账号。本文的“IM owner（主人）”指工作区上 `owner_im_id` 记录的渠道侧身份，与 Web 账号无关。

## 1. 第一层：登录会话

### 1.1 公开接口

| 路由                            | 方法 | 附加条件           |
| ------------------------------- | ---- | ------------------ |
| `/api/auth/status`              | GET  | 无                 |
| `/api/auth/setup`               | POST | 仅用户表为空时可用 |
| `/api/auth/login`               | POST | 登录限流           |
| `/api/auth/avatars/:filename`   | GET  | 仅允许受管头像路径 |
| `/api/config/appearance/public` | GET  | 只返回公开外观     |
| `/api/health`                   | GET  | 不返回敏感运行详情 |

`/ws` 不是公开接口。Upgrade 时必须同时通过 Cookie Session 与 Origin 校验。

### 1.2 登录会话

- Cookie 会话使用 HMAC 签名，密钥来自环境变量、持久文件或首次自动生成。
- 除公开接口外，所有业务 API 路由都经过 `authMiddleware`：缺少有效 Cookie、会话过期、账号被禁用或删除时返回 401/403。
- 登录失败统一返回泛化错误；密码校验始终执行 bcrypt 比较（含不存在的账号），避免时序侧信道。
- 登录限流按 `username:ip` 与 `username` 两级计数：默认 5 次 / 15 分钟，按用户名的全局窗口为 1 小时；超限返回 429 与重试秒数。
- 会话、个人资料、密码、头像等接口只作用于当前登录账号。

### 1.3 WebSocket

连接建立时绑定登录会话；每个操作仍按当前会话与目标资源复核。服务端广播（新消息、流事件、工作区创建、渠道账号状态）发给所有已登录会话，不按工作区所有者过滤；单账号下与按用户投递等价。

| 操作                             | 要求                                       |
| -------------------------------- | ------------------------------------------ |
| `terminal_start`                 | 目标工作区存在；只支持 Container Workspace |
| `terminal_input` / resize / stop | 必须是当前 WebSocket 已拥有的终端          |
| Docker pull 进度                 | 服务端推送给已登录会话                     |

Origin 校验独立于 HTTP CORS：同源放行；存在 Origin 但不在白名单时拒绝升级。白名单由 `CORS_ALLOWED_ORIGINS` 与 `CORS_ALLOW_LOCALHOST` 控制。不能仅依赖 `terminal_start` 的历史授权；终端归属映射和连接关闭清理是协议的一部分。

### 1.4 管理操作

系统只剩管理员一个角色，管理操作只要求有效登录会话：

| 路由族/操作                             | 要求                                   |
| --------------------------------------- | -------------------------------------- |
| Provider、系统容量、Host 集成、系统外观 | 登录                                   |
| MCP 写入                                | 登录（`sync-host` 额外要求管理员）     |
| `/api/docker/pull`、运行监控管理        | 登录                                   |
| `/api/status/channel-outbox/*` 人工裁决 | 登录                                   |
| `POST /api/groups/:jid/reset-owner`     | 登录的应急入口，同时仍验证目标资源存在 |

`GET /api/status` 对已登录账号开放。MCP 只有单一托管列表，不再有 `system` 作用域与 `memberAccess`。API 不回传 Secret 明文。MCP 写操作当前只要求登录，不区分角色（单账号恒为管理员）；若将来恢复多账号，需要重新加管理员门禁。

### 1.5 资源可达性

#### 1.5.1 账号资源

| 路由族                                              | 要求                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| `/api/auth/me`、profile、password、sessions、avatar | 登录，仅当前账号                                                       |
| `/api/agent-profiles/*`                             | 登录；不按 `owner_user_id` 过滤                                        |
| `/api/channel-accounts/*`                           | 登录；不按 `owner_user_id` 过滤，渠道多账号仍各自独立                  |
| `/api/skills/*`                                     | 登录；固定托管目录 `data/skills/` 读写（不按账号分目录）               |
| `/api/mcp-servers/*`                                | 登录；读写单一托管列表，不再按账号或作用域分目录；`sync-host` 仅管理员 |

渠道账号的“多账号”指同一 Provider 下的多个机器人身份，不是多个 Web 用户：每个渠道 JID 与挂载仍携带 `channel_account_id`，凭据只在对应账号的加密 secret 里，互不串用。

#### 1.5.2 工作区

- 工作区存在即可达：读取、重命名、切换 Agent、修改执行方式、停止或清理会话、写入工作区 Skills/MCP、修改绑定与激活策略，都只要求目标工作区存在，且受 1.5.3 与第二层列出的条件约束。
- Home Workspace 永远不可删除：`DELETE /api/groups/:jid` 与 `GET /api/groups/:jid/delete-impact` 对 Home 都返回 404，前端靠 `deletable: false` 不暴露入口。
- 工作区列表以 `is_home` 标识 Home；响应里没有按账号变化的字段。
- 查不到资源统一返回 404。

#### 1.5.3 删除与环境变量

- 删除工作区前会暂停相关序列化键、停止工作区与 Runner，失败时恢复；`GET /api/groups/:jid/delete-impact` 用同一删除边界检查渠道绑定影响面（绑定会话、主 IM 群与话题上下文），且仅接受 `web:` 工作区；定时任务在删除时另行停止，不在该接口返回。
- `GET|PUT /api/groups/:jid/env` 只要求工作区存在。

#### 1.5.4 Workspace Memory v2

- 读取（列表、搜索、详情、versions）与创建、更新、忘记都只要求目标工作区存在且为 active；不存在或已归档均返回 404。
- Scheduled Run 与 SDK Task Sub-Agent 可以读取，但不能写入 Workspace Memory；限制由 MCP 暴露面与主进程 IPC broker 共同执行，不能由模型参数扩大。
- 旧 `/api/memory/sources`、`/api/memory/search`、`/api/memory/file`、`/api/memory/global` 已删除（404），不提供旧文件读取或兼容写入。

#### 1.5.5 CKQClaw Owner Profile

Owner Profile 的 HTTP 路由已删除，不再提供 HTTP 入口。Runtime 侧仍只接受 Home Workspace 且需绑定内置默认 CKQClaw，并按 host-issued turn ID 精确匹配当前或已接纳的 queued batch，set/clear/skip 必须匹配当前 active batch；自定义 AgentProfile、Scheduled、Task/Spawn 与 SDK Sub-Agent 上下文拒绝投影和修改。

#### 1.5.6 定时任务与 MCP 的可达性

- 定时任务的 IPC/MCP 与 REST 对同一行给出同一结论：目标工作区存在即可达，`registered_groups.created_by` 不参与判断。
- 例外（ISSUE-28）：非 Home 来源不能经 IPC 创建、更新、恢复、立即运行或还原**其他 host 工作区**的任务（主服务侧判定，`canIpcActorExecuteTask`）；本工作区任务与 Home 来源不受限。暂停、删除、停止运行与只读查询不触发执行，不受此限。
- `src/task-acl.ts` 覆盖 `schedule_task`、`pause_task`、`resume_task`、`cancel_task`、`update_task`、`run_task_now`、`stop_task_run`、`restore_task`、`list_task_runs` 与 `list_tasks` 的可见性过滤；`schedule_task` 的目标必须是已登记的工作区；管理已有任务时，允许“任务属于 Agent 自身工作区目录”或“任务绑定的会话存在”两条路径。
- `isHome` 只保留为能力判定（Script 任务、Host 执行模式、跨组投递），不参与工作区范围判定。
- Agent MCP 调用没有 Cookie，但必须携带主进程创建的运行上下文（Workspace/Session 身份、IPC 目录、当前 Turn 路由）；不能根据模型参数自行扩大范围。
- 敏感写操作先停止或暂停相关 Runner，失败时恢复队列，避免半写状态。

## 2. 第二层：宿主机执行

Host 执行是登录之外的额外边界：它是实时权限，不是工作区行上的永久属性。

### 2.1 实时复查

- 真正启动 Host Runner、挂载 Host 目录或运行 Script 任务之前，用 `canExecuteOnHost(getActiveAccount())` 复查唯一账号仍存在且为 active；账号状态变化立即生效，不需要改写工作区行。
- 没有 active 账号时一律拒绝 Host 执行，错误文案为 `Host execution requires a currently active account`。
- 调度器、IPC 与 `container-runner` 使用同一判定；Web 路由里的 Host 挂载与执行模式检查按当前登录会话账号的 `status` 判断，请求上下文里它就是唯一账号。

### 2.2 Home 与 `adminHostOnlyMode`

- Home Workspace 由服务端强制使用 Host，不能切到 Docker。
- `adminHostOnlyMode` 开启后，所有工作区与任务强制使用 Host，Container 写入入口拒绝；从 `false` 切到 `true` 时会停稳运行器并把已有工作区与任务持久迁移为 Host。
- 该开关本身只要求登录会话，不再按“active owner”区分工作区。

### 2.3 Script 任务与目录挂载

- Agent 侧（IPC/MCP）只有 Home Workspace 可以创建、更新、运行、停止和删除 Script 任务，非 Home 的 Agent 一律拒绝；Web 侧（`/api/tasks`）要求任务所在工作区为 Host 执行模式，否则返回 400。
- 工作区附加目录挂载要求 Container 模式、来源通过 `config/mount-allowlist.json`，并在每次容器启动前重新校验账号状态与路径。
- 跨组投递同样只保留为 Home 能力，不构成工作区范围判定。

## 3. 第三层：IM 侧访问控制

渠道消息先经过访问控制，再进入 Agent。控制点集中在 `src/im-command-utils.ts` 与 `src/im-audience-policy.ts`。

### 3.1 主人认领

- 每个工作区通过 `owner_im_id` 记录渠道侧的 IM owner（主人）身份。
- 可信的 1:1 私聊可以从第一条持久化人类消息学习 owner。
- 未认领群聊不会让第一个发命令的人自动成为 owner；群聊用 `/owner_mention` 显式认领。
- QQ 群配对成功时，输入一次性配对码的成员记为 owner（来源 `explicit`）；重新配对可把群收回。
- `/release_owner` 清除 owner 与白名单，并把 legacy `owner_mentioned` 降级。
- `reset-owner` 是 owner 离群或换号后的 break-glass。

### 3.2 发送者白名单

- `/allow`、`/disallow` 维护当前工作区的渠道发送者白名单；`/allowlist` 只读展示。
- `/allow`、`/disallow` 在 Handler 内检查发送者是否等于当前 `owner_im_id`，不走通用的 Owner Gate。
- 不同 Provider 的原生 sender ID 命名空间不得混用（例如 QQ C2C 与 Group 使用不同 ID 空间）；owner 比对必须使用渠道适配器传入的规范化 ID。

### 3.3 响应对象与激活

渠道消息先执行响应对象检查，再执行 @/话题激活：

| 策略                             | 行为                             |
| -------------------------------- | -------------------------------- |
| `audience_mode=everyone`         | 所有允许的发送者可以触发         |
| `audience_mode=owner_only`       | 只有 `owner_im_id` 可以触发      |
| `activation_mode=always`         | 无需 @                           |
| `activation_mode=when_mentioned` | 需要首次 @，原生话题激活后可继续 |
| `activation_mode=disabled`       | DM 和群聊都停止响应              |

响应对象和激活方式是独立维度。Legacy `owner_mentioned` 读取时会规范化为 `audience_mode=owner_only + activation_mode=when_mentioned`。

### 3.4 IM 命令

命令由主进程 `handleCommand()` 处理，不经过 Web Middleware，但使用渠道 sender ID 执行独立的 Owner Gate。

| 命令                                 | 要求                                         |
| ------------------------------------ | -------------------------------------------- |
| `/list`、`/ls`、`/status`、`/where`  | 只读                                         |
| `/recall`、`/rc`                     | 只读，带节流                                 |
| `/allowlist`                         | 只读                                         |
| `/clear`、`/bind`、`/unbind`、`/new` | IM owner                                     |
| `/sw`、`/spawn`                      | IM owner                                     |
| `/release_owner`                     | IM owner                                     |
| `/owner_mention`                     | 未认领群的 bootstrap，不可被 Owner Gate 锁死 |
| `/allow`、`/disallow`                | Handler 内检查 IM owner                      |
| `/require_mention`                   | Handler 内按当前 owner/策略检查              |

Owner Gate 的必需命令集合由 `OWNER_REQUIRED_IM_COMMANDS` 定义；未认领群里，owner-required 命令只能先通过 `/owner_mention` 完成认领，只读命令不受影响。

### 3.5 渠道账号与绑定

写操作要求目标工作区存在，同时校验渠道账号一致性，并验证会话类型：

| 绑定                  | 允许目标 | 路由                                              |
| --------------------- | -------- | ------------------------------------------------- |
| Workspace Mount       | 群聊     | `/api/groups/:jid/im-binding`                     |
| Runtime Session Mount | 私聊     | `/api/groups/:jid/sessions/:sessionId/im-binding` |

附加规则：

- `channel_account_id` 必须是已登记的渠道账号。
- 账号编码在 JID 中时，必须与数据库记录一致；绑定写入前会在异步元数据查询之后重新读取并复查。
- 原生话题容器使用 `thread_map`，不能绑定到一个固定 Session 后吞并所有话题。
- Unbind 必须原子恢复该 Bot 的默认工作区；无法解析默认目标时保留旧绑定并报错。

## 4. 修改访问边界的验证要求

任何访问边界修改至少补充以下测试维度：

1. 登录账号成功。
2. 资源不存在返回 404，且不泄漏其他资源信息。
3. 归属列写成别的账号 id 时，行为不应改变（读路径不得重新引入归属判断）。
4. Host/Container 分支，以及唯一账号被停用后的 Host 拒绝。
5. 多渠道账号不能串用凭据或绑定。
6. HTTP、WebSocket、IM、MCP 的同一动作保持一致。
7. 失败路径不留下半写绑定、陈旧 Runner 或已推进游标。

相关现有测试集中在：

- `tests/thesis-34-drop-ownership-checks.test.ts`
- `tests/routes-*-acl.test.ts`
- `tests/task-acl.test.ts`
- `tests/im-owner-gate.test.ts`
- `tests/im-audience-policy.test.ts`
- `tests/channel-binding-rest-contract.test.ts`
- `tests/channel-account-*.test.ts`
- `tests/mcp-runtime-secret-boundary.test.ts`
- `tests/host-execution-policy.test.ts`

> 历史：本访问边界文档曾包含多账号权限层与工具审批（Approval Gate）。前者随单账号收口删除（THESIS-10、THESIS-11），后者已随任务 U（2026-11-09 综述改造回退）整体移除。THESIS-34 起 Web 账号侧也不再有工作区归属判断，原“数据归属与执行边界”一节随之删除，宿主机执行单列为第二层。
