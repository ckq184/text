# NEW-04 Docker 未运行时立即告知 实施计划

> 来源：根目录 `smoke-test-bugs.md` NEW-04（2026-12-01 冒烟补测）；2026-12-03 用户决定修复，方案"不重新设计，
> 把 Docker 未运行也算作确定性失败，走镜像缺失时已有的立即告知路径"。
> 基线：`919b359`（main 开工前 HEAD，回滚点）。
> 版本：v1.0（2026-12-03，用户批准方案；对话型 Agent 路径按建议不纳入）。
> 分支 / 工作树：`claude/new-04-docker-daemon` / `.claude/worktrees/new-04`。
> 档位：完整档（跨 `container-image-failure`、`index.ts` 主路径失败处理、`im-delivery/notices` 三个模块）。

## 1. 目标与完成条件

现象：容器模式工作区在 Docker daemon 未运行时，`docker run` 以退出码 1 退出，stderr 为
`Cannot connect to the Docker daemon at unix:///…/docker.sock. Is the docker daemon running?`
（实证：`data/groups/<folder>/logs/container-2026-12-01T01-35-09-987Z.log`，`Exit Code: 1`）。
现有识别 `isContainerImageUnavailableExit` 只认退出码 125 + 镜像文案，故此类失败走静默指数退避重试 5 次（约 80 秒），
用户全程无提示。

完成条件：

1. `docker run` 以 `code 1` 或 `code 125` 退出、且 stderr 命中 Docker daemon 不可达文案时，
   `buildContainerExitError` 返回带 `docker_daemon_unavailable:` 前缀的错误；其他退出码 / 文案不命中。
2. 主路径失败处理对该前缀**跳过重试**，与镜像不可用分支同样收尾：Web 工作区发 `agent_error` 系统消息、
   沿当前 Turn 的 IM 路由发同文案（Web-only 会话不发）、定时任务投影 `failed` 终态、提交游标、清处理中指示。
3. 用户文案独立于镜像文案：说明 Docker 未运行、已跳过自动重试、建议启动 Docker 后**重新发送**或切换宿主机模式；
   不含 socket 路径与 Docker 原文（原文只进服务端日志）。
4. 镜像不可用（ISSUE-20）的识别、文案、noticeKey 与行为不变。
5. `npm run verify` 6/6；`node scripts/check-scope.mjs` 通过。

## 2. 执行前核实（base `919b359`）

- 容器模式非零退出的错误串只有一个构造入口：`src/container-runner.ts:1806` 的 `enrichError: buildContainerExitError`。
  Host 模式（`:2633`）自有 `enrichError`，不涉及 Docker。
- 主路径确定性失败分支位于 `src/index.ts:5239–5320`：`context_overflow:` → 认证失败 → 镜像不可用 → OOM → 静默重试。
  镜像分支用 `errorDetail.startsWith(CONTAINER_IMAGE_UNAVAILABLE_ERROR_PREFIX)` 判定。
- IM 告知 helper `deliverContainerImageUnavailableNotice`（`src/im-delivery/notices.ts:279`）把文案与
  `noticeKey: 'container-image-unavailable'` 写死。
- 对话型 Agent 路径（`src/index.ts` 约 7920–8090）没有任何容器环境失败的确定性处理（镜像不可用同样没有）——
  **本任务不纳入**（用户批准），另行立项。
- 现有测试：`tests/container-image-failure.test.ts`（识别与构造单测）、`tests/container-image-unavailable-wiring.test.ts`
  （主路径与 helper 源码接线断言，含文案常量与 noticeKey 原文）、`tests/agent-output-parser.test.ts:531`（125 前缀注入）。
  另有 `tests/thesis-30-im-delivery-split.test.ts`、`tests/workspace-interaction-runtime.test.ts` 按函数名引用该 helper。

## 3. 设计决定

1. **识别**（`src/container-image-failure.ts`）：新增 `isDockerDaemonUnavailableExit(exitLabel, stderr)`，
   只认 `code 1` / `code 125`，stderr 命中 `/Cannot connect to the Docker daemon/i` 或
   `/docker daemon is not running/i`（后者为 Windows Docker Desktop 的 `error during connect` 形态）。
   与 ISSUE-20 同样刻意收窄：不按退出码单独判定。`buildContainerExitError` 先判镜像、再判 daemon，各打各的前缀。
2. **文案与映射放在纯模块**：新增 `DOCKER_DAEMON_UNAVAILABLE_ERROR_PREFIX`、`DOCKER_DAEMON_UNAVAILABLE_USER_NOTICE`，
   以及 `containerEnvironmentFailureNotice(errorDetail)`：按前缀返回 `{ key, text }`（镜像 / daemon）或 `null`。
3. **主路径一个分支两用**：`src/index.ts` 的镜像分支改为以 `containerEnvironmentFailureNotice(errorDetail)` 判定，
   收尾步骤与位置不变（仍在认证失败之后、OOM 与静默重试之前），文案与 noticeKey 取自返回值；日志带 `noticeKey`。
4. **helper 不改名**：`deliverContainerImageUnavailableNotice` 增加必填 `notice: { key, text }` 入参，
   函数名保留以免牵动按名引用它的两个既有测试；注释写明 NEW-04 共用。
5. **不自动重放**：告知后提交游标，用户启动 Docker 后需重新发送（与镜像不可用一致；用户已知悉）。

## 4. 改动范围

- 编辑：`src/container-image-failure.ts`、`src/index.ts`、`src/im-delivery/notices.ts`
- 测试：`tests/container-image-failure.test.ts`（新增 daemon 识别、构造、文案、映射用例）、
  `tests/container-image-unavailable-wiring.test.ts`（接线断言随设计 3/4 更新，新增 daemon 走同一分支的断言）
- 计划与记录：`.gatescope.json`、本文件、`docs/审查记录.md`、`smoke-test-bugs.md`（NEW-04 状态行）

## 5. 非目标

- 不改对话型 Agent 路径的失败处理。
- 不加发送前的 Docker 预检、不自动重放、不改重试次数与退避参数。
- 不改启动期 `ensureDockerRunning` 的告警行为与监控页。
- 不改镜像不可用的识别规则、文案与 noticeKey。

## 6. 测试计划

- 基线：立项后在未改代码的分支上跑 `npm run verify`，记录文件数 / 通过数 / 跳过数。
- TDD：先写失败用例（实机 stderr 原文 + `code 1` 命中；`code 125` 命中；Windows 文案命中；`code 137` / 信号 / 无关文案不命中；
  镜像与 daemon 前缀互不串；映射返回正确 key/text；接线断言），确认 Red 后再实现。
- 实现后：`npm run verify`、`node scripts/check-scope.mjs`。
- 人工冒烟（用户）：关闭 Docker Desktop，在绑定容器模式工作区的飞书群发一条消息，应在数秒内于 Web 与飞书收到
  "Docker 未运行"提示，且日志无退避重试；启动 Docker 后重新发送可正常回复。

## 7. 风险

- Docker CLI 文案变化会使识别失效，退回现有重试行为（不劣于现状）。
- Docker 在重试窗口内被启动的场景，原先可自动恢复，现在需用户重发（用户已接受）。
