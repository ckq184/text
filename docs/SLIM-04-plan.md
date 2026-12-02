# SLIM-04 QQ/微信入站平行段收敛 实施计划

> 来源：用户任务书（2026-12-02），依据只读审计 #6（锚点 `1c07bf7`）。
> 基线 / 回滚点：`4b68e77837359416c0278b1698bd319ef4740274`（main tip，开工前 HEAD）。
> 分支 / 工作树：`claude/slim-04-inbound-dedupe` / `.claude/worktrees/slim-04`。
> 版本：v1.1（2026-12-02，记录净行数偏差的用户裁决）。
> 基线门禁：`make install` 成功；`npm run verify` 6/6 全绿（44.2s）。

## 1. 目标

新建 `src/im-inbound-pipeline.ts`，把 QQ / 微信入站中四段平行实现收敛为 4 个
共享函数，由 `qq-inbound.ts` / `wechat-inbound.ts` 调用。只抽共享函数，不做
统一入站管线；行为、文案、日志字段与级别、字段顺序、时间戳来源、冷却更新条件
全部保持不变。差异一律作为参数或回调传入，不合并选边。

- A 配对处理 → `handlePairingAttempt(...)`
- B 未授权拒绝 + 冷却 → `sendRejectionOnce(...)`
- C 斜杠命令解析 → `parseSlashCommand(...)`
- D 落库 + 广播 → `storeAndBroadcastInboundMessage(...)`
- `REJECT_COOLDOWN_MS` 从 `qq.ts` / `wechat.ts` 各一份移到新模块导出一份。

## 2. 锚点核对（开工前）

- 审计行号（如 qq-inbound A 203-233）相对当前文件有约 13 行偏移；按符号名
  grep 定位后，四段内容与任务书描述逐字吻合，无“区域不是那段、差异更大、
  锚点被别的批次动过”的情况。
- `git diff 1c07bf7 HEAD -- src/qq-inbound.ts src/wechat-inbound.ts`：空。
- `git diff 1c07bf7 HEAD -- src/qq.ts`：仅 SLIM-03 删除 `sendChatAction` 及其
  调用 1 处，与 `REJECT_COOLDOWN_MS` 声明无关。
- 三个源码契约测试自 `1c07bf7` 起零改动。
- `grep -rn 'REJECT_COOLDOWN_MS' tests`：零命中，没有测试钉住两个文件里的常量
  声明，可以按任务书迁移。
- §6.1 唯一性 grep 结果：
  - `onPairAttempt` 的**处理逻辑**只在 `qq-inbound.ts` / `wechat-inbound.ts`；
    其余命中均为 opts 类型声明与上层注入（`im-manager` / `im-channel` /
    `qq.ts` / `wechat.ts` / `im-callbacks`），不受影响。
  - `parseChannelPairingCode(` 调用点只有这两个入站文件 + 定义处
    `channel-admission.ts`。
  - `rejectTimestamps` 只在 `qq.ts` / `wechat.ts` / 两个入站文件（+ 新模块）。
  - 斜杠解析正则 `/^\/(\S+)(?:\s+(.*))?$/i` 只在两个入站文件；
    `feishu-command-dispatch.ts` 是不同正则 `/^\/(\S+)(.*)$/`，不在本批。
  - `storeMessageDirect + broadcastNewMessage + notifyNewImMessage` 连串只在
    这两个入站文件（飞书与其它调用点不在这条连串上）。

## 3. 四个共享函数（签名与差异参数化）

```ts
export const REJECT_COOLDOWN_MS = 5 * 60 * 1000;

export async function handlePairingAttempt(input: {
  code: string;
  jid: string;
  chatName: string;
  onPairAttempt: (
    jid: string,
    chatName: string,
    code: string,
  ) => Promise<boolean>;
  send: (text: string) => Promise<void>;
  texts: { success: string; failure: string; error: string };
  errorLogMessage: string;
}): Promise<void>;

export async function sendRejectionOnce(input: {
  jid: string;
  rejectTimestamps: Map<string, number>;
  cooldownMs: number;
  text: string;
  send: (text: string) => Promise<void>;
  /** 缺省 true；微信传 Boolean(msg.context_token)。 */
  canSend?: boolean;
}): Promise<void>;

export function parseSlashCommand(content: string): string | null;

export function storeAndBroadcastInboundMessage(input: {
  id: string;
  targetJid: string;
  sourceJid: string;
  senderId: string;
  senderName: string;
  content: string;
  timestamp: string;
  attachmentsJson?: string;
  agentId?: string;
}): void;
```

职责与保留差异：

| 段  | 搬进共享函数                                                                             | 留在调用方（逐字不变）                                                                                                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A   | 调 `onPairAttempt`；成功/失败/异常三条回复路径；try/catch；`logger.error({err, jid}, …)` | `parseChannelPairingCode(content)` 与 `if (pairCode !== null && opts.onPairAttempt)`；QQ c2c/群两套文案；微信用一套文案；QQ `sendQQMessage(kind, peerOpenId, …)`；微信 `sendMessageApi(fromUserId, context_token, …)` 且无 token 时不发送；错误日志文案（QQ 随 kind 双态、微信一条） |
| B   | 读 `rejectTimestamps`、`Date.now()`、冷却比较、必要时 `set` 并调一次 `send`              | `opts.isChatAuthorized(jid)` / `opts.isChatAuthorized?.(jid) ?? false` 与 `return`；QQ/微信两套拒绝文案；微信 `canSend = Boolean(msg.context_token)`；微信 `logger.debug`                                                                                                            |
| C   | 仅正则解析并返回 `cmdBody \| null`                                                       | `opts.onCommand` 调用、senderImId（QQ `c2c:` / `group:` 前缀，微信 `fromUserId`）、回复发送与错误回复、日志                                                                                                                                                                          |
| D   | `storeMessageDirect` + `broadcastNewMessage`（字段集合与顺序原样）+ `notifyNewImMessage` | `storeChatMetadata(jid` / `storeChatMetadata(targetJid`；`id = crypto.randomUUID()`；时间戳来源（QQ `data.timestamp` + try/catch，微信 `create_time_ms ?? nowIso`）；senderId 命名空间；agent 路由日志与 stored 日志                                                                 |

行为逐字约束：

- A 的发送异常路径：成功/失败回复发送抛错时，catch 记日志后仍尝试发 error 文案
  （两渠道原文一致）；微信 send 闭包在无 `context_token` 时 no-op。
- B 的时间戳只在“canSend 且冷却已到”时更新一次；`Date.now()` 与 Map 读取
  仍无条件执行，与原文一致。
- C 的 `cmdBody` 表达式与原文相同；`\S+` 保证非空，故 `cmdBody !== null` 与
  原 `slashMatch` 真值等价。
- D 的 broadcast 对象字段顺序保持
  `id, chat_jid, source_jid, sender, sender_name, content, timestamp, attachments, is_from_me`。

## 4. 验收条件

1. A–D 四段行为与抽取前逐字一致：文案、日志消息与级别、senderId、时间戳来源、
   `rejectTimestamps` 更新条件；交付用「差异点 → 参数化方式 → 验证」表逐条给出。
2. 三个源码契约测试文本不改、全绿：
   - `tests/channel-pairing-uniform.test.ts`
   - `tests/channel-attachment-routing-order.test.ts`
   - `tests/wechat-context-tokens.test.ts`
     预计零测试改动；若实现确实无法满足，停下报告，不改测试迁就代码。
3. `REJECT_COOLDOWN_MS` 全仓只有新建模块一处声明，值仍为 `5 * 60 * 1000`；
   `qq.ts` / `wechat.ts` 改为 import 并继续按原注入点传入 deps。
4. 每完成 A/B 后跑 `make typecheck`；每段后分别定向跑上述三个测试；整批跑
   `npm run verify` 6/6 与 `node scripts/check-scope.mjs` 零范围外。
5. 预计 diff 7 个文件（`.gatescope.json`、本 plan、新模块、两个入站文件、
   `qq.ts`、`wechat.ts`），总改动 < 250 行；超了停下重新分包。
6. 不新增/删除依赖（−0）、不关类型检查、不跳测试、不屏蔽 lint、不用
   `--no-verify`；一次提交，格式
   `refactor: slim-batch4 - 收敛 QQ/微信入站平行段`。

### 4a. 待用户裁决：净行数预估与任务书不符

任务书预估净减约 −70 至 −100 行。按“文案/发送/日志/token 条件必须留在调用方”
的约束，可搬走的只有控制流；逐行估算：

- 新模块约 +95 行（含 import、类型、注释）；
- 两个入站文件合计净减约 −20 至 −25 行（D 省最多，A/B 的对象字面量抵消）；
- `qq.ts` / `wechat.ts` 常量迁移一删一加，净 0。

**整批预计净增约 20–30 行**，而不是净减。审计行号范围把调用方必须保留的解析、
gate、文案与发送也算进了“可搬走”行。纯收敛仍能消除四段重复控制流、降低行为
分叉风险，但不会减行。

**用户裁决（2026-12-02）：接受净增的纯收敛，按本计划实施。**

## 5. 非目标（任务书 §2 逐条）

- 不做统一入站管线：不合并两个 process 函数、不抽共同接口、不动 QQ 的
  `processingLock`（qq-inbound.ts:89/103/128/408）与 c2c/群双态分支、不动
  微信的 `context_token` 逻辑。
- 不动 `channel-admission.ts`（保持零依赖）；不把持久化导入塞进去。
- 不合并附件下载/处理段（QQ `processQQAttachment` 与微信
  `processImageItem` / `processFileItem`）。
- 不改任何用户可见文案、日志字段与级别、错误信息。
- 不改 db / web / notifier 的导出与行为；不新增依赖。
- 不顺手格式化、不改注释里的历史说明（仅订正 `REJECT_COOLDOWN_MS` 归属句，
  因为常量确实迁走；其余历史叙述不动）。
- 不碰 `data/`、`dist/`、`node_modules/`、密钥与环境变量值。
- 不动 DB schema、迁移链、对外 API/ACL。
- 不 push、不合入 main、不删工作树。

## 6. 改动范围（与 `.gatescope.json` allow 一致）

- `.gatescope.json`（base = `4b68e77837359416c0278b1698bd319ef4740274`）
- `docs/SLIM-04-plan.md`
- `docs/审查记录.md`（独立审查结论落档用）
- `src/im-inbound-pipeline.ts`（新建）
- `src/qq-inbound.ts`
- `src/wechat-inbound.ts`
- `src/qq.ts`（仅常量声明改 import）
- `src/wechat.ts`（仅常量声明改 import）
- `tests/channel-pairing-uniform.test.ts`
- `tests/channel-attachment-routing-order.test.ts`
- `tests/wechat-context-tokens.test.ts`

测试文件列入 allow 仅作契约锚点迁移的应急；本批预期零改动，任何改动须先停下
报告并逐条说明，不得删断言。

## 7. 实施顺序

A → B（跑 `make typecheck`）→ C → D（跑 `make typecheck`）；每段后定向跑三个
契约测试；全批结束跑 `npm run verify` 与 `node scripts/check-scope.mjs`，
再逐字比对交付表，一次提交。
