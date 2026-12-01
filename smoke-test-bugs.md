# 冒烟测试 Bug 记录

> 配套根目录 `smoke-test-checklist.md`（对应 main `b9690a2`）。测试日期：2026-11-30。
> 环节：主实例 DB 重置（重置前备份 `ckqclaw-backup-20261130-093440.tar.gz`）→ 首启注册登录 → 手动冒烟。
> 纪律：只记录不修复（用户指示），每条含复现步骤、证据与只读初步定位。

---

## BUG-01 系统监控页"飞书连接"恒显示"已连接"

- **发现时间**：2026-11-30 09:54（用户手动冒烟 §2 页面与设置）
- **页面**：设置 → 运行状态（`/settings?tab=monitor`）→ 系统信息卡片
- **前置状态**：DB 重置后未配置任何渠道账号（飞书/QQ/微信均未配置）
- **复现步骤**：
  1. 重置数据库，走完首启注册登录，不配置任何渠道；
  2. 打开 设置 → 运行状态；
  3. 观察"系统信息"卡片最后一行"飞书连接"。
- **期望**：未配置飞书渠道时显示真实状态（如"未连接"/"未配置"）。
- **实际**：恒显示绿色"已连接"。
- **证据**：![系统监控页——系统信息卡片显示飞书已连接](gui-test-screenshots/bug_monitor_feishu_connected.png)
  （原始截图：`gui-test-screenshots/bug_monitor_feishu_connected.png`）
- **初步定位（只读排查，未改代码）**：`web/src/components/monitor/SystemInfo.tsx:123-128`
  "飞书连接"一行的文案 `已连接` 与成功样式 `bg-success-bg text-success` 为**硬编码**，
  组件未读取任何渠道状态接口（同组件的 `status`/`versions` props 均未参与该行渲染）。
  即任何部署、任何渠道配置下都渲染"已连接"。
- **影响**：误导用户认为飞书渠道已就绪；涉及 §6 渠道节的状态展示项均不可信，须以实际收发消息为准。
- **状态**：待修复（用户指示测试期间不动代码）

---

## BUG-02 镜像冒烟脚本 `smoke-agent-image.sh` 语法错误（残留闭合括号）

- **发现时间**：2026-11-30（本地构建镜像后执行冒烟验证时）
- **位置**：`scripts/smoke-agent-image.sh:21` —— 独立的孤立 `}`
- **复现步骤**：`./scripts/smoke-agent-image.sh ckq184/ckqclaw-agent:latest arm64` →
  `line 21: syntax error near unexpected token '}'`，退出码 2，无法执行。
- **期望**：脚本可执行，完成镜像的 Chromium CDP HTTP 冒烟探测。
- **实际**：bash 语法错误，脚本完全不可用。
- **来源考据（git 只读核查）**：工作树与 HEAD 一致（`git status` 干净、`git diff HEAD` 为空），
  即**坏括号是提交进仓库的**。引入点为 `9eeb38b`（11-17 "裁剪批次2 - 删除auto-memory记忆侧车…"）：
  该提交删除了 `smoke_mem0ai()` 函数 opening（diff 可见 `-smoke_mem0ai() {`）但残留了函数闭合 `}`。
- **影响**：本地与 CI 的镜像冒烟验证均无法运行。因仓库从未推送（近期提交均标注"未推送"），
  GitHub Actions 从未执行过该脚本，故一直未暴露。
- **已做的替代验证（未改任何代码）**：手工按脚本同款参数复刻冒烟——
  `docker run --detach --interactive` + 身份 env（direct 模式 + host uid/gid）+
  四处 tmpfs 挂载，容器内 `curl http://127.0.0.1:9222/json/version` 返回合法 JSON
  （Chrome/156.0.8078.114，含 `webSocketDebuggerUrl`）。**镜像本身功能正常**。
- **状态**：待修复（用户指示测试期间不动代码）

---

## BUG-03 监控页"容器"行恒显"未构建"（镜像存在时也不变）

- **发现时间**：2026-11-30 12:12（镜像本地构建完成后复测监控页）
- **页面**：设置 → 运行状态（`/settings?tab=monitor`）→ 系统信息卡片"容器"行
- **前置状态**：`ckq184/ckqclaw-agent:latest` 镜像已构建并冒烟通过（Chrome CDP 探测正常）；
  同页上方"Docker 镜像"卡片已显示"**镜像已就绪**"。
- **复现步骤**：
  1. 本地构建镜像成功（`docker images` 可见）；
  2. 打开 设置 → 运行状态，刷新；
  3. "Docker 镜像"卡片显示"镜像已就绪"，但"系统信息"卡片"容器"行仍显示"未构建"。
- **期望**：镜像存在时"容器"行显示镜像内的 Pi Runtime 版本。
- **实际**：恒显示"未构建"，与同页"镜像已就绪"自相矛盾。
- **证据**：![监控页——Docker 镜像已就绪但容器行显示未构建](gui-test-screenshots/bug_monitor_container_unbuilt.png)
  （原始截图：`gui-test-screenshots/bug_monitor_container_unbuilt.png`）
- **初步定位（只读排查 + 命令复现，未改代码）**：
  - `src/routes/monitor.ts:114-133` `getContainerPiRuntimeVersion()` 用
    `docker run --rm --entrypoint node <镜像> -p "require('@earendil-works/pi-coding-agent/package.json').version"`
    探测容器版本，`catch` 后返回 `null`，UI 侧 `SystemInfo.tsx:109-111` 把 `null` 渲染为"未构建"。
  - **本机复现该命令**：`Error: Cannot find module '@earendil-works/pi-coding-agent/package.json'`
    （require stack 为 `/workspace/group/[eval]`），exit=1。
  - **机制**：镜像 `WORKDIR` 是 `/workspace/group`（`container/Dockerfile:272`），而依赖装在
    `/app/node_modules`；探测命令从 `/workspace/group` 启动，模块解析永远失败 → 该行恒为 null。
  - **为什么同页矛盾**："Docker 镜像"卡片走 `getDockerImageId()`（`docker images` 按 ID 检测，正常），
    "宿主机"行走宿主项目根目录的 `node -p`（能解析到 `node_modules`），只有"容器"行的探测路径坏。
  - 缓存不是主因：`VERSION_CACHE_TTL` 1 小时，但 imageId 变化会使缓存失效（monitor.ts:140-146），
    镜像从无到有会触发重取——重取结果同样失败，故恒"未构建"。
- **影响**：用户无法从界面确认容器内 Pi Runtime 版本；镜像就绪状态被掩盖（幸有"Docker 镜像"卡片兜底）。
- **状态**：待修复（用户指示测试期间不动代码）

---

## 同页其他观察（未定性，暂不计为 bug）

- **宿主机版本显示"未知"**：`SystemInfo.tsx:99` 的 `extractVersion(versions?.host) || '未知'`
  回退文案。是否因开发模式 / 宿主工具未装导致待查，不在本次确认范围。
- **容器版本显示"未构建"**：初记时镜像确实尚未构建；镜像构建完成后该行仍为"未构建"，
  已定性升级为 **BUG-03**（见上），此条观察作废。
- **Docker 镜像卡片提示"当前没有 Docker 模式的工作区，无需检查镜像"**：与当前无容器模式工作区的状态一致。

---

## BUG-04 记忆页无任何界面入口，只能手敲 URL 访问

- **发现时间**：2026-11-30 13:39（§3"打开记忆页浏览一次"测试中，用户连续两次因找不到入口受阻）
- **位置**：全站导航（侧栏：工作台/智能体/能力库/任务/设置；聊天页头部；工作区右键菜单均无入口）
- **复现步骤**：
  1. 登录进入主界面；
  2. 在侧栏、聊天页、工作区菜单中寻找"记忆"入口——不存在；
  3. 只能手动在地址栏输入 `localhost:5174/memory` 才能打开。
- **期望**：清单 §3 要求"打开记忆页浏览一次（THESIS-33）"，正常使用应存在可发现的入口
  （如侧栏项、聊天页入口或工作区菜单项）。
- **实际**：`/memory` 路由与 `web/src/pages/MemoryPage.tsx` 组件均存在且功能完整
  （空态、"还没有工作区"态、详情抽屉齐备），但全代码库仅 `App.tsx:179-186` 的路由定义引用该页面，
  无任何跳转链接或按钮指向它。
- **影响**：功能不可发现，等于对用户不可用；已验证记忆读写链路本身正常
  （Agent 写入 → `workspace_memory_items` 落库 → 页面可查）。
- **初步定位（只读）**：入口缺失，非数据链路问题。
- **来源考据（git 只读核查）**：记忆入口曾以**设置页标签**形态存在——THESIS-23（`0b24c03`）之前的
  `SettingsPage.tsx` 含 `memory` 标签（标签名 "Workspace Memory"，第 35/90 行）及旧路由重定向
  `memory: '/memory'`（第 47 行）；THESIS-23 以"删除前端旧重定向与 6 个 legacy tab"为由将该标签与重定向一并删除，
  **但未给 `/memory` 页补任何新入口**，页面自此成为孤儿路由。基线提交 `7f41d5b` 的设置类型中同样含 `'memory'` tab。
- **状态**：待修复（用户指示测试期间不动代码；来源已查实：THESIS-23 有意删除旧标签但漏建替代入口）

---

## 改进建议（UX 反馈，非缺陷定性）

- **FEED-01 运行状态感知不足**（2026-11-30 13:47，§4 对话起草 Agent 时用户提出）：
  Agent 在后台跑任务时（实测起草新 Agent 约 1-2 分钟），用户"没办法感知它是否一直在工作"。
  现有指示过于微弱：① 工作区头部"运行中"徽章 11px 且窄屏隐藏（`ChatView.tsx:1012-1017`）；
  ② 消息流"正在处理…"为静态文案，工具调用等静默阶段与卡死不可区分；③ 发送按钮静默变为停止按钮。
  **建议方向**（未实现，仅记录）：持久的运行中横幅/徽章（含已耗时），静默阶段显示活跃度心跳
  （如当前工具名），离开会话页后仍有全局指示。

---

## BUG-05 运行时 turn 静默挂死：受理后零输出、零报错、无超时

- **发现时间**：2026-11-30 13:45-13:53（§4"在聊天里让主 Agent 起草并发布新 Agent"，对应 THESIS-25）
- **页面/会话**：`/chat` 主工作区"起草发布新Agent"会话（宿主机模式，`web:main#agent:1dadc443…`）
- **时间线（日志+DB 实证）**：
  1. 13:44:30 用户发"帮我起草并发布一个新 Agent"→ 13:44:33 turn 受理 → 13:44:50 正常回复（20s，链路通）；
  2. 13:45:48 用户发"资料管理，资料管理员，风格：你推荐"→ turn 受理（memory snapshot 日志）→ **此后无任何输出**；
  3. 13:47:19 用户发"继续"→ 13:47:23 turn 受理 → **同样零输出**；
  4. 13:51:17 用户删除 web:main 下的该会话（日志 "Session deleted by user"），删除前后日志无 turn 中止/完成痕迹；
  5. 截至 13:53：无报错、无超时、无重试日志；agent-runner 进程（PID 25885，13:44 启动）存活但瞬时 CPU 0%；
  6. DB（`messages` 表）中该会话 13:44:50 之后没有任何 agent 回复落库。
- **期望**：turn 受理后要么产出回复，要么在合理时限内报错/重试/告知失败；挂死时用户应能感知并中断。
- **实际**：静默挂死 8 分钟以上，无任何界面或日志层面的失败信号；用户因无法感知而删除了会话（直接触发 FEED-01 的痛点）。
- **复现步骤**：聊天里让主 Agent 起草新 Agent → 按它的追问回复用途/名字/风格 → 等待回复（复现概率待确认，
  首个 turn 正常、第二个 turn 起挂死；本次 DB 重置后的全新环境）。
- **初步定位（只读，已随复测收窄）**：**挂死点在"回复送达/turn 收尾"阶段，而非起草本身**——
  13:47 用户新开会话重发起草请求时，Agent 报告"找到了 13 分钟前刚准备好的可恢复草稿「资料管理员」"，
  DB 实证 `agent_builder_drafts` 表存在该草稿（state=ready，revision=1，definition_json 完整，
  source_chat_jid 即原挂死会话）。即 turn 2 的 LLM 起草与草稿落库均已完成，
  但回复流从未送达/落库，且无任何失败信号。疑似送达路径悬挂且无超时兜底（修复时验证）。
  附注：13:44:30 有宿主预检告警 "feishu-cli / agent-browser not found"，与本次挂死无关，
  但宿主机能力缺失会出现在后续 §4/§6 宿主机项。
- **影响**：对话核心链路（THESIS-25 起草发布）在此场景下不可用且无失败反馈；FEED-01 放大了用户困惑。
- **状态**：待修复（用户指示不动代码）；现场保留：挂死的 runner 进程未重启，便于后续排查。

---

## BUG-06 Skills 删除失败但错误显示为 `[object Object]`（含勘误）

- **发现时间**：2026-11-30 14:33（§4 Skills 测试后，用户执行"删除所有 skills"与单删 demo-utc-clock）
- **页面**：能力库 → Skills（`/capabilities/skills`）
- **现象**：
  1. 点"删除所有 skills"后，界面仍显示"我的 3"与原列表；
  2. 点单条 skill 的关闭（删除）按钮后，列表区出现红色 **`[object Object]`**；
  3. 刷新页面后 3 个 skill 依然在（14:41 截图）——**界面与磁盘一致，删除确实没成功**。
- **⚠️ 调查勘误**：14:35 排查时曾误判"磁盘已删干净、后端成功"——原因是排查 shell 的工作目录
  停在 `smoke-test-assets/`，相对路径 `data/skills` 查错了位置；以时间戳实证纠正：
  三个 skill 目录创建于 14:22-14:23、持续存在（`pdf`/`algorithmic-art` 目录 mtime 14:30-14:31，
  恰为删除操作时刻，疑似失败提交后被 fail-closed 修复逻辑回写恢复，待修 BUG 时验证）。
- **根因定位（只读，两层）**：
  1. **错误渲染层**：`web/src/api/client.ts:38-42、55-62` 在网络错误/超时/非 2xx 时
     `throw { status, message }` —— **普通对象而非 Error 实例**；而 `web/src/stores/skills.ts`
     各处用 `err instanceof Error ? err.message : String(err)` 兜底，
     `String({status,message})` 恰为 `"[object Object]"`。真实错误文案（'Request timeout' /
     'Network error' / body.error，如 quiesce 失败的"Failed to stop affected workspaces…"）
     全部丢失。该模式遍布整个前端 store，影响面不止 Skills 页。
  2. **删除超时层**：删除接口要先静默（quiesce）受影响工作区再提交（`routes/skills.ts:627-651`），
     耗时超过前端默认 **8 秒**超时（`client.ts:3` REQUEST_TIMEOUT_MS）→ 前端 abort 报错；
     后端侧该次提交结果未完成/被回写恢复（见勘误），最终磁盘未删。
     quiesce 慢与 BUG-05 的挂死 runner 高度相关（挂死期间工作区停不下来）。
- **复现步骤**：某 Agent 启用 skill 且其工作区有运行中任务（或 runner 异常）→ 删除该 skill
  → 8 秒后前端显示 `[object Object]`；刷新后 skill 仍在。
- **影响**：删除失败原因完全不可读；能力变更在"运行中工作区"场景下容易失败且用户无法自助判断。
- **临时绕过**：先停掉相关工作区任务/重启服务清理挂死状态后再删；`[object Object]` 一律视为
  "请求失败，真实原因未知"。
- **状态**：待修复（用户指示测试期间不动代码）；BUG-05 修复后需复测本条的删除路径。

---

## BUG-07 飞书排队卡片按钮：后端已处理且回写卡片，但用户侧卡片无任何变化

- **发现时间**：2026-11-30 15:14（§6 渠道测试，飞书私聊队列卡片"消息已排隊・第 1 位"）
- **现象**：队列卡片弹出后，点"立即發送"和"刪除"，卡片视觉上无任何变化（无 toast、无结果卡片、
  队列状态不更新），用户感知"没有任何作用"。
- **后端日志实证（按钮回调链路本身是通的）**：
  - 15:14:07 与 15:14:34 两条 `Feishu follow-up card patched`（同一 cardMessageId
    `om_x100b7fe…`）——该日志仅在 `card.action.trigger` 处理器**成功执行动作并回写结果卡片后**打印
    （`src/feishu-events.ts:229-236`），对应两次按钮点击；
  - 15:15:27 出现连续 "Superseded agent turn output suppressed during steer transition"
    （`src/index.ts:7380`）——"立即發送"的抢占语义后端确实执行了。
- **疑点（回写可能静默失败）**：patch 响应的 `code/msg` 字段在日志中**缺失**（正常 lark SDK
  响应应含业务码；pino 会跳过 undefined）。`feishu-events.ts:219-220` 的注释明确预警
  "业务错误码不抛异常……卡片更新失败会退化成无痕迹的静默成功"，而当前记录恰是这种不可判读状态：
  可能是回写 patch 实际失败（如缺 im:message:patch 权限/卡片版本问题）被吞，也可能是
  飞书客户端未重渲染。无法从现有日志判定。
- **关联现场**：15:10 有一张"本轮处理在已发送部分消息后异常中断"的终止卡片——IM 渠道也出现过
  turn 中途中断（BUG-05 的姊妹现象），且中断后才发生排队，可能与本条有因果链（挂死/中断的 run
  影响 expectedRunId 匹配与队列行为），待复现确认。
- **复现步骤**：飞书私聊发消息使排队卡片出现 → 点"立即發送"或"刪除"→ 卡片无变化。
- **影响**：队列卡片的核心交互（抢占/取消）在用户侧不可感知，等于不可用；且回写失败无痕迹，难排查。
- **建议修复方向（未实施）**：patch 响应必须记录 code/msg（当前记录字段缺失本身是缺陷）；
  回写失败时降级为发一条普通文本提示，保证用户可感知。
- **状态**：待修复（用户指示测试期间不动代码）；待用户配合再做一次点击以确认回写结果。

### BUG-07 复测结论（15:19-15:21，双端截图）

- **按钮功能是通的**：点"立即發送"后，排队的"你好"确实被抢占进渠道绑定的 Web 会话
  （会话头显示"飞书"绑定徽章 + "运行中"，会话列表"你好 · 正在生成回复"），
  steer 调度、agent 重放、记忆注入日志全部按序发生；
- **卡片不重渲染坐实**：两次 patch 均返回 `code: 0`（飞书 API 确认更新成功），
  但 15:19 飞书端截图里卡片**仍是排队态**——服务端已改、端上不刷新，
  属飞书卡片 patch 传播/渲染问题（或结果卡片内容未生效），非按钮链路断；
- **BUG-05 第三次复现**：被抢占的"你好"回合 15:15:10 启动后 6 分钟零输出，
  当前三个 agent-runner 进程（15:10/15:12/15:15 启动）全部 0% CPU 僵持；
  且每次都伴随 "Conversation agent closed during an unfinished turn; scheduling replay"。
  IM 渠道绑定会话与 WEB 会话均复现，波及面确认为全渠道。

---

## 统一复测（2026-11-30 16:55–17:10，分支 `claude/smoke-20261130-fixes`）

> 修复提交（均未推送、未合入 main；每个提交前 `npm run verify` 6/6 通过，末次 387+ 文件 3274 用例全绿）：
> `ca8a14c` BUG-05① · `60304e5` BUG-05② · `c799d7d` BUG-02 · `9d0d52e` BUG-06 · `91f37f4` BUG-03 · `549a93b` BUG-01 · `dd215b0` BUG-04 · `bac9c6f` BUG-07。
> 复测前备份：`ckqclaw-backup-20261130-165516.tar.gz`（仓库根，600 权限）。服务以 `npm run dev:all` 在现有 data/ 上运行，内置浏览器 + 用户飞书实机配合。

| Bug                                       | 结论                           | 复测证据                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BUG-01 飞书连接硬编码                     | ✅ 已修复                      | 监控页改读 `/api/channel-accounts`；当前唯一飞书账号 `status=connected`，显示「已连接」；未配置/断开/部分连接/加载失败四态由单测覆盖。截图 `gui-test-screenshots/retest_monitor_versions_feishu.jpg`                                                                                                                                                                                                    |
| BUG-02 镜像冒烟脚本语法错误               | ✅ 已修复                      | `bash -n` 通过；本地实跑 `./scripts/smoke-agent-image.sh ckq184/ckqclaw-agent:latest arm64` → `Chromium CDP HTTP smoke test passed`；新增契约测试                                                                                                                                                                                                                                                       |
| BUG-03 容器版本恒「未构建」               | ✅ 已修复                      | 监控页 宿主机 1.3.0 / 容器 1.3.0（同上截图）。更正：根因有两层——WORKDIR 之外，Pi 1.3.0 的 `exports` 未导出 `./package.json`（`ERR_PACKAGE_PATH_NOT_EXPORTED`），这也是「宿主机 未知」的原因                                                                                                                                                                                                             |
| BUG-04 记忆页无入口                       | ✅ 已修复                      | 主导航新增「记忆」（移动底栏与桌面侧栏共用）；点击进入 `/memory?workspace=web:main`。截图 `retest_memory_nav.jpg`、`retest_desktop_sidebar_memory.jpg`                                                                                                                                                                                                                                                  |
| BUG-05 回合静默挂死                       | ✅ 主因已修复（实测 + 端到端） | ① 新会话起草 Agent 两轮均正常送达（16:59:28、17:00:15），本次上游未出现超时；② 用本地假端点（首个请求 503、重试成功）驱动构建后的 runner：修复前输出 `error / result:null / inputTurnCompleted:false`（与现场一致），修复后输出唯一 `success`「RETRY_OK answer」；③ 飞书「立即发送」steer 后，新回合正常完成并送达（17:06:58，turn `completed`、`replyDelivered:true`）                                 |
| BUG-06 删除 Skills 显示 `[object Object]` | ✅ 已修复                      | 更正：失败原因是 409 引用保护（「资料管理员」使用 demo-utc-clock），非超时；pdf/algorithmic-art 的 14:30 mtime 来自禁用开关（`SKILL.md.disabled`），非回写恢复。现「删除全部」显示「一个或多个 Skill 正被智能体使用：资料管理员」，单删显示「以下智能体正在使用该 Skill：资料管理员」，Network 均为 409，Skill 未被删除。截图 `retest_skills_delete_all_409.jpg`、`retest_skills_delete_single_409.jpg` |
| BUG-07 排队卡片点击无变化                 | ✅ 已修复（飞书实机确认）      | 用户点「立即发送」后卡片立即变为结果卡片并弹 toast；后端 PATCH `code: 0`；被插队的「你好」得到回复（模型将两条消息合并作答：「你好！这篇自我介绍给你…」）                                                                                                                                                                                                                                               |

### 复测中的新发现（未修复，待立项）

- **NEW-01 被 steer 中断的回合在 `turn_runs` 中残留 `running`**：`turn_5253dff87d5a522aae8803197eee4e1d`（17:06:05「写一篇300字的自我介绍」）在 17:06:28 被中断（Pi 会话 `stop=aborted`）后未收尾，状态仍为 `running`；其流式卡片 `state=completed`、正文为空。可能影响重启后的可靠性对账。
- **UX**：Skills 页任一操作出错时，错误卡片会替换整个技能列表（修复前即如此），需刷新才能恢复列表；建议改为 toast 或列表上方提示。
- **未覆盖**：BUG-05 根因 3（两次无超时的结果缺失）证据不足，本轮未复现；「回合迟迟不收尾」看门狗未实现；约 5 秒的 `Request timed out.` 来源仍未查明。

---

## 第二轮修复与复测（2026-11-30 晚 – 12-01，分支 `claude/smoke-20261130-fixes`）

> 新增提交（均未推送、未合入 main；每个提交前 `npm run verify` 6/6，末次 3,298 通过）：
> `863088f` NEW-01 · `38f025b` Skills 报错横幅 · `6110d54` runner 生命周期诊断 · `2a4fd11`/`bcc775d`/`fd7d5eb`/`51bce56` 回合收尾看门狗（完整档：plan `docs/bug-05-finalize-watchdog-plan.md` v1.1，两轮独立审查 + 复核通过，记录见 `docs/审查记录.md`）。

| 项                                    | 结论                                       | 证据                                                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| NEW-01 steer 后被取代回合残留 running | ✅ 已修复（飞书实机确认）                  | 12-01 08:36 插队复测：被取代回合 `turn_bc00…` 在点击「立即发送」的同一时刻（08:37:04）变为 `cancelled`（`Superseded by steer`）；「你好」回合 `turn_3009…` 08:37:38 `completed`、`replyDelivered:true` |
| Skills 页报错替换整个列表             | ✅ 已修复                                  | 删除全部被 409 拒绝时，列表上方出现可关闭横幅，3 个 Skill 保留；关闭后横幅消失。截图 `gui-test-screenshots/retest_skills_error_banner.jpg`                                                             |
| BUG-05 根因 3 诊断                    | ✅ 已加                                    | runner stderr 逐行记录 `message_end → turn_end → agent_end(willRetry) → auto_retry → compaction → agent_settled → result published`；宿主运行日志保留 stderr 末尾。下次复现可直接定位停在哪一步        |
| 回合收尾看门狗                        | ✅ 已实现（单测 + 假端点覆盖，未实机触发） | Pi 最终 `stop` 消息后 15 秒无结果 → 用该消息补发 `success` 并限时中止查询；追问排队、abort 卡住、迟到结果等边界均有测试                                                                                |

### 「约 5 秒 Request timed out.」来源排查（12-01，结论：高度疑似网络层，未能复现失败）

- Pi 未覆盖超时设置，SDK 请求超时为默认 300 秒，不是 5 秒超时；`Request timed out.` 是 Anthropic SDK 对「收到响应头之前的连接失败且错误文本含 timeout/ETIMEDOUT」的统一报法。
- Provider 域名 `open.bigmodel.cn` 解析出 2 个 IPv6 + 2 个 IPv4 地址，IPv6 排在前面；本机 IPv6 默认路由走 `utun4`（网关 `fd7a:115c:a1e0::`，Tailscale 前缀）。
- 实测：两个 IPv6 地址 TCP 连接均 `ENETUNREACH`（约 4.2 秒），IPv4 约 0.2 秒；按 Pi 的连接参数（happy-eyeballs，每地址尝试 2 秒）新建连接中位 2.9 秒，其中约 2.2 秒浪费在 IPv6 上。20 次均成功，当下未复现失败。
- 推断：网络抖动时 IPv6 尝试与较慢的 IPv4 尝试一起失败，SDK 报 `Request timed out.`；与现场 5–6 秒的时长吻合。Pi 自动重试已能兜住，BUG-05 修复后不再丢回复。
- 处理建议（待决定）：调整 Tailscale 使其不接管公网 IPv6 默认路由（环境侧，推荐）；或代码侧让 runner 优先使用 IPv4（`dns.setDefaultResultOrder('ipv4first')`）。
