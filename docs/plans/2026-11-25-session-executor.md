# 会话状态串行化重构：设计与实施计划

Plan readiness: ready（第二版，2026-11-25）。第一版（`e408b29`）经两位外部审阅，问题已并入，见文末“审阅处理”。

## 为什么重构

Chat 支持（`docs/plans/2026-11-25-chat-support.md`）经过四轮代码审阅，每轮都在补“await 期间状态被别的入口改了”的窗口，每补一个又翻出新的。根因：

- 飞书消息回调不被 SDK 等待（`channel.ts:247-256`），每条 `handleText` 并发进入 session；卡片回调、2 秒一次的轮询（`onPoll`、`onChange`）、启动核对、出队、关闭、切换、按钮、打断等待、`/shell` 后台任务，都是各自独立的异步流程。
- 它们读写同一份状态，中间夹着 30–60 秒的 RPC/CLI 和写盘 await，现在靠十几种局部机制（`saveChain`、`serializeChatWrite`、`sending`、`flushing`、`closingChats`、`switching`、`keyWrite`、`reading`、代次复查、`valid(v)`）分别挡，键空间不同、覆盖互有缺口。终端路径有同类且更宽的窗口。

还有一类竞态不在本进程里：我们读到“空闲”与消息到达 Orca 之间，桌面端可能已经开始新回合。本地串行挡不住它，要交给 Orca：Chat 的 `send` 带 `delivery: "queue-if-active"` 时，回合进行中的消息由 Orca 排到下一回合（T0 实测，`chat-support.md` 事实依据）。

用户决定（2026-11-25）：先重构，经审阅通过后再发布 0.4.0。

## 目标与范围

所有修改会话状态（内存与持久状态）的逻辑收进一个串行执行器，使“await 期间状态被别处修改”在结构上不存在；把能交给 Orca 的外部竞态交给 Orca。终端、Chat、`/shell`、选择卡一起纳入。飞书侧交互、卡片样式、命令与文案不变；持久状态仍是版本 3（只加一个可选字段，见“持久状态”）。对外行为只在修正竞态的地方变化，变化点列在“行为变化”。

不在范围：新功能；`orca-rpc.ts` 的协议细节。

Authorization：实现（用户 2026-11-25 决定先重构）。

## 设计

### 核心规则

1. **状态只在执行器里改。** 一个全局执行器（单用户、单私聊，流量低，全局串行最容易推理），按到达顺序一次处理一个事件。处理函数叫“步骤”。执行器循环逐个捕获步骤抛出的异常：记日志、继续处理下一个事件，不让一次失败停掉循环。
2. **步骤里不等外部 I/O。** 步骤只读写内存，并在持久状态确有变化时 `await` 一次写盘。需要 RPC、CLI、飞书 HTTP、shell 时登记“效果”，步骤结束后由执行器发起；I/O 完成（含抛错、超时）后，结果作为 `effectDone` 事件回到执行器。效果派发统一包在 try/catch 里，同步抛错与 Promise 拒绝都回投 `effectDone`，保证每个效果都有结果事件。
3. **每个效果带操作 id 和标签。** 标签记发起时的绑定代次、目标键、`runtimeId`（Chat RPC），以及相关回合标识。结果分两部分处理：
   - **结清本操作**：无论标签是否过期都做——按操作 id 释放它占的槽、清理它的在途记录、按结果把消息放回队首或报告、记 `deliveries`、把它发出的卡片（按返回的 `messageId`）置为过期或写终态。
   - **更新当前视图**：只有标签仍与当前绑定一致才做——更新忙闲、回合、回复卡等。
4. **每个目标（按 `targetKey`）同时最多一个写操作、一个读操作。** 槽按操作 id 占用与释放，与是否当前绑定无关。

### 两层状态

```ts
// 每个目标的操作状态：所有目标都有（有操作在进行时），切换不丢弃
interface TargetOps {
  key: string;
  writeSlot: OpId | null;            // 发送、取消、关闭、按键（终端）、审批/提问应答
  readSlot: OpId | null;             // 读回合/读请求（Chat）、核对终端
  closing: OpId | null;              // 正在关闭
  pendingKeys: TerminalKey[];        // 终端按键 FIFO：写槽空闲时逐个发出
}

// 当前绑定目标的视图状态：只有一个
interface BoundView {
  target: Target;
  generation: number;
  view: "unknown" | TargetView;      // Chat：最近一次读回合；终端：最近一次快照行
  sent: { opId: OpId; baseline: TurnBaseline; polls: number } | null;  // 已发出、未观察到回合开始
  interrupt: { turnId: string | null; polls: number } | null;           // 打断等待
  turn: TurnCard | null;             // 当前回合回复卡（含取消 token）
  requests: Map<string, RequestCard>;// Chat 审批/提问卡，或终端需要处理卡
  readFailures: number;
}
```

切换不丢弃 `TargetOps`：A 正在关闭或发送时切到 B 再切回 A，A 的写槽与 `closing` 仍在，新的发送与关闭都要等它。切换只替换 `BoundView`，而且是在核对成功之后（见“切换”）。

### 忙闲

- **Chat 忙** = `view === "unknown"` 或 写槽被占 或 `closing` 或 `sent` 或 `interrupt` 或 `view.working` 或 `view.actionablePromptIds` 非空。
- **终端忙** = `view === "unknown"` 或 写槽被占 或 `closing` 或 `sent` 或 `interrupt` 或 `view.state === "working"`。终端的 `waiting`/`blocked` 不算忙，与现在一致（此时带回车的发送会得到 `prompt_blocked`）。

### 发送方式

- **queue**（默认）：消息入持久队列。
- **steer**：Chat 已知且写槽空闲、不在关闭时直接发送，不带 `delivery`（Orca 并入当前回合）；写槽被占或状态未知时，以“steer 标记”入队（见“持久状态”），写槽一空就发，不等回合结束。终端 steer 同理（直接 `terminal send`）。
- **interrupt**：把消息放到队首（持久），然后对当前目标发起打断：Chat 是带受理时 `turnId` 的 `cancelChat`，终端是 Esc。消息之后按普通出队规则发出。这样打断失败、超时、切换、进程退出都不会丢消息，最多是“打断没有生效，已排队”。
- **出队发送**：Chat 带 `delivery: "queue-if-active"`，即使读到空闲后桌面开始了新回合，Orca 也把它排到下一回合，不并入；终端照旧 `terminal send`，发前核对（见下）。

### 关键流程

- **收到文字**：步骤完成去重（`deliveries` 以飞书 `messageId` 为键，不变）、命令解析、按上面的发送方式处理、写盘，登记回复飞书的效果。`closing` 期间手发一律拒绝（与现在一致），队列保留不出队。
- **推进队列**：每个步骤结束前检查一次当前绑定目标：不忙、队列非空、可用性允许，就取队首，**先把它移进在途记录并写盘，再登记发送效果**，同时设置 `sent`（基线取当时的回合标识）。steer 标记的队首只要求写槽空闲。
- **发送结果**（结清本操作）：ok → 删在途；确定没送达（`not_connected`、`incompatible`）→ 放回队首；`rejected`、`not_found` → 删在途并报告；`prompt_blocked`、`unknown` → 删在途、报告“可能已写入/不确定”、不重发。确定没送达时撤销 `sent`。放回队首后不会在同一步骤立刻重发：`not_connected`/`incompatible` 期间可用性不是 available，推进队列会跳过；可用性恢复由 `tick` 带来。
- **终端发送前核对**：终端的发送与出队效果是复合效果“核对终端（存在、有 agent 行、句柄刷新）→ 发送”，核对不通过就不发，结果事件说明原因。发送内部的立即轮询照旧，但 `sent` 已在派发时设好，所以轮询看到的 `done→done` 能被识别为本轮结束。
- **终端按键**：卡片点击进入步骤，校验 token、绑定，按键加入 `pendingKeys`；写槽空闲时取一个，发起复合效果“刷新终端 → 比对提示状态与 `stateStartedAt` → 发键 → 读画面”，比对不一致就不发并作废剩余按键。连按 ↓ ↓ Enter 依次执行，不被拒绝。
- **读（Chat）**：`tick` 时若可用、读槽空闲，登记 `readChatTurn`。它的结果事件里，若有待处理请求或有未结算的请求卡，紧接着登记 `readChatRequests`（同一读槽）。这样请求读取不会被回合读取挤掉。`view === "unknown"` 时第一次成功读取只作基线。
- **回合判定**：沿用 chat-support 与终端现有规则（作为纯函数保留在 live-replies），输入是视图变化与 `sent`。`sent` 与 `interrupt` 的周期计数只在“本操作的写效果已结束之后”的成功 `tick` 上加，避免取消 RPC 很慢时提前判失败。
- **打断收尾**：Chat 的 `cancelChat` 结果——`gone` 解绑并丢弃该目标队列；`incompatible` 提示不兼容；`cancelled:false` 或 3 个周期内没看到受理时的回合结束，提示“打断没有生效，已排队”。消息一直在队首，无需额外恢复。终端 Esc 同理。
- **关闭**：步骤里确定目标；写槽被占则回复“正在发送，稍后再关”；否则设 `closing`、占写槽、登记关闭效果。结果（结清本操作）：成功或 `not_found`/`gone` → 丢弃该目标的队列与在途、清 `closing`；若它仍是当前绑定再解绑并回选择卡，否则只报告“A 已关闭”。失败或 `unknown` → 清 `closing`、释放写槽，队列保留，报告原因。
- **切换**：卡片点击进入步骤：校验、登记核对效果（终端 `verifyTerminal`；Chat 可用时 `readChatTurn`，不可用时只查快照，与现在一致允许选中只读 Chat），回调的 toast 在核对完成后给出（见“卡片回调”）。核对成功且没有更新的切换请求时，才递增代次、把旧 `BoundView` 的卡片置为过期、建新的 `BoundView`（视图用核对结果作基线）。核对失败保留原绑定。
- **启动**：执行器构造时（在 `channel.start` 之前）就把磁盘上的绑定装成 `view: "unknown"` 的 `BoundView`，所以任何早到的文字都按忙处理。`startup` 事件登记可用性探测；探测完成后，Chat 再登记 `readChatTurn`（占读槽，与 `tick` 的读取共用，不会并行）；终端登记 `verifyTerminal`。启动时发现的在途记录照现在报告“可能已发出”并丢弃。读失败计数属于 `BoundView`，启动重试不重建它。
- **请求卡**：审批、提问卡的发卡效果返回 `messageId` 后，若该卡已过期（切换、已在别处处理），立即登记一次置过期的更新。点击时校验 token 属于当前 `BoundView`、写槽空闲，登记应答效果；结果按现有规则写卡（已允许、请求已更新等）。
- **`/shell`**：`shellJobs`、`shellPending` 的修改都进执行器（确认、启动、轮询到结束、通知）；`shell.start`、`shell.poll`、`readTail`、发结果卡是效果。轮询仍是 2 秒定时器，但它只投递事件。

### 卡片回调

步骤不做外部 I/O，能立即结束。需要等效果结果才能给出 toast 的动作（审批/提问应答、取消、按键、切换），步骤把 `reply` 存在该操作上，`effectDone` 时调用，文案与现在相同。`channel.ts` 的 2.5 秒竞速不变：超时先回 loading，结果仍体现在卡片上。不新增“toast 转文字”的补发。

### 持久化

- 只在持久状态有变化的步骤里写盘，`tick` 等无变化的步骤不写。
- 写盘失败（如磁盘满）：记日志，内存状态照常作为准，继续派发效果；下一次写盘自然带上最新状态。出队的“先写在途再发送”在写盘失败时仍发送——此时磁盘上旧队首还在，重启后会把它当作在途报告“可能已发出”，不会自动重发。
- `saveChain` 删除：所有写盘都在执行器内顺序发生。

### 持久状态

版本仍为 3。`QueuedMessage` 增加可选字段 `steer?: true`，表示“写槽一空就以 steer 方式发出”。旧文件没有这个字段，读取不受影响；schema 改为接受它。不需要迁移。

### 可用性

`orca.ts` 继续维护 Chat 可用性缓存与 `runtimeId` 规则（旧运行时的错误不降级新运行时），`tick` 事件携带当前可用性；可用性从不可用变为可用时，执行器在该步骤结束前推进队列。

### 选择卡与只读命令

`/history`、`/overview`、`/status`、`listTerminals` 这类只读查询不改会话状态，可以在执行器外执行；它们需要回写的状态（`pickerMessageId`、`pickerWorkspaceId`、历史翻页位置、`sessionCardEpoch`）作为事件回到执行器，按代次校验后写入。`/new`、启动 agent、新开终端是效果，成功后按“切换”流程绑定。

### 库的选择

执行器只是“事件队列 + 逐个处理 + 效果回投”，Node 标准库实现，约几十行。并发度固定为 1，`p-queue` 一类库没有收益。考虑过 XState：本项目的状态主要是数据（队列、映射、卡片），用它建模省不掉领域逻辑，不采用。回复卡“每秒最多一次、只写最新内容”的节流沿用 live-replies 现有实现，不做通用合并层。

### 删除的机制

`sending`、`flushing`、`closingChats`、`chatWrites`/`serializeChatWrite`、`keyWrite`、`switching` 标志、`saveChain`、live-replies 的 `reading` 与 `valid(v)`/`version`、`pumpQueue`、`flushQueue`/`flushQueueOnce` 中的复查、`onTurnSettled`/`onChatGone`/`onAgentLeft` 回调、`startupState` 重试循环、`waitInterrupt`/`waitChatInterrupt`、各处 await 之后的 `isCurrentScope` 复查。

## 行为变化

- interrupt 改为“消息先入队首，再打断”，打断成功后消息由出队发出；用户看到的文案不变。
- 写槽被占时的 steer 消息进入队列并带 steer 标记，写槽一空就发；与现在“排在前一条发送之后再发”的效果相同。
- 出队发送的 Chat 消息带 `delivery: "queue-if-active"`：读到空闲后桌面开了新回合，消息排到下一回合，不再并入。

## 模块划分

- `server/executor.ts`（新）：事件队列、步骤调度、效果派发与结果回投、操作 id。不含领域逻辑。
- `server/state.ts`（新）：`TargetOps`、`BoundView` 与纯函数（忙闲、发送方式决策、推进队列判断、发送结果的结清规则）。
- `server/session.ts`：各事件的步骤函数。
- `server/live-replies.ts`：回合判定、回复卡与请求卡内容生成保留为纯函数；卡片写入改为效果；保留回复卡节流。
- `server/notifications.ts`：未绑定提醒的纯函数，由 `tick` 步骤调用。
- `server/orca.ts`：在最后一步把 `onPoll`/`onChange` 换成投递 `tick`/`tickFailed`（带变化列表与可用性），`sendChat` 增加 `delivery` 参数。
- `index.server.ts`：先构造执行器并装入磁盘绑定，再 `channel.start`，再投递 `startup`。

## 验收

### 回归用例（事件到达顺序的单元测试）

| 场景 | 预期 |
| --- | --- |
| 选中已结束的空闲 Chat | 不发旧回合的卡和提醒 |
| 绑定后第一次读取前发消息，新回合在读取前完成 | 消息入队（状态未知）；读到基线后发出，回复卡与提醒属于新回合 |
| 切回正在运行或等待审批的 Chat | 排队与 queue 模式的手发都不进入当前回合；steer 模式按 steer 语义并入 |
| 启动后、启动核对完成前收到文字或轮询成功 | 按忙处理，入队 |
| 启动核对与 `tick` 的读取 | 共用读槽，不并行；较新的观察不被旧结果覆盖 |
| 启动核对结果迟到，绑定已切到 B | 只结清本操作，不改 B |
| 启动时 Chat 一直读不到状态 | 连续 3 个成功轮询后提示一次，不随重试清零 |
| 读到空闲并出队后桌面开始新回合 | Chat 消息带 `queue-if-active`，由 Orca 排到下一回合 |
| 出队后、发送结果回来前切走 | 发送结果仍清理在途记录、按结果放回或报告 |
| `/close` 期间手发（queue、steer、interrupt） | 拒绝；关闭后会话不被拉起 |
| 在 A 上 `/close`，期间切到 B（再切回 A） | 关闭 A；A 的写槽与关闭状态保留；关闭成功后丢弃 A 的队列，不动 B |
| steer 下第一条在途、第二条到达、再 `/close` | 第二条以 steer 标记入队，写槽空后发出；`/close` 在写槽空后才执行 |
| interrupt：取消 A 后已开始 B | 消息在队首，按出队规则带 `queue-if-active` 发出，不并入 B |
| interrupt：受理时是 A，执行时已是 B | 取消请求带 A 的 `turnId`，不取消 B |
| interrupt：取消失败、超时、切换、进程退出 | 消息仍在队首，提示“打断没有生效，已排队” |
| 审批卡发卡途中切换、请求读取倒序 | 不发错会话；刚发出的卡收到 `messageId` 后置过期；读取不并行，不倒序 |
| 读回合后紧接读请求 | 待审批时一定会发卡 |
| 旧运行时的错误迟到 | 不把新运行时锁成只读 |
| 终端：短回合在立即轮询里 `done→done` | 识别为本轮结束 |
| 终端：桌面已处理提示 A 并弹出 B，旧卡按键 | 比对不一致，不发键 |
| 终端：连按 ↓ ↓ Enter | 依次发出 |
| 终端：`/close` 期间手发、切换期间迟到结果 | 与 Chat 同样的规则 |
| 写盘失败 | 执行器继续运行，槽被释放，无永久忙 |
| 效果抛错或超时 | 槽按操作 id 释放 |
| `/shell` 与会话操作交错 | 状态文件不丢 `shellJobs` 也不丢队列 |

### 其余

- 现有测试中与行为相关的部分迁移为事件序列测试；只验证旧并发机制的测试删除。
- 真实冒烟：chat-support 计划第一至第四轮的冒烟场景全部复跑，外加终端的发消息、连按键、切换、`/close`，以及 `/shell`。

## 执行

| 任务 | 内容 | 验收 |
| --- | --- | --- |
| R1 | `executor.ts`、`state.ts`、事件与效果类型、纯函数；单元测试覆盖执行器（顺序、异常隔离、效果必回投、写盘只在有变化时）与 `state.ts` 的规则。不改现有模块。 | 类型检查与新测试通过；现有测试不受影响 |
| R2 | 一次性切换：`session.ts` 的全部入口（终端、Chat、`/shell`、选择卡、命令）改为步骤函数；`orca.ts` 改为投递 `tick`、`sendChat` 加 `delivery`；`index.server.ts` 改装配顺序；live-replies 卡片写入改为效果；删除旧并发机制。不分“先 Chat 后终端”，避免两套机制争同一份状态。 | 上表回归用例全部通过；全部行为测试通过；终端与 Chat 冒烟 |
| R3 | 两位外部审阅者审代码，修复，复跑冒烟；更新 `AGENTS.md` 架构一节与用户文档中的行为变化 | 审阅无阻断项 |

R2 很大，实现 agent 可以按能通过类型检查的阶段推进，但只有整体完成才提交。每个任务由 opencode 上的实现 agent 完成，主 agent 验收、提交并发 `/compact`。

## 审阅处理

第一版（`e408b29`）由 `bd9d7a9b…`（GPT-6.2）和 `5790b29c…`（Gemini 4）审阅：

- 读到空闲与发送之间的外部竞态，本地串行挡不住 → 出队与打断后的发送带 `queue-if-active`；interrupt 改为“先入队首再打断”。
- 切换丢弃旧目标状态，丢掉写槽、关闭状态、打断中的消息，核对失败无法保留原绑定 → 两层状态，`TargetOps` 按目标保留；核对成功后才替换 `BoundView`。
- 效果结果按标签过期整体丢弃会漏清在途、队列、槽、已发出的卡 → 结果分“结清本操作”与“更新当前视图”两部分。
- 槽在抛错、超时、过期路径上不释放 → 按操作 id 释放，效果必回投。
- 终端立即轮询先于发送结果，短回合漏判 → `sent` 在派发时设置。
- 终端按键少了发前复检、连按被拒 → 复合效果与按键 FIFO。
- 读回合与读请求争读槽 → 读请求在读回合结果中接续登记。
- 启动核对与 `tick` 读取并行、启动前到达的文字看到未初始化状态 → 构造时装入 `unknown`，启动读取占读槽。
- 卡片回调“先回已提交”改变了文案 → 保存 `reply`，等结果再回，删掉 toast 转文字。
- `/shell` 与“只在步骤里写盘”矛盾 → `/shell` 纳入执行器，I/O 作为效果。
- 写盘失败与每个 tick 都 fsync → 只在有变化时写；失败时继续运行并说明重启后的结果。
- 终端 `waiting`/`blocked` 被算成忙 → 忙闲按形态分开定义。
- 关闭期间拒发还是入队、关闭失败如何恢复 → 写明拒发、失败时清 `closing` 释放写槽、成功时丢弃该目标队列。
- R1 改 `orca.ts` 会让旧代码编不过；R2 两套机制并存会争同一份状态 → R1 只做新模块与纯测试；R2 一次性切换。
- 删去：toast 转文字补发、通用卡片合并层、把只读查询做成效果。

## 现状（并发地图摘要）

2026-11-25 对 `4e5b466` 的只读调研：入口有飞书消息（并发、不被等待）、卡片回调（同一聊天串行、最多 2.5 秒）、`onPoll`（依次调 `startup`、`liveReplies.poll`、`pumpQueue`）、`onChange`、`flushQueue`、`onChatGone`、`onAgentLeft`、`startup` 重试、切换后台任务、`/shell` 定时器、`close`。`pollOnce` 会在 `getTerminalFresh`、`send`、`sendKey` 的 await 中途重入轮询回调。超时：CLI 读 15 秒、写 60 秒；RPC 30 秒；飞书 HTTP 20 秒；写卡 15 秒；关闭宽限 10 秒。
