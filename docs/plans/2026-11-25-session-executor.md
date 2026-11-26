# 会话状态串行化重构：设计与实施计划

Plan readiness: exploration draft（2026-11-25）。设计待两位外部审阅；审阅意见并入后改为 ready。

## 为什么重构

Chat 支持（`docs/plans/2026-11-25-chat-support.md`）经过四轮代码审阅，每轮都在补“await 期间状态被别的入口改了”的窗口，每补一个又翻出新的。根因（并发地图见文末“现状”）：

- 飞书消息回调不被 SDK 等待（`channel.ts:247-256`），每条 `handleText` 并发进入 session；卡片回调、2 秒一次的轮询（`onPoll`、`onChange`）、启动核对、出队、关闭、切换、按钮、打断等待，都是各自独立的异步流程。
- 它们读写同一份状态：`state.binding`、`queue`、`inFlight`、`deliveries`、`generation`、`switching`、`sending`、`flushing`、`closingChats`、`chatWrites`，以及 live-replies 每个分支的忙闲、基线、`sentAt`、回复卡、请求卡与 token。
- 这些流程中间夹着 30–60 秒的 RPC/CLI 和写盘 await。await 之后依赖 await 之前读到的状态，就是一个窗口。现在靠十几种局部机制（`saveChain`、`serializeChatWrite`、`sending`、`flushing`、`closingChats`、`switching`、`keyWrite`、`reading`、代次复查、`valid(v)`）分别挡，它们键空间不同、覆盖范围互有缺口。
- 终端路径有同类窗口，而且更宽（直发不进任何写链、`/close` 不设关闭状态、`getTerminalFresh` 会在 await 中同步触发整轮轮询回调）。

用户决定（2026-11-25）：先重构，经审阅通过后再发布 0.4.0。

## 目标与范围

把所有会修改会话状态的逻辑收进一个串行执行器，使“await 期间状态被别处修改”这一类问题在结构上不存在。终端与 Chat 两种形态一起纳入。飞书侧交互、卡片样式、命令、文案、持久状态格式（版本 3）不变；对外行为只在修正竞态的地方变化。

不在范围：新功能；`orca.ts`、`orca-rpc.ts` 的协议细节（只调整它们向上层报事件的方式）；`/shell`（已独立，不改）。

Authorization：设计阶段。实现要等审阅通过、用户确认。

## 设计

### 核心规则

1. **状态只在执行器里改。** 一个全局执行器（本项目只服务一个用户、一个私聊，流量低，全局串行足够，也最容易推理）。它按到达顺序一次处理一个事件。处理函数叫“步骤”。
2. **步骤里不等外部 I/O。** 步骤可以读写内存状态、可以 `await` 写盘（毫秒级，保证落盘顺序与内存一致），但不能 `await` RPC、CLI、飞书 HTTP。需要外部 I/O 时，步骤登记一个“效果”，由执行器在步骤结束后发起；I/O 完成后，结果作为新事件回到执行器排队。
3. **每个效果带一个标签。** 标签记录发起时的绑定代次、目标键、操作 id，以及与该操作相关的回合标识（如 interrupt 时的 `turnId`）。结果事件到达时，步骤先比较标签与当前状态，再决定怎么用这个结果。迟到、过期的结果只做与它自身相关、仍然安全的事（例如把发送结果记进 `deliveries`），不改别的。
4. **每个目标同时最多一个写效果、一个读效果。** 写效果是发送、取消、关闭、按键、审批/提问应答；读效果是读回合、读待处理请求、核对终端。目标的“写槽”占用期间，目标就是忙的。这一条替代现在的 `sending`、`flushing`、`closingChats`、`chatWrites`、`keyWrite`、`reading`。

这样，一个步骤在执行期间看到的状态就是全部真相，不存在“await 回来状态变了”；所有交错都表现为事件的到达顺序，测试可以逐个构造。

### 事件

```ts
type Event =
  | { kind: "text"; msg: IncomingText }                    // 飞书文本
  | { kind: "card"; evt: IncomingCardAction; reply: (r: CardResponse) => void }
  | { kind: "tick"; snapshot: Snapshot; changes: StatusChange[] }   // 一次成功的 CLI 轮询
  | { kind: "tickFailed" }
  | { kind: "effectDone"; tag: EffectTag; result: EffectResult }    // 某个效果完成
  | { kind: "startup" }
  | { kind: "shutdown" };
```

`orca.ts` 不再分别回调 `onPoll` 和 `onChange`，而是每次成功轮询投递一个 `tick`（带快照和变化列表），失败投递 `tickFailed`。修改类 CLI 调用之后的“立即轮询”保留，同样以 `tick` 事件投递，不再在调用者的 await 中同步触发回调。

### 效果

```ts
type Effect =
  | { kind: "send"; tag: EffectTag; target: Target; text: string }
  | { kind: "sendKey"; tag; target: TerminalTarget; key: TerminalKey }
  | { kind: "cancelChat"; tag; sessionId: string; turnId: string }
  | { kind: "respondChat"; tag; sessionId; itemId; revision; answer }
  | { kind: "close"; tag; target: Target }
  | { kind: "readChatTurn"; tag; sessionId: string }
  | { kind: "readChatRequests"; tag; sessionId: string }
  | { kind: "verifyTerminal"; tag; ref: TerminalRef }
  | { kind: "launch" | "createTerminal" | "createWorkspace" | "listTerminals"; tag; … }
  | { kind: "probeChat"; tag }
  | { kind: "feishuSend" | "feishuUpdateCard"; tag; … };
```

飞书发送与卡片更新也是效果，但它们不改会话状态，只回报 `messageId`（回复卡、请求卡需要它）。同一张卡的更新按卡串行（沿用 live-replies 现有的“每秒最多一次、只写最新内容”策略，作为效果层的合并规则）。

### 每个目标的状态

```ts
interface TargetState {
  key: string;                       // targetKey
  view: "unknown" | TargetView;      // Chat：最近一次读回合的结果；终端：最近一次快照行
  writeSlot: EffectTag | null;       // 正在进行的写效果
  readSlot: EffectTag | null;        // 正在进行的读效果
  phase:
    | { kind: "idle" }
    | { kind: "sent"; baseline: TurnBaseline; polls: number }      // 已发出、未观察到回合开始
    | { kind: "interrupting"; turnId: string; message: QueuedMessage; polls: number }
    | { kind: "closing" };
  turn: TurnCard | null;             // 当前回合的回复卡（含取消 token）
  requests: Map<string, RequestCard>; // Chat 审批/提问卡，或终端的需要处理卡
  readFailures: number;              // 连续读失败计数，提示一次
}
```

只为“当前绑定的目标”保留完整 `TargetState`；切换时丢弃旧目标的状态（旧卡置为过期），新目标从 `view: "unknown"` 开始。未绑定目标的提醒仍只靠快照差分，与现在一致。

**忙** = `view === "unknown"` 或 `writeSlot !== null` 或 `phase.kind !== "idle"` 或 `view` 显示正在运行/等待处理。忙时收到的文字按 `sendBehavior` 处理：queue 入队；steer 只在 `view` 已知、没有写槽、不在关闭时直接发，否则入队；interrupt 进入 `interrupting`。

**推进队列**：每个步骤结束前检查一次：绑定目标不忙、队列非空、可用性允许，就取队首发出（登记写效果、把它记为在途并落盘）。不再有单独的 `pumpQueue`、`flushQueue`、`onTurnSettled` 触发。

### 关键流程

- **收到文字**：步骤里完成去重、命令解析、忙闲判断、入队或登记发送效果、写盘，然后结束。飞书回复“已受理/已排队/未发送”作为效果发出。
- **发送完成**：比较标签。结果是 ok：`phase` 进入 `sent`（基线取发送前记下的回合标识，而不是完成时的）；结果确定没送达：消息按现有规则放回队首或报告；`unknown`：报告不确定，不重发。无论标签是否过期，都把结果记进 `deliveries`；只有标签仍是当前绑定时才改 `phase`。
- **读回合完成**（Chat）：标签过期就丢弃。否则：`view` 为 `unknown` 时只作基线（已结束回合计入已结束集合）；之后按 chat-support 计划的回合规则开卡、收尾、发提醒；`sent` 阶段看到新回合或 `working` 就回到 `idle`；`interrupting` 阶段看到记下的 `turnId` 已结束且没有其他回合在运行，就发出那条消息，若已有别的回合在运行，消息入队并提示“打断没有生效”。
- **tick**：更新快照；当前绑定是终端时更新它的 `view`；Chat 若可用且读槽空闲，登记一次 `readChatTurn`；有待处理请求或有未结算的请求卡时，读槽空闲后再登记 `readChatRequests`；`sent`/`interrupting` 的周期计数只在 `tick` 上加（`tickFailed` 不计数）；未绑定目标的变化照现在的规则发提醒。
- **/close**：步骤里确定目标；若写槽被占，回复“正在发送，稍后再关”；否则 `phase` 置 `closing`、登记关闭效果。`closing` 期间所有发送入口都拒绝或入队（与现在一致），关闭完成后按标签处理：仍是当前绑定就解绑、丢弃队列；已切走就只报告。
- **切换**：卡片回调同步进入执行器：步骤里递增代次、丢弃旧目标状态、登记核对效果（终端 `verifyTerminal`，Chat `readChatTurn`），回调立刻回 toast。核对完成时若标签仍是当前，就绑定，`view` 用核对结果作基线；否则丢弃。核对进行中目标为 `unknown`，因此是忙的。
- **启动**：`startup` 事件在任何 I/O 之前把磁盘上的绑定装成 `unknown`，登记可用性探测与核对。核对完成前一切按忙处理；完成后按结果绑定或解绑。启动时发现的在途记录照现在报告“可能已发出”并丢弃。
- **审批、提问、取消、按键**：卡片回调进入执行器，步骤里校验 token 与当前绑定、检查写槽，登记应答效果，同步回 toast（“已提交”或拒绝原因）；应答完成后更新卡片。取消效果带回复卡记下的 `turnId`。

### 卡片回调的 3 秒期限

卡片事件的步骤不做外部 I/O，只有写盘，因此能在期限内给出结果。执行器若因排在前面的事件而延迟，回调仍受 `channel.ts` 的 2.5 秒竞速保护（返回 loading）；为了让 toast 不丢，步骤把结果通过 `reply` 回调交给 channel，若已超时，则把同一结果作为一条文字消息发出。

### 持久化

写盘仍是“内存状态快照 + 临时文件 + rename”，但只在步骤里调用，并在步骤内 await 完成。因此落盘顺序与状态变化顺序一致，不再需要 `saveChain` 之外的协调。状态文件格式（版本 3）不变。

### 库的选择

执行器本身只是一个“事件队列 + 逐个处理”的循环，Node 标准库就够（约几十行）；`p-queue` 等并发队列库解决的是并发度控制，这里并发度固定为 1，没有收益。考虑过 XState：本项目的状态主要是数据（队列、映射、卡片），不是少量有限状态，用 XState 建模不会省掉领域逻辑，反而要把每个步骤翻译成它的 action/guard 体系，故不采用。效果的执行沿用现有 `orca.ts`、`orca-rpc.ts`、`channel.ts`。

### 删除的机制

`sending`、`flushing`、`closingChats`、`chatWrites`/`serializeChatWrite`、`keyWrite`、`switching` 标志、live-replies 的 `reading`、`valid(v)`/`version`、`pumpQueue`、`flushQueue`/`flushQueueOnce` 的复查、`onTurnSettled`/`onChatGone`/`onAgentLeft` 回调、`startupState` 重试循环、各处“await 之后再查 `isCurrentScope`”。它们的职责由执行器、写槽/读槽、效果标签承担。

## 模块划分

- `server/executor.ts`（新）：事件队列、步骤调度、效果派发与结果回投、标签。不含领域逻辑。
- `server/state.ts`（新）：内存状态类型与纯函数（忙闲、推进队列的判断、回合规则），可直接单测。
- `server/session.ts`：变成“各事件的步骤函数”，删去并发控制代码。
- `server/live-replies.ts`：回合判定与卡片内容的生成保留为纯函数；卡片写入改为效果。
- `server/notifications.ts`：并入 `tick` 步骤，或只保留未绑定提醒的纯函数。
- `server/orca.ts`：改为投递 `tick`/`tickFailed`，修改类调用之后的立即轮询也走投递；其余接口不变。
- `index.server.ts`：装配执行器，把 channel 的消息与卡片回调接到执行器。

## 验收

### 回归用例

四轮审阅报告的每个竞态都改写成“事件到达顺序”的单元测试，在新架构下确定性地复现并断言正确行为。至少包括：

| 场景 | 预期 |
| --- | --- |
| 选中已结束的空闲 Chat | 不发旧回合的卡和提醒 |
| 绑定后第一次读取前发消息，新回合在读取前完成 | 消息入队（状态未知）；读到基线后发出，回复卡与提醒属于新回合 |
| 切回正在运行或等待审批的 Chat | 排队与手发都不进入当前回合 |
| 启动核对进行中收到文字、轮询成功 | 按忙处理，入队 |
| 启动核对读到空闲，其间桌面开启新回合 | 以较新的观察为准，不把队首发进新回合 |
| 启动核对的结果迟到，绑定已切到 B | 结果丢弃，不影响 B |
| 启动时 Chat 一直读不到状态 | 连续 3 个成功轮询后提示一次，不随重试清零 |
| 出队写盘期间切走再切回、或会话变忙 | 不发送，放回队首 |
| 排队写盘期间 `/close` 或切换 | 消息不留在旧会话队列，回复“未发送” |
| 第一条在途时第二条进队列、写盘期间切换 | 已送达的消息不被报成“未发送” |
| `/close` 期间发文字（queue、steer、interrupt） | 不发送；关闭后会话不被拉起 |
| 在 A 上 `/close`，期间切到 B | 关闭 A，不动 B |
| steer 下第一条在途、第二条并发、再 `/close` | 同上 |
| interrupt：取消 A 后已开始 B，或两轮之间 `working` 为真 | 入队并提示，不并入 B |
| interrupt：受理时是 A，执行时已是 B | 不取消 B，入队并提示 |
| 审批卡发卡途中切换、或倒序响应 | 不发错会话，不把仍待处理的卡置为过期 |
| 旧运行时的错误迟到 | 不把新运行时锁成只读 |
| 终端：`/close` 期间发文字、按键与直发交错、切换期间的迟到结果 | 与 Chat 同样的规则 |

### 其余

- 现有测试中与行为相关的部分迁移为事件序列测试；只验证旧并发机制的测试删除。
- 真实冒烟：chat-support 计划里第一至第四轮的冒烟场景全部复跑，外加终端形态的发消息、按键、切换、`/close`。

## 执行

| 任务 | 内容 | 验收 |
| --- | --- | --- |
| R1 | `executor.ts`、`state.ts`、事件与效果类型；`orca.ts` 改为投递 `tick`；执行器的单元测试（顺序、写盘顺序、效果结果回投、标签过期） | 类型检查、新测试通过；旧代码暂不接入 |
| R2 | Chat 路径迁到步骤函数：文字、发送结果、读回合、请求卡、取消、interrupt、`/close`、切换、启动 | 上表中 Chat 的回归用例全部通过；Chat 冒烟 |
| R3 | 终端路径与其余卡片动作迁移；删除旧并发机制 | 上表中终端用例与全部现有行为测试通过；终端冒烟 |
| R4 | 两位外部审阅者审代码，修复，复跑冒烟；更新 `AGENTS.md` 的架构一节与用户文档（如有行为变化） | 审阅无阻断项 |

每个任务由 opencode 上的实现 agent 完成，主 agent 验收、提交并发 `/compact`。R2、R3 都会大量改动 `session.ts`，按顺序做，不并行。

## 现状（并发地图摘要）

2026-11-25 对 `4e5b466` 的只读调研（sonnet 子 agent）：

- 入口：飞书消息（并发、不被等待）、卡片回调（同一聊天串行、最多 2.5 秒）、`onPoll`（依次调 `startup`、`liveReplies.poll`、`pumpQueue`）、`onChange`、`flushQueue`（由 `onTurnSettled`/`startup`/`pumpQueue` 触发）、`onChatGone`、`onAgentLeft`、`startup` 重试、切换类后台任务、`close`。
- `pollOnce` 会被 `getTerminalFresh`、`send`、`sendKey` 等调用，在调用者的 await 中途重入 `onPoll`/`onChange`。
- 现有串行机制的键空间不一致（`sending` 用 `chat:<id>`，`chatWrites` 用 `<id>`），`/queue clear`、`dropQueue`、`loseBinding`、`respondChat*` 不取任何锁。
- 超时：CLI 读 15 秒、写 60 秒；RPC 30 秒；飞书 HTTP 20 秒；写卡 15 秒；关闭宽限 10 秒。
