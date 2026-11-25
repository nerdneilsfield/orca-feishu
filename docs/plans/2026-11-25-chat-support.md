# 支持 Orca Chat 形态：设计与实施计划

Plan readiness: ready（第二版，2026-11-25）。第一版（`061efe4`）经两位外部审阅，问题已并入，见文末“审阅处理”。T0 的实测结果可能修正个别细节，修正后写进 T0 的 Evidence 和对应章节再开工 T1。

## 目标与范围

在现有终端形态之外，支持 Orca 的 Chat 形态（Orca 托管的结构化 agent 会话）。飞书里能：在选择卡上看到并选中 Chat；发消息；看回复卡（助手文本和工具调用）；在审批卡上点 Orca 给的选项；在提问卡上点选项；在回复卡上取消当前回合；看历史；启动新 Chat；关闭 Chat；未绑定的 Chat 完成或需要处理时收到提醒并一键切过去。终端形态的现有行为不变，包括不新增会拦截文字的命令。

用户的决定（2026-11-25）：两种形态都支持；Chat 走“CLI + 直连 `orcad` Unix socket 的 `agentSession.*` RPC”，接受协议无文档、随 Orca 版本变化的风险。

不做：改权限模式；多问题、多选、自由文本的提问作答（提示去 Orca 回答）；流式订阅；其他 host 上的会话；直连创建会话（启动用 CLI）；改名。

Authorization：implementation。

## 事实依据

- 调研报告 `/tmp/orca-chat-research.md`（本机 Orca 1.4.268 实测），探测脚本 `/tmp/orca-chat-probe/`。
- 两位审阅者对 Orca 源码（检出 1.4.214）的核对，本计划引用的源码位置均来自审阅意见，T0 在 1.4.268 上复核。

### RPC 传输

- 元数据文件 `<userData>/orca-runtime.json`：`transports[kind=unix].endpoint`、`authToken`、`runtimeId`、`pid`。`<userData>` 取 `ORCA_USER_DATA_PATH`，未设置时取 `~/.orca`：本项目默认使用的 CLI `~/.orca/cli/bin/orca-ide` 就是一个把 `ORCA_USER_DATA_PATH` 设为 `~/.orca` 的包装脚本，两者保持一致。新增可选环境变量 `ORCA_USER_DATA_PATH` 覆盖它。
- 每个请求开一个连接，写一行 `{id, authToken, method, params}`。服务端对慢请求每 10 秒写一行 `{"_keepalive":true}`（`orca/src/main/runtime/rpc/transports/unix-socket-transport.ts:200-210`），客户端要循环读行、跳过心跳、只接受 `id` 相同的那一行作为响应，然后关闭。提前断开会让服务端中止请求。
- 方法不存在的错误码是 `method_not_found`（`orca/src/main/runtime/rpc/dispatch/rpc-request-admission-prologue.ts:50-54`）。
- 不支持流式订阅，只能轮询。

### 写操作

- `send`、`cancel`、`respondToApproval`、`respondToQuestion` 带 `envelope: { sessionId, clientOperationId, expectedRuntimeFence, payloadFingerprint }`。`clientOperationId` 为 `<毫秒时间戳>-<32 位 hex>`；`payloadFingerprint` 为 `{method, sessionId, fields}` 递归排序键、丢弃 undefined 后的 JSON 的 sha256；审批与提问的 method 写成 `agentSession.respondTo:approval`、`agentSession.respondTo:question`。`expectedRuntimeFence` 在服务端被忽略（审阅者引 `agent-session-mutation-envelope.ts:66`），只需是正整数，不能用来防旧卡。
- **`close` 不带 envelope**，参数严格为 `{ sessionId }`（`structured-agent-session-close-method.ts:19-23`）。
- 结果有两层：外层 RPC 的 `ok`，以及外层成功时 `result` 里的 `{ ok: false, refusal: { code, details, message } }`（`structured-agent-session-mutation-admission.ts:88-99,218-226`）。已知拒绝码：`agent_session_operation_conflict`（`details.reason: "fingerprintMismatch"` 表示指纹算法不匹配）、`agent_session_item_revision_stale`、`agent_session_already_resolved`、`agent_session_identity_required`（`details.reason: "recordMissing"`，会话不存在）。取消成功时 `result` 带 `cancelled`。
- `cancel` 接受可选 `turnId`，只取消该回合（`structured-agent-session-params.ts:133-137`），`turnId` 进指纹的 fields。
- `send` 在写入 journal 后就返回，`submission.dispatchState` 可能还是 `pending`（`structured-agent-session-send-compatibility.ts:36-45`），返回不代表回合已开始。

### 读操作

- `history({ sessionId, direction: "tail", limit })`：默认 `limit` 40，上限 200。返回 `working`、`queuedMessages`、`actionablePromptIds`、`latestTurn`、`items[]`。`latestTurn` 形如 `{ itemId, observedAt, turn: { turnId, state, … } }`（`agent-session-wire.ts:43-50`），`/clear` 后为 null。条目有 `itemId` 和 `revision`；子 agent 的条目带 `agentId`。
- `currentRequests({ sessionId, version, cursor })`：把待处理请求的 JSON 按 24K UTF-16 单元分片。先用随机 uuid 取 `marker.version`，再带它循环读到 `nextCursor === null` 并拼接；中途列表变化会返回 `restart: true` 和新 `marker`，要用新 version 从头读（`agent-session-current-requests.ts:26,65-83`）。
- 审批 item：`body.kind:"approval"`、`toolName`、`description`、`detail`、`options:[{id, label, intent}]`、`revision`。提问 item：`body.kind:"question"`、`questions[{id, question, multiSelect, options[{id, label}]}]`，应答 `answers:[{questionId, optionIds}]`。
- `agentSession.availability`（`structured-agent-session-params.ts:245`）是无副作用的可用性查询；`history` 会拉起 structured session host，不适合当探测用。T0 确认 1.4.268 上 `availability` 的形状。

### CLI

- `agent launch --agent=<id> --surface chat --worktree=id:<id> --json` 返回 `outcome.kind:"structured"`、`outcome.sessionId`。请求的 agent 不支持 Chat 时可能报 `agent_launch_surface_unavailable`（`agent-launch-mode.ts:285`）。不带 `--prompt` 能否启动空 Chat 由 T0 确认。
- `worktree ps --json` 的 Chat 行：`address:"orca_session_id:<id>"`、`orcaSessionId`、`state`、`agentType`、`conversationName`、`lastAssistantMessage`，运行中有 `structuredHostOwned:true`。隐藏 workspace 或 Chat 标签也会让行消失，所以行消失不等于会话关闭。
- `agent read <id> --json` 在 RPC 不可用时用来读文本历史。

## 设计

### 目标类型与持久状态

```ts
type Target =
  | { kind: "terminal"; worktreeId: string; paneKey: string; handle: string }
  | { kind: "chat"; worktreeId: string; sessionId: string };
```

`targetKey(t)`：终端是 `paneKey`，Chat 是 `chat:<sessionId>`。队列、在途记录、状态事件、提醒去重用这个键。飞书消息的投递去重（`deliveries`）仍以飞书 `messageId` 为键，不变。

`PersistedState.version` 升到 3。迁移：用版本 2 的 schema 读入（`inFlight` 缺失默认为 `{}`；`binding` 和 `binding.target` 可以为 null），非空的 `binding.target` 补上 `kind: "terminal"`，其余原样保留，`version` 改为 3。`emptyState()`、`trimState()` 和 schema 里写死的版本号都改成 3。版本 1 仍拒绝。

### RPC 客户端

新增 `server/orca-rpc.ts`，只做传输：每次调用读一次元数据文件（`orcad` 重启后 endpoint、token、`runtimeId` 会变），连接，写请求，按上文规则读响应，带超时。写操作生成 `clientOperationId` 和指纹（`node:crypto`）。返回 `{ ok: true, result } | { ok: false, code, message, kind }`，其中 `kind` 区分 `unreachable`（读不到元数据、连接失败、超时）、`incompatible`（`method_not_found`、`invalid_argument`、鉴权失败）、`error`（其他服务端错误）。

`authToken` 只存在于这个文件的局部变量里：

- 读元数据时 `JSON.parse` 失败、文件缺字段，一律抛固定文案“Orca 运行时元数据不可读”，不带原始异常，也不作为 `cause` 传出。
- 错误信息只包含服务端返回的 `code` 和截断后的 `message`，不包含请求体、文件内容、socket 原始错误。
- `server/log.ts` 的脱敏正则加上 `authToken`、`auth_token`。
- 返回给上层的 `detail` 也遵守以上规则：上层会把 `detail` 原样发到飞书私聊，那一路不经过日志脱敏。

### 适配层

`server/orca.ts` 扩展：

- 快照保留 Chat 行（`address` 以 `orca_session_id:` 开头，或 `structuredHostOwned: true`），`WorkspaceSummary` 增加 `chats: ChatSummary[]`。`StatusChange` 的 `key` 用 `targetKey`，`previous`/`next` 为 `TargetSummary`。
- Chat 方法见下。终端方法不变。

```ts
interface ChatSummary {
  sessionId: string; worktreeId: string; agent: string | null;
  title: string;                       // conversationName，没有就用 agentType
  state: AgentState; stateStartedAt: number | null;
  lastAssistantMessage: string | null;
}

interface ChatTurnView {
  working: boolean;
  actionablePromptIds: string[];
  turn: { turnId: string; state: string } | null;   // latestTurn.turn；/clear 后为 null
  /** 本回合的根条目（去掉带 agentId 的子 agent 条目），同一 itemId 只留最高 revision，按出现顺序。 */
  items: ChatItem[];
}

type ChatItem =
  | { itemId: string; kind: "user" | "assistant"; text: string }
  | { itemId: string; kind: "tool"; name: string; input: string | null; status: string | null };

type ChatRequest =
  | { itemId: string; revision: number; kind: "approval"; toolName: string; description: string; detail: string;
      options: Array<{ id: string; label: string }> }
  | { itemId: string; revision: number; kind: "question";
      questions: Array<{ id: string; question: string; multiSelect: boolean; options: Array<{ id: string; label: string }> }> };

type ChatResult =
  | { ok: true }
  | { ok: false; reason: "not_connected" | "gone" | "stale" | "resolved" | "rejected" | "incompatible" | "unknown"; detail?: string };

interface OrcaPort {
  // ……现有终端方法……
  chatAvailability(): "available" | "unreachable" | "incompatible";
  /** history tail，limit 200，按上面的规则投影；会话不存在时返回 null。 */
  readChatTurn(sessionId: string): Promise<ChatTurnView | null>;
  readChatHistory(sessionId: string, before: string | null, limit: number): Promise<{ items: ChatItem[]; olderCursor: string | null }>;
  /** currentRequests 完整读取（分片拼接、restart 重读，最多重读 3 次）。 */
  pendingChatRequests(sessionId: string): Promise<ChatRequest[]>;
  sendChat(sessionId: string, text: string): Promise<SendResult>;
  cancelChat(sessionId: string, turnId: string): Promise<ChatResult & { cancelled?: boolean }>;
  respondApproval(sessionId: string, itemId: string, revision: number, optionId: string): Promise<ChatResult>;
  respondQuestion(sessionId: string, itemId: string, revision: number, questionId: string, optionId: string): Promise<ChatResult>;
  launchChat(worktreeId: string, agent: string):
    Promise<{ ok: true; target: { kind: "chat"; worktreeId: string; sessionId: string } } | { ok: false; reason: "unsupported" | "failed"; detail: string }>;
  closeChat(sessionId: string): Promise<ChatResult>;
}
```

结果映射：外层 RPC 失败按 `kind` 映射（`unreachable` → `not_connected`，`incompatible` → `incompatible`，其余 → `unknown`，超时也是 `unknown`）；外层成功但内层拒绝时：`fingerprintMismatch` → `incompatible`，`agent_session_item_revision_stale` → `stale`，`agent_session_already_resolved` → `resolved`，`recordMissing` → `gone`，其他拒绝 → `rejected`。`sendChat` 的 `SendResult` 同样只有能证明没生效的才是确定失败，`unknown` 不重发。

**可用性**：

- 启动时和之后每个成功的轮询周期，若当前不是 `available`，调一次 `agentSession.availability`（T0 确认后若不可用，改用对绑定会话的 `history`；没有绑定的 Chat 时不探测）。
- `unreachable` 是暂时的：下一个周期重探，恢复后自动变回 `available`。
- `incompatible`（`method_not_found`、指纹不匹配、我们的参数被 `invalid_argument` 拒绝）保持到元数据里的 `runtimeId` 变化（`orcad` 换了版本或重启）再重探，避免对不兼容的运行时反复试写。
- 不是 `available` 时，Chat 仍出现在选择卡上（数据来自 CLI 快照），可以选中、读 `/history`（回退 CLI 的 `agent read`）；发消息、审批、提问、取消、关闭回固定文案：`unreachable` 为“暂时连不上 Orca 的 Chat 接口，请稍后再试”，`incompatible` 为“当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作”。

### 回合与忙闲

绑定目标是 Chat 时，每个成功的轮询周期调一次 `readChatTurn`。规则写在 `server/live-replies.ts`，与终端分支并列：

- **已发出、未观察到**：`sendChat` 调用前记下当前 `turn?.turnId`（基线）和周期计数；之后第一次看到 `working` 为真、或 `turn.turnId` 与基线不同时清除。5 个成功周期仍没看到，就清除并记日志（与终端的兜底一致，防止永久忙）。确定没送达时撤销。
- **忙**：`working` 为真，或存在“已发出、未观察到”，或本进程正在对它发送（与终端共用同一终端/会话的发送串行化），或 `actionablePromptIds` 非空。
- **回合开始**：看到一个新的 `turn.turnId`，且它不是已结束的状态。开新回复卡。
- **回合结束**：当前跟踪的回合 `turn.state` 变成终态（`completed`、`interrupted`、`failed` 等，T0 列全），或者 `turn.turnId` 变成了另一个值。前一种用本回合最后一段助手文本作最终正文；后一种说明两次轮询之间旧回合已结束，若 `items` 里还能找到旧回合的助手文本就用，找不到就封口为“已结束，正文请看 /history”。`interrupted` 标为“已取消”。然后发完成提醒，在 `finally` 里推进队列。每个 `turnId` 只结束一次（内存里记已结束的 `turnId`，与提醒去重键 `chat:<sessionId>:<turnId>` 一起防重复）。
- `turn` 变成 null（`/clear`）不算回合结束：若有回复卡还开着，封口为“会话已清空”，不发完成提醒，不推进队列。
- **推进队列**：`!working && actionablePromptIds.length === 0 && 无“已发出、未观察到” && 未在发送`，在每个成功周期检查（与终端的节拍推进一致）。

回复卡显示本回合的助手文本（截到卡片上限）和最近 5 个工具调用的名称与状态，内容变化才更新，频率不超过每秒一次；回合进行中带一个“取消”按钮。

未绑定 Chat 的完成和需要处理提醒，按终端同样的方式从 CLI 快照的状态变化得出；两次快照之间完整跑完的短回合可能没有提醒，与终端一致，写进差别表。

### 审批与提问

- 只为绑定的 Chat 处理。每个成功周期，若 `actionablePromptIds` 非空，或内存里有未结算的审批/提问卡，就调 `pendingChatRequests`。
- 卡片在内存里跟踪（不持久化），键为 `itemId`，记录 `revision`、卡片 `messageId`、状态（open、settled、expired）。新出现的 `itemId` 发卡；同一 `itemId` 的 `revision` 变了，把旧卡置为过期并发新卡；open 的卡对应的 `itemId` 不在列表里了，置为“已在别处处理”。本进程点击成功的卡先置为 settled，不会被后续周期覆盖成“已在别处处理”。进程重启后内存清空，旧卡的点击会被拒绝（见下），待处理的请求在下一个周期重新发卡。
- 审批卡：工具名、描述、`detail`（截断），按钮为 item 的选项，文字用 `label`。
- 提问卡：只有“一个问题、单选”的 item 给选项按钮；其他只显示内容并提示“请到 Orca 里回答”。
- 按钮 value 不放会话、条目这些长字段：进程内为每张卡生成一个短 token，value 是 `{ action, o: <选项序号>, t: <token> }`，选项序号放在最前面，避免飞书 SDK 按 value 前 128 字符去重时把同一张卡的不同按钮当成同一次点击。token 在内存里映射到 `(sessionId, itemId, revision, 选项列表)`，未知 token 回 toast“卡片已过期，请看最新的卡”。来源校验用回调里的 `evt.chatId` 与当前绑定的 `chatId` 比较，与终端按键一致；绑定已不是这个 Chat 时拒绝。
- 结果：`resolved` 回“这个请求已经处理过了”；`stale` 回“请求已更新，请看最新的卡”；成功后卡片更新为“已允许 / 已拒绝 / 已回答：<选项>”。

### 取消与忙时处置

- 取消只通过回复卡上的“取消”按钮，不新增文字命令（终端里以 `/` 开头的未知文字仍按原样转发，行为不变）。按钮 value 用同样的短 token，映射到 `(sessionId, turnId)`；`cancelChat` 带这个 `turnId`，只取消这一回合。回合已结束时回“这一轮已经结束了”。
- 忙时处置对 Chat：`queue` 用本进程的队列；`steer` 直接 `sendChat`（行为由 T0 确认后写进帮助文案）；`interrupt` 先对当前回合 `cancelChat`，等这个 `turnId` 进入终态（最多 3 个成功周期）再发，没等到就入队并提示，与终端一致。

### 选择、启动、关闭、历史、状态

- 第一层选择卡和 `/overview` 的计数与状态包含 Chat（“2 个终端、1 个 Chat”）。第二层把 Chat 列在终端后面，标“Chat”。
- `cards.current`、`/status` 支持 Chat：显示 agent、标题、状态、可用性。
- “启动 agent”选完 CLI 后再选形态：“终端”或“Chat”。Chat 调 `launchChat`，成功后自动绑定。`unsupported` 时回“这个 agent 不支持 Chat，请选终端”，不自动回退。刚启动、快照里还没有这个会话时，不当作消失。
- `/close` 对 Chat 调 `closeChat`，成功后解除绑定、清队列。
- `/history` 对 Chat 用 `readChatHistory` 分页；不可用时回退 `agent read`。
- 未绑定 Chat 的提醒短卡带“切到这个会话”，点击时用快照和 `readChatTurn` 核对它还在。

### 会话是否还在

不以“快照里没有这一行”判定 Chat 消失（隐藏也会让行消失）。判定依据是 RPC：`readChatTurn` 返回 null（`recordMissing`）或写操作得到 `gone`。此时按“绑定丢失”处理：回复卡封口，审批/提问卡过期，清队列，解除绑定，回选择卡（Chat 没有 shell 可以留下，这一点与终端的“agent 离开”不同）。可用性不是 `available` 时不做判定，保留绑定。

启动时若绑定的是 Chat：可用时调 `readChatTurn` 核对，不存在就解绑；不可用时保留绑定，提示当前只读。

### 卡片动作

新增：`select_chat`（第二层选择）、`switch_chat`（提醒短卡）、`pick_surface`（启动时选形态）、`chat_option`（审批与提问按钮，`{o, t}`）、`chat_cancel`（回复卡取消，`{t}`）。全部在 `channel.ts` 用 zod 校验：token 为固定长度的十六进制，选项序号为小整数。

## 与终端形态的差别（写进用户文档）

| 能力 | 终端形态 | Chat 形态 |
| --- | --- | --- |
| 回复卡 | 终端画面尾部 | 助手文本和工具调用 |
| 权限审批 | 画面加按键 | Orca 给的选项按钮 |
| 提问 | 画面加按键 | 单个单选问题有选项按钮，其他去 Orca 回答 |
| 取消 | 忙时处置选 interrupt 时发 Esc | 回复卡上的“取消”按钮，只取消那一回合 |
| 历史 | 最近 100 条 | 可一直往前翻 |
| 依赖 | 只用 CLI | 还依赖无文档 RPC；Orca 升级可能导致 Chat 只读 |

## 验收对照

| ID | 行为 | 任务 | 检查与预期 |
| --- | --- | --- | --- |
| C0 | 未验证项实测 | T0 | 见 T0 |
| C1 | RPC 传输与 Chat 读写 | T1 | `test/orca-rpc.test.ts` 用本地临时 Unix socket 服务器：跳过心跳、按 id 匹配、超时为 unreachable；元数据损坏时错误和日志里不出现 token（用假 token 断言）；指纹对 T0 录制的样例与 Orca 算法一致；`close` 不带 envelope。`test/orca.test.ts`：录制夹具投影出预期的 `ChatTurnView`、`ChatRequest`；`currentRequests` 分片拼接与 restart 重读；内外两层结果映射成预期的 `ChatResult` |
| C2 | 状态迁移 | T2 | 版本 2 文件（含绑定与队列、缺 `inFlight`、`binding` 为 null、`target` 为 null 各一份）加载后为版本 3，保存再加载不变；版本 1 被拒 |
| C3 | 选中 Chat 并对话 | T2 | 选中 Chat → 发文本 → `sendChat`；发出后、下一次观察前再发一条进队列；回合开始开卡、结束发提醒并推进队列；两次轮询间 `turnId` 换了，旧回合也结束一次；`/clear` 不发提醒；终端原有测试全部通过 |
| C4 | 审批与提问 | T3 | 审批 item → 按钮与选项一致；点击成功后不被覆盖为“已在别处处理”；桌面处理后旧卡过期；revision 变化换卡；`stale`、`resolved` 各自的提示；未知 token 被拒；多问题 item 不给按钮 |
| C5 | 取消与忙时处置 | T3 | 取消按钮带回合；回合已换时不取消新回合；interrupt 取消后等原回合终态再发，没等到入队 |
| C6 | 启动、关闭、历史、提醒、可用性 | T4 | 启动 Chat 并绑定；`unsupported` 提示选终端；`/close`；`/history` 分页与回退；提醒卡切换；`unreachable` 恢复后自动可用；`incompatible` 在 `runtimeId` 不变时不重试写操作；隐藏导致的行消失不解绑 |
| C7 | 真实流程 | T3、T4 | `/tmp` 下的驱动脚本：T3 用 CLI 启动测试 Chat、结束时用 RPC 关闭，验证对话、审批（先 `setOption permissionMode=ask`）、单选提问、取消；T4 经 session 启动和关闭 |

## 执行

一次做一个任务：实现 → 类型检查和测试 → 看 diff → 提交 → 更新本文件。实现交给 opencode 上的 GLM-5.4（`bea798f4…`）或 DeepSeek-V4.1-Flash（`3fa566dc…`），主 agent 验收和提交；每个任务验收后给该 agent 发 `/compact`。任务说明写成 `/tmp/orca-feishu-chat/T<n>.md` 文件。

重负载命令前缀 `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -p CPUQuota=400% --`。测试项目 worktree id `99c60c7b-83e5-44e5-970e-3d3714e59d93::/tmp/orca-feishu-spike/repo`。CLI 是 `~/.orca/cli/bin/orca-ide`。冒烟里创建的 Chat 会话用完要 `agentSession.close`，终端要关掉。不读取或输出 `authToken` 的值。

### T0：补齐未验证项

Status: pending
Acceptance: C0
Targets: 不改仓库。脚本放 `/tmp/orca-chat-t0/`，可复用 `/tmp/orca-chat-probe/`（注意它跳过了心跳，但 `currentRequests` 只读了第一片）。

- [ ] `agentSession.availability` 在 1.4.268 上的参数与返回。
- [ ] `latestTurn.turn.state` 的全部取值；history 条目里是否带 `turnId`（用于找旧回合的正文）。
- [ ] 提问与审批等待时 `working`、`actionablePromptIds`、CLI 快照 `state` 的取值。
- [ ] 工作中直接 `send`（不带 `delivery`、带 `delivery: "queue-if-active"`）的行为。
- [ ] 带 `turnId` 的 `cancel`：对当前回合、对已结束回合的结果。
- [ ] 各拒绝码的真实形状：过期 revision、已处理 item、不存在的 sessionId、故意算错的指纹、`close` 误带 envelope。
- [ ] `agent launch --surface chat` 不带 `--prompt` 能否启动；对不支持 Chat 的 agent 的报错。
- [ ] 录制 T1 夹具：`history`、`currentRequests`（含一次多片，可用很长的 Bash 命令触发审批）、各写操作的成功与拒绝响应、`availability`。去掉家目录路径和 token。
- [ ] 结论写进 Evidence，并修正上文对应章节。

Evidence:

### T1：RPC 传输与 Chat 读写

Status: pending
Depends on: T0
Acceptance: C1
Targets: `server/orca-rpc.ts`（新）、`server/orca.ts`（新增 Chat 方法；快照与事件不动）、`server/contracts.ts`（新增 Chat 类型和 `OrcaPort` 方法；`Target`、`WorkspaceSummary.chats`、`StatusChange` 的改动放到 T2）、`server/log.ts`、`index.server.ts`（`ORCA_USER_DATA_PATH`）、`test/orca-rpc.test.ts`（新）、`test/orca.test.ts`、`test/fake-orca.ts`（为新方法补桩，保持类型检查通过）、`test/fixtures/orca/`

Evidence:

### T2：目标联合、状态迁移、Chat 的选择与对话

Status: pending
Depends on: T1
Acceptance: C2、C3
Targets: `server/contracts.ts`、`server/store.ts`、`server/session.ts`（含 `/status`、`/close`、`startup` 对 `Target` 的收窄；Chat 的 `/close`、`/history` 在本任务回“稍后支持”）、`server/live-replies.ts`、`server/notifications.ts`、`server/cards.ts`（选择卡两层、`current`、`overview`）、`server/channel.ts`（`select_chat`）、`server/history.ts`（对 `Target` 的收窄）、`server/orca.ts`（快照里的 Chat 行和事件）、对应测试

Evidence:

### T3：审批、提问、取消

Status: pending
Depends on: T2
Acceptance: C4、C5、C7（对话、审批、提问、取消）
Targets: `server/session.ts`、`server/live-replies.ts`、`server/cards.ts`、`server/channel.ts`（`chat_option`、`chat_cancel`）、`server/contracts.ts`、对应测试

Evidence:

### T4：启动、关闭、历史、提醒、可用性

Status: pending
Depends on: T3
Acceptance: C6、C7（启动与关闭）
Targets: `server/session.ts`、`server/history.ts`、`server/cards.ts`、`server/notifications.ts`、`server/channel.ts`（`pick_surface`、`switch_chat`）、`server/contracts.ts`、对应测试

Evidence:

### T5：文档

Status: pending
Depends on: T4
Targets: `README.md`、`docs/zh-CN/README.md`、`docs/en/*.md`、`docs/zh-CN/*.md`、`AGENTS.md`

- [ ] 功能、卡片、两种形态的差别表、`ORCA_USER_DATA_PATH`、Chat 依赖无文档接口的说明。`AGENTS.md` 补上 RPC 客户端的位置和“不要记录 authToken”。

Evidence:

## 最终验收

用户用手机飞书：选一个 Chat 发消息，看到回复卡和提醒；在 `ask` 权限模式下点一次允许；回答一个单选提问；取消一个长回合；启动一个新 Chat 并关闭它。终端形态抽查一轮发消息和按键。

## 审阅处理

第一版（`061efe4`）由 `bd9d7a9b…`（GPT-6.2）和 `5790b29c…`（Gemini 4）审阅，问题与处理：

- `close` 不接受 envelope；写操作的业务拒绝在 `result.refusal` 里 → “写操作”与结果映射。
- 方法不存在是 `method_not_found`；心跳行 → “RPC 传输”。
- `expectedRuntimeFence` 被忽略，不能防旧卡 → 改用 `turnId` 与内存 token。
- `history` 的 `latestTurn` 嵌套、增量读取的修订与删除 → 放弃 `after` 增量，每周期读 tail 并按 `itemId` 取最高 revision。
- `currentRequests` 分片与 restart → 完整读取规则。
- 发送后到观察前的空窗 → “已发出、未观察到”。
- 两次轮询间换回合、`/clear` 误报 → 回合结束规则与 null 处理。
- 旧卡取消新回合 → 取消带 `turnId`；不新增 `/cancel` 命令，避免改变终端行为。
- 桌面处理后旧卡不过期、自己点完被覆盖、去重持久化导致重启丢卡、value 前 128 字符碰撞 → “审批与提问”。
- 隐藏导致的行消失被当成关闭 → “会话是否还在”。
- 探测拉起 host、误判、不能恢复、数据目录 → “可用性”与 `ORCA_USER_DATA_PATH`。
- 元数据解析异常和 `detail` 带出 token → “RPC 客户端”。
- 迁移：`deliveries` 仍以 `messageId` 为键，旧 schema 的合法空值，`trimState` 写死版本 → “目标类型与持久状态”。
- T1、T2 无法通过类型检查，T3 冒烟依赖 T4 → 各任务 Targets 与 C7。
- 第一层选择卡、`/overview`、`/status`、启动核对漏了 Chat → 已补。
- 启动不支持 Chat 的 agent 时不自动回退 → 改为提示选终端。
- 删去：改名、按钮 value 里的 `chatId`、`after` 增量同步。

## 进度与交接

设计第二版完成。下一步 T0。
