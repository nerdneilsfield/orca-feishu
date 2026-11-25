# 支持 Orca Chat 形态：设计与实施计划

Plan readiness: exploration draft。设计已定，等两位外部审阅；T0 的实测可能修正细节。

## 目标与范围

在现有终端形态之外，支持 Orca 的 Chat 形态（Orca 自己托管的结构化 agent 会话）。飞书里能：在选择卡上看到并选中 Chat 会话；发消息；看回复卡（助手文本和工具调用）；在审批卡上点“允许 / 本会话允许 / 拒绝”；在提问卡上点选项；取消当前回合；看历史；启动新的 Chat；关闭 Chat；未绑定的 Chat 完成或需要处理时收到提醒并一键切过去。终端形态的现有行为不变。

用户的决定（2026-11-25）：

- 两种形态都支持。
- 接口用“CLI + 直连 RPC”：启动、列表、改名走 `orca-ide` CLI；发消息、读回合、审批、提问、取消、关闭直连 `orcad` 的 Unix socket，调 `agentSession.*`。用户接受协议无文档、随 Orca 版本变化的风险。

不做：改权限模式（`setOption permissionMode`）；多选提问与自由文本回答（卡片提示去 Orca 处理）；WebSocket 流式订阅；其他 host 上的会话；直连 `agentSession.create`（启动用 CLI）。

Authorization：implementation（用户 2026-11-25 要求写设计、经两位专家审阅修改后交给 GLM 实现）。

## 事实依据

调研报告 `/tmp/orca-chat-research.md`（2026-11-24，sonnet 子 agent，本机 Orca 1.4.268 实测，源码检出 1.4.214），探测脚本在 `/tmp/orca-chat-probe/`。要点：

- CLI：`agent launch --surface chat --json` 返回 `outcome.kind:"structured"` 和 `outcome.sessionId`；`agent list/show`、`agent read`（只有文本和工具名）、`chat rename`。`orchestration send --to orca_session_id:<id>` 能发消息，但会给消息包上 From/Subject 头，不用。
- RPC 连接：`<userData>/orca-runtime.json`（本机 `~/.orca/orca-runtime.json`，可被 `ORCA_USER_DATA_PATH` 覆盖）的 `transports[kind=unix].endpoint` 和 `authToken`。每个连接发一行 JSON `{id, authToken, method, params}`，收一行响应，然后关闭（`orca/src/cli/runtime/connection/transport.ts:210`）。socket 权限 0600。
- Unix socket 不支持 `agentSession.subscribe`（实测 `method_not_supported: requires a streaming transport`），只能轮询。
- 写操作带 `envelope: { sessionId, clientOperationId, expectedRuntimeFence, payloadFingerprint }`。`clientOperationId` 格式 `<毫秒时间戳>-<32 位 hex>`；`payloadFingerprint` 是 `{method, sessionId, fields}` 递归排序键、丢弃 undefined 后的 JSON 的 sha256（`orca/src/shared/agent-session/lifecycle/operations/agent-session-mutation-envelope.ts`）。审批与提问的 method 写成 `agentSession.respondTo:approval`、`agentSession.respondTo:question`。`expectedRuntimeFence` 实测传正整数即可，T0 确认取值来源。
- 读：`history({sessionId, direction: "tail"|"before"|"after", cursor?, limit<=200})` 返回 `working`、`fence`、`queuedMessages`、`actionablePromptIds`、`latestTurn`、`liveCursor`、`items[]`。`currentRequests({sessionId, version, cursor?})` 先用随机 uuid 取 `marker.version` 再读，返回待处理的审批和提问。
- 审批 item：`body.kind:"approval"`、`toolName`、`description`、`detail`、`options:[{id:"allow"|"allowForSession"|"deny", label, intent}]`、`revision`。提问 item：`body.kind:"question"`、`questions[{id, question, header, multiSelect, options[{id:"q1:choice-1", label, description}]}]`，应答 `answers:[{questionId, optionIds, other?}]`。
- `worktree ps` 里的 Chat 行：`address:"orca_session_id:<id>"`、`orcaSessionId`、`state`、`agentType`、`conversationName`、`lastAssistantMessage`、`structuredHostOwned:true`（空闲时可能没有）。状态取值与终端相同，审批时实测为 `blocked`。
- 本机默认权限模式 `full-access`，默认不会触发审批。
- 实测通过：发消息、审批、提问、取消（`latestTurn.state` 变 `interrupted`）、关闭（`agentSession.close` 只释放 provider 进程，保留历史）。

未验证：Chat 里是否出现 `waiting`；`orcad` 重启后旧 sessionId 能否继续用；Codex 的 Chat 形态；agent 正在工作时直接 `send` 的行为（插入当前回合还是排到下一回合）。

## 设计

### 目标类型

绑定对象从 `TerminalRef` 推广为两种目标的联合：

```ts
type Target =
  | { kind: "terminal"; worktreeId: string; paneKey: string; handle: string }
  | { kind: "chat"; worktreeId: string; sessionId: string };
```

每个目标有一个键 `targetKey(t)`：终端是 `paneKey`，Chat 是 `chat:<sessionId>`。队列、在途记录、去重、事件都以这个键索引。`PersistedState.version` 升到 3，启动时把版本 2 的 `binding.target` 补上 `kind: "terminal"`，队列与在途记录的键不变（终端的键就是 `paneKey`）。这是本项目第一次迁移：版本 2 已经发布，用户的状态文件里有绑定和排队消息，需要保留。版本 1 仍然拒绝。

### 适配层

新增 `server/orca-rpc.ts`，只负责一次 RPC 往返：每次调用读一次 `orca-runtime.json`（`orcad` 重启后 endpoint 和 token 会变），用 `node:net` 连 Unix socket，写一行、读一行、关闭，带超时；写操作按上文规则生成 `clientOperationId` 和 `payloadFingerprint`（`node:crypto`）。`authToken` 只在内存里用，不进日志、不进错误信息；`server/log.ts` 的脱敏规则加上它。

`server/orca.ts` 扩展：

- 快照里不再丢弃 Chat 行。`WorkspaceSummary` 增加 `chats: ChatSummary[]`。Chat 行的判定：`address` 以 `orca_session_id:` 开头，或有 `structuredHostOwned: true`。
- `StatusChange` 的 `key` 用 `targetKey`，`previous`/`next` 改为 `TargetSummary`（终端摘要或 Chat 摘要的联合）。
- 新增 Chat 方法（下表）。终端方法不变。

```ts
interface ChatSummary {
  sessionId: string;
  worktreeId: string;
  agent: string | null;
  title: string;                 // conversationName，没有就用 agentType
  state: AgentState;
  stateStartedAt: number | null;
  lastAssistantMessage: string | null;
}

interface ChatTurnView {
  working: boolean;
  turnId: string | null;         // latestTurn 的 id
  turnState: string | null;      // latestTurn.state，如 completed、interrupted
  items: ChatItem[];             // 本回合的条目，已投影成下面的形状
  cursor: string | null;         // 下一次增量读取用
}

type ChatItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; name: string; input: string | null; status: string | null }
  | { kind: "approval"; itemId: string; revision: number; toolName: string; description: string; options: Array<{ id: string; label: string }> }
  | { kind: "question"; itemId: string; revision: number; questions: Array<{ id: string; question: string; multiSelect: boolean; options: Array<{ id: string; label: string }> }> };

type ChatActionResult =
  | { ok: true }
  | { ok: false; reason: "not_connected" | "not_found" | "conflict" | "rejected" | "unknown"; detail?: string };

interface OrcaPort {
  // ……现有终端方法……
  /** RPC 可用性：启动时探测一次，之后每次 RPC 失败按错误类型更新。 */
  chatAvailable(): boolean;
  readChatTurn(sessionId: string, cursor: string | null): Promise<ChatTurnView>;
  readChatHistory(sessionId: string, cursor: string | null, limit: number): Promise<{ items: ChatItem[]; olderCursor: string | null }>;
  pendingChatRequests(sessionId: string): Promise<ChatItem[]>;   // 只返回 approval 和 question
  sendChat(sessionId: string, text: string): Promise<SendResult>;
  cancelChat(sessionId: string): Promise<ChatActionResult>;
  respondApproval(sessionId: string, itemId: string, revision: number, optionId: string): Promise<ChatActionResult>;
  respondQuestion(sessionId: string, itemId: string, revision: number, answers: Array<{ questionId: string; optionIds: string[] }>): Promise<ChatActionResult>;
  launchChat(worktreeId: string, agent: string): Promise<{ kind: "chat"; worktreeId: string; sessionId: string }>;
  closeChat(sessionId: string): Promise<ChatActionResult>;
}
```

`ChatItem` 的投影规则由 T1 根据录制的 `history` 输出确定，写进 T1 的 Evidence。`SendResult` 沿用终端的分类原则：只有能证明没生效的才是确定失败；`clientOperationId` 让 Orca 能识别重复请求，但本设计不利用它做自动重试，`unknown` 仍然不重发。

**能力探测**：启动时对一个不存在的 sessionId 调一次 `agentSession.history`。返回“会话不存在”类错误说明方法在、鉴权和连接都正常，`chatAvailable()` 为真；返回 `unknown_method`、鉴权失败或连不上则为假，并记一条日志说明原因。`chatAvailable()` 为假时，Chat 会话仍出现在选择卡上（数据来自 CLI 的快照），可以选中、用 `/history` 读文本（CLI 的 `agent read`），但发消息、审批、提问、取消、关闭都回“当前 Orca 版本的 Chat 接口不可用，请到 Orca 里操作”。写操作返回 `unknown_method` 或指纹被拒时，同样把 `chatAvailable()` 置为假。

### 轮次

Chat 有真实的回合标识，不需要终端那套 `sentAt` 推断：

- 绑定目标是 Chat 时，每个成功的轮询周期调一次 `readChatTurn(sessionId, cursor)`，拿增量条目。
- **忙**：`working` 为真，或本进程对它的发送尚未返回（与终端共用“发送中”的串行化）。
- **回合开始**：`turnId` 变成一个新值且 `working` 为真。开新的回复卡。
- **回合结束**：上一周期 `working` 为真、本周期为假；或 `turnId` 变了且新回合已不在工作。最终正文是本回合最后一段助手文本；`turnState` 为 `interrupted` 时标为“已取消”。然后发完成提醒，在 `finally` 里推进队列。
- 回复卡显示本回合的助手文本（截到卡片上限）和最近几个工具调用的名称与状态，更新频率不超过每秒一次。
- 状态事件（`StatusChange`）仍用于未绑定 Chat 的提醒和绑定目标的消失检测；绑定 Chat 的回合判定只看 `readChatTurn`。

### 审批与提问

- 每个周期，若 `actionablePromptIds` 非空或状态为 `blocked`/`waiting`，调 `pendingChatRequests`。每个新出现的 `itemId` 发一张卡；已发过的不重发（去重键 `chat:<sessionId>:<itemId>:<revision>`）。
- 审批卡：工具名、描述、命令详情（截断），按钮为 item 自带的选项（`allow`、`allowForSession`、`deny`），按钮文字用 item 的 `label`。
- 提问卡：每个问题一段，单选问题的每个选项一个按钮；点击即提交这一个问题的答案。一个 item 里有多个问题时，逐个提交会导致 revision 冲突，所以只有单个单选问题的 item 才给按钮；多问题、多选、需要自由文本的 item 只显示内容并提示“请到 Orca 里回答”。
- 按钮 value 带 `sessionId`、`itemId`、`revision`、选项 id、以及来源 `chatId` 校验所需字段。点击时先确认当前绑定仍是这个 Chat（与终端按键的复检规则相同），再调 `respondApproval`/`respondQuestion`。结果 `conflict`（revision 过期或已在别处处理）回 toast“这个请求已经处理过了”。成功后把卡片更新为“已允许 / 已拒绝 / 已回答：<选项>”，按钮去掉。
- item 不再出现在 `pendingChatRequests` 里时，把它的卡片更新为“已在别处处理”。
- 卡片 value 的选项 id 在 `channel.ts` 用 zod 校验格式（长度上限、字符集），服务端再与 `pendingChatRequests` 返回的选项比对，不在其中就拒绝。

### 取消与忙时处置

- 新命令 `/cancel`：绑定目标是 Chat 时调 `cancelChat`；是终端时发 Esc（与 interrupt 的第一步相同）。回复卡在回合进行中加一个“取消”按钮，作用相同。
- 忙时处置对 Chat 的含义：`queue` 用本进程的队列（与终端一致）；`steer` 直接 `sendChat`（Orca 的行为由 T0 确认后写进帮助文案）；`interrupt` 先 `cancelChat`，等到 `working` 为假（最多 3 个周期）再发，否则入队并提示，与终端一致。

### 选择、启动、关闭、历史

- 第二层选择卡把该 workspace 的 Chat 会话列在终端后面，标“Chat”。只显示快照里的 Chat 行（运行中或刚结束的会话）；已关闭的会话不列出。
- “启动 agent”在选完 CLI 后再选形态：“终端”或“Chat”。Chat 走 `launchChat`，成功后自动绑定。`agent installed` 列出的 agent 是否都支持 Chat 由 Orca 决定；`agent launch` 的回执里 `outcome.kind` 不是 `structured` 时，按终端处理并告诉用户“该 agent 不支持 Chat，已以终端形态启动”。
- `/close` 对 Chat 调 `closeChat`，与终端一样解除绑定、清队列。
- `/history` 对 Chat 用 `readChatHistory` 分页，没有 100 条上限；`chatAvailable()` 为假时回退 CLI 的 `agent read`。
- 未绑定 Chat 回合结束或进入 `blocked`/`waiting` 时，发与终端相同的短卡，带“切到这个会话”。
- `/overview` 增加 Chat 接口是否可用一行。

### 会话消失

绑定的 Chat 从快照里消失（被关闭或 `orcad` 重启），按终端“agent 离开”的规则处理：回复卡封口、审批和提问卡过期、清队列、回选择卡。`orcad` 重启后会话能否通过 `agentSession.ensure` 恢复不在本期范围。

## 与终端形态的差别（写进用户文档）

| 能力 | 终端形态 | Chat 形态 |
| --- | --- | --- |
| 回复卡 | 终端画面尾部 | 助手文本和工具调用 |
| 权限审批 | 画面加按键 | 允许 / 本会话允许 / 拒绝按钮 |
| 提问 | 画面加按键 | 单个单选问题有选项按钮，其他去 Orca 回答 |
| 取消 | Esc，效果取决于 CLI | 协议级取消 |
| 历史 | 最近 100 条 | 可一直往前翻 |
| 依赖 | 只用 CLI | 还依赖无文档 RPC，Orca 升级可能导致 Chat 降为只读 |

## 验收对照

| ID | 行为 | 任务 | 检查与预期 |
| --- | --- | --- | --- |
| C0 | 未验证项实测 | T0 | 见 T0 |
| C1 | RPC 客户端与 Chat 读写 | T1 | `test/orca-rpc.test.ts`：对本地临时 Unix socket 服务器，一行请求一行响应，`authToken` 不出现在任何错误和日志里；指纹对录制的样例请求与 Orca 源码算法一致；`test/orca.test.ts`：录制的 `history`、`currentRequests` 夹具投影成预期的 `ChatItem`；能力探测三种结果 |
| C2 | 状态迁移 | T2 | 版本 2 的状态文件（含绑定和队列）加载后成为版本 3，终端绑定和队列原样可用；版本 1 仍被拒 |
| C3 | 选中 Chat 并对话 | T2 | session 测试：选中 Chat → 发文本 → `sendChat`；回合开始开回复卡、结束发提醒并推进队列；`interrupted` 标为已取消；终端形态全部原有测试通过 |
| C4 | 审批与提问 | T3 | 出现审批 item → 卡片按钮与 item 选项一致；点击前复检绑定；`conflict` 回 toast；item 消失后卡片过期；白名单外或不在当前选项里的 id 被拒；多问题 item 不给按钮 |
| C5 | 取消与忙时处置 | T3 | `/cancel` 与回复卡按钮调 `cancelChat`；interrupt 先取消再发，取消未生效入队 |
| C6 | 启动、关闭、历史、提醒、降级 | T4 | 启动 Chat 并自动绑定；不支持 Chat 的 agent 回退终端并提示；`/close` 关闭；`/history` 分页；未绑定 Chat 的提醒卡可切换；`chatAvailable()` 为假时写操作给出固定提示 |
| C7 | 真实流程 | T3、T4 | `/tmp` 下的驱动脚本对测试项目里的 Chat Claude：发消息看回复卡与提醒；`setOption permissionMode=ask` 后触发审批并点允许；AskUserQuestion 单选作答；`sleep 120` 时取消；最后关闭会话 |

## 执行

一次做一个任务：实现 → 类型检查和对应测试 → 看 diff → 提交 → 更新本文件。实现交给 GLM-5.4（opencode），主 agent 验收和提交；智谱额度用尽时改用用户指定的其他 agent。

重负载命令前缀 `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -p CPUQuota=400% --`。测试项目 worktree id `99c60c7b-83e5-44e5-970e-3d3714e59d93::/tmp/orca-feishu-spike/repo`。CLI 是 `~/.orca/cli/bin/orca-ide`。真实冒烟里创建的 Chat 会话用完要 `agentSession.close`，终端要关掉。不要读取或输出 `authToken` 的值。

### T0：补齐未验证项

Status: pending
Acceptance: C0
Targets: 不改仓库。脚本放 `/tmp/orca-chat-t0/`，可复用 `/tmp/orca-chat-probe/`。

- [ ] Chat 里是否出现 `waiting`（AskUserQuestion 时的 state）。
- [ ] Claude 正在工作时直接 `send`（不带 `delivery`、以及带 `delivery: "queue-if-active"`）分别发生什么。
- [ ] `expectedRuntimeFence` 的取值来源（`history` 返回的 `fence`？），传错值时的错误。
- [ ] `respondToApproval` 用过期 revision、对已处理的 item 再应答时的错误码；对不存在的 sessionId 调 `history` 的错误码（能力探测用）；`unknown_method` 的形状。
- [ ] `history` 与 `currentRequests` 的完整输出，录成 T1 的夹具（去掉家目录路径和 token）。
- [ ] `agent installed` 里哪些 agent 能以 Chat 启动（至少试 claude、codex）。

Evidence:

### T1：RPC 客户端与 Chat 读写

Status: pending
Depends on: T0
Acceptance: C1
Targets: `server/orca-rpc.ts`（新）、`server/orca.ts`、`server/contracts.ts`（新类型；`TargetSummary`、`StatusChange` 的改动放到 T2，避免本任务牵动 session）、`server/log.ts`、`test/orca-rpc.test.ts`（新）、`test/orca.test.ts`、`test/fixtures/orca/`

Evidence:

### T2：目标联合、状态迁移、Chat 的选择与对话

Status: pending
Depends on: T1
Acceptance: C2、C3
Targets: `server/contracts.ts`、`server/store.ts`、`server/session.ts`、`server/live-replies.ts`、`server/notifications.ts`、`server/cards.ts`、`server/channel.ts`、`server/orca.ts`（快照里的 Chat 行和事件）、对应测试

Evidence:

### T3：审批、提问、取消

Status: pending
Depends on: T2
Acceptance: C4、C5、C7（对话、审批、提问、取消部分）
Targets: `server/session.ts`、`server/live-replies.ts`、`server/cards.ts`、`server/channel.ts`、`server/contracts.ts`、对应测试

Evidence:

### T4：启动、关闭、历史、提醒、降级

Status: pending
Depends on: T3
Acceptance: C6、C7（启动与关闭部分）
Targets: `server/session.ts`、`server/history.ts`、`server/cards.ts`、`server/notifications.ts`、`server/channel.ts`、`server/contracts.ts`、对应测试

Evidence:

### T5：文档

Status: pending
Depends on: T4
Targets: `README.md`、`docs/zh-CN/README.md`、`docs/en/*.md`、`docs/zh-CN/*.md`、`AGENTS.md`

- [ ] 功能、命令（`/cancel`）、卡片、两种形态的差别表、Chat 依赖无文档接口的说明。`AGENTS.md` 补上 RPC 客户端的位置和“不要记录 authToken”。

Evidence:

## 最终验收

用户用手机飞书：选一个 Chat 会话发消息，看到回复卡和提醒；在 `ask` 权限模式下点一次允许；回答一个单选提问；取消一个长回合；启动一个新 Chat 并关闭它。终端形态抽查一轮发消息和按键。

## 进度与交接

设计初稿完成，待两位外部审阅。
