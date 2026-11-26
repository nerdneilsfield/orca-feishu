/**
 * 会话状态的领域模型与纯函数（docs/plans/2026-11-25-session-executor.md“设计”一节）。
 *
 * 状态只在执行器（server/executor.ts）里改：这里的函数只读写内存、返回要登记的
 * 效果描述，不做任何 I/O。R2 的 session.ts 把各事件接成步骤，按事件序列调用它们。
 * 规则以设计文档为准，文案与现有实现保持一致；与设计草图的出入都写在各类型的
 * 注释里（多出来的字段是设计正文要求、草图没画的）。
 */

import type {
  AgentState,
  CardAction,
  CardResponse,
  ChatAvailability,
  ChatResult,
  ChatTurnView,
  FeishuCard,
  QueuedMessage,
  SendBehavior,
  SendResult,
  ShellJob,
  StatusChange,
  Target,
  TargetSummary,
  TerminalKey,
  TerminalRef,
  TerminalSummary,
} from "./contracts.js";
import { CHAT_UNAVAILABLE_TEXT, QUEUE_LIMIT_PER_TERMINAL, targetKey } from "./contracts.js";

/** 操作 id：执行器生成，进程内唯一；槽、在途记录都按它结清。 */
export type OpId = string;

/** 打断等待最多记几个成功周期（取消效果结束之后的）。 */
export const INTERRUPT_WAIT_POLLS = 3;
/** 状态未知期间连续这么多次读回合失败，提示一次。 */
export const READ_FAILURE_NOTICE_POLLS = 3;

/** 一次发送给用户看的结论（与现在的 OUTCOME_TEXT 相同）。 */
const OUTCOME_TEXT = {
  accepted: "Orca 已受理（非任务完成），进展将在回复卡显示。",
  unknown: "发送结果不确定，请到 Orca 核对，未自动重发",
  not_found: "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。",
  not_connected: "Orca 未连接，消息未发送",
  prompt_blocked: "agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。",
  rejected: "Orca 拒绝了这条消息，消息未发送。",
  incompatible: `${CHAT_UNAVAILABLE_TEXT.incompatible}。这条消息未发送。`,
} as const;

// ───────── 状态 ─────────

/**
 * 终端按键 FIFO 的一项：带点击时的提示与绑定代次（设计“终端按键”）。
 * 草图只写了 { key, stateStartedAt, generation, reply }；state 是比对规则要用的
 * （“状态与 stateStartedAt 等于按键记下的值”），ref 是切换后仍能刷新终端要用的
 * （点击时就知道，不依赖当前绑定）。
 */
export interface PendingKey {
  key: TerminalKey;
  state: AgentState;
  stateStartedAt: number | null;
  generation: number;
  /** 点击回调的应答：发键效果结束（或比对失败）时由步骤调用。 */
  reply: (r: CardResponse) => void;
  /** 点击时的终端引用。 */
  ref: TerminalRef;
}

/** 绑定目标最近一次读到的视图。 */
export type TargetView =
  | { kind: "chat"; chat: ChatTurnView }
  | { kind: "terminal"; row: TerminalSummary };

/**
 * 发送前一刻的回合标识：回合判定（R2 接 live-replies）用它区分“发送前的旧回合”与
 * “这条消息开的新回合”。直发只在状态已知时发生，所以基线总是已知的。
 */
export type TurnBaseline =
  | { kind: "chat"; turnId: string | null }
  | { kind: "terminal"; stateStartedAt: number | null; lastMessage: string | null };

/**
 * 当前回合的回复卡。R1 只承载身份；R2 的步骤把内容（view）与写卡进度也放这里，
 * 写卡 I/O 全部是效果，节流由 session 的写协调器负责。
 */
export interface TurnCard {
  turnId: string | null;
  cancelToken: string;
  /** 建卡在途或没建成时为 null；建卡失败（creationFailed）后不再写。 */
  messageId: string | null;
  /** 封口后不再更新，留到下一回合开始才换掉。 */
  sealed: boolean;
  creationFailed: boolean;
  startedAt: number;
  view: import("./contracts.js").ReplyView;
}

/**
 * 一张审批/提问卡。R1 只承载身份与状态；R2 把内容也放这里（过期、换卡、写回都要用），
 * token 只在本进程内有意义。终端的“需要处理卡”不在这张表里（见 BoundView.attention）。
 */
export interface RequestCard {
  itemId: string;
  state: "open" | "settled" | "expired";
  messageId: string | null;
  /** 这张卡属于哪个会话：点击时以它为准，并且必须仍是当前绑定的会话。 */
  sessionId: string;
  revision: number;
  kind: "approval" | "question" | "unreadable";
  /** 已处理或已作废的说明，写进卡片；建卡途中被作废的，建完照它补写。 */
  note: string | null;
  title: string;
  // 审批
  toolName: string;
  description: string;
  detail: string;
  // 提问
  question: string;
  /** 多问题 / 多选 / 自由文本：只显示内容，提示去 Orca 回答。 */
  hint: string | null;
  options: Array<{ token: string; label: string; optionId: string; questionId: string | null }>;
}

/**
 * 终端“需要处理卡”：waiting/blocked 时发的那张画面加按键按钮的卡。
 * state 与 stateStartedAt 是按键比对的凭据（“终端仍在该提示”），seq 让同一张卡
 * 的同一个键能再按（SDK 按 value 去重）。
 */
export interface AttentionCard {
  messageId: string | null;
  screen: string[];
  seq: number;
  expired: boolean;
  /** 这张卡画的是哪个提示；点击校验与按键比对都用它。 */
  state: AgentState;
  stateStartedAt: number | null;
  terminal: TerminalSummary;
}

/**
 * 每个目标的操作状态（设计“两层状态”）：切换不丢弃。
 * 草图之外的 closed / backoffSeq / dequeuePauseNoticed / retryNoticedFor 是设计正文
 * 要求的（“已关闭”标记、发送失败的退避、两种“只提示一次”）。
 */
export interface TargetOps {
  key: string;
  /** 发送、取消、关闭、按键（终端）、审批/提问应答，以及它们的发前核对：同时最多一个。 */
  writeSlot: OpId | null;
  /** 读回合/读请求（Chat）、切换与启动时的终端核对：同时最多一个。 */
  readSlot: OpId | null;
  /** 正在关闭（占用写槽的那个操作）。 */
  closing: OpId | null;
  /** 终端按键 FIFO：写槽空闲时逐个发出。 */
  pendingKeys: PendingKey[];
  /** 已关闭：本进程内不能再被切换核对选中；先消失再重现或本进程重启它时才清掉。 */
  closed: boolean;
  /** 发送确定失败（not_connected/incompatible）或出队写盘失败后的退避：至少等到 seq 比它大的成功 tick。 */
  backoffSeq: number | null;
  /** 出队写盘失败已提示过一次；写盘成功（markSaved）后清掉，下一次失败会再提示。 */
  dequeuePauseNoticed: boolean;
  /** 退避提示只发一次：最近已提示过的那条消息的 id；发送成功或换消息后清掉。 */
  retryNoticedFor: string | null;
}

/** 当前绑定目标的视图状态：未绑定为 null；切换只在核对成功后替换它。 */
export interface BoundView {
  target: Target;
  /** 绑定代次：每次成功切换 +1；效果的标签带发起时的代次。 */
  generation: number;
  /** "unknown"：还没读到过状态；未知按忙处理。 */
  view: "unknown" | TargetView;
  /** 已发出、未观察到回合开始（设计“sent 的设置点”）。 */
  sent: { opId: OpId; baseline: TurnBaseline; polls: number } | null;
  /**
   * 打断等待：受理时记下要取消的回合与放进队首的那条消息。cancelDone 与 messageId
   * 是草图之外的字段：前者因为“周期计数只在取消写效果结束之后的成功 tick 上加”，
   * 后者因为打断标记不持久化——“新的打断消息排在它后面”按这个 id 在内存里找位置。
   */
  interrupt: { turnId: string | null; polls: number; cancelDone: boolean; messageId: string } | null;
  /** 当前回合回复卡。 */
  turn: TurnCard | null;
  /** Chat 审批/提问卡，键为 itemId。 */
  requests: Map<string, RequestCard>;
  /** 状态未知期间连续读回合失败的次数；成功读取清零。 */
  readFailures: number;
  /** 读失败的提示已发过一次；成功读取清零。 */
  readFailureNotified: boolean;
  // ---- 回合判定的记忆（R2；都是内存态，不持久化）----
  /** 终端：最近一次见到的非空 lastAssistantMessage（finalText 判断“正文是不是新的”用）。 */
  lastMessage: string | null;
  /** 终端：done 之后还在等 lastAssistantMessage 回填；每个成功 tick 递减，归零走画面兜底。 */
  finalWait: { seen: string | null; remaining: number } | null;
  /** Chat：已经收尾过的回合，每个只收尾一次（与提醒去重一起防重复）。 */
  endedTurnIds: Set<string>;
  /** Chat：绑定/首次读取时正在跑的那一轮：它没变就不算新回合，结束了才算状态变化。 */
  baselineTurnId: string | null;
  /** 终端：需要处理卡；null 表示没有开着的。 */
  attention: AttentionCard | null;
}

/**
 * 会话状态：执行器内唯一可变的状态；持久部分由 R2 接 store。
 * “切换进行中”记在这里而不是 BoundView 上：未绑定也能从选择卡发起切换，
 * 那时没有 BoundView 可记（设计只写了“在 BoundView 上记下”，见“汇报”）。
 */
export interface SessionState {
  bound: BoundView | null;
  /** 最新发出的绑定代次；采纳切换时 +1。 */
  generation: number;
  /** 切换进行中（目标、操作 id）；期间手发拒发、队列不推进、/close 拒绝。 */
  switching: { target: Target; opId: OpId } | null;
  /** 每个目标的操作状态，键是 targetKey。 */
  ops: Map<string, TargetOps>;
  /** 排队等本轮结束后再发的消息，按 targetKey 分组。 */
  queue: Record<string, QueuedMessage[]>;
  /** 已取队首、正在发送的那条，按 targetKey 分组。 */
  inFlight: Record<string, QueuedMessage>;
  /** 最近一次成功 tick 的序号（周期开始时由适配层分配、单调递增）。 */
  tickSeq: number;
  /** Chat 可用性（tick 带来）。 */
  availability: ChatAvailability;
  /** Orca CLI 连通（成功 tick 即为 true；失败的 tick 置 false）。 */
  connected: boolean;
  /** 终端忙时新消息的处置方式（持久）。 */
  sendBehavior: SendBehavior;
  /** 绑定所在的聊天：报告与提示都发到这里。 */
  chatId: string;
  /**
   * 关闭等关键落盘失败后置位（markSaveRetry）：内存状态已照常生效，
   * 步骤在每个成功 tick 重试写盘直到成功（markSaved 清掉）。
   */
  pendingSaveRetry: boolean;
}

// ───────── 事件与效果 ─────────

/**
 * 效果标签：发起时的绑定代次、目标、runtimeId（Chat RPC）与相关回合标识
 * （设计“核心规则 3”）。结果分两半处理：结清本操作不看标签；更新当前视图
 * 只有标签仍与当前绑定一致才做。
 */
export type EffectLabel =
  | { kind: "send"; generation: number; target: Target; runtimeId: string | null }
  /** 终端发送前核对：手发的消息内容随标签走（它不在在途记录里）。 */
  | { kind: "verify"; generation: number; target: Target; hand: { id: string; text: string; at: number } | null }
  | { kind: "cancel"; generation: number; target: Target; turnId: string | null; runtimeId: string | null }
  | { kind: "close"; target: Target; runtimeId: string | null }
  | { kind: "readTurn"; generation: number; target: Target; runtimeId: string | null }
  /** 终端按键前的刷新；keyCheck 与发键共用一个操作 id。 */
  | { kind: "keyCheck"; generation: number; target: Target }
  // ---- R2 新增：其余效果的标签（effectDone 按它分派结清方式）----
  /** 读待处理请求（Chat）：与 readTurn 共用读槽，在读回合的结果里接续登记。 */
  | { kind: "readRequests"; generation: number; target: Target }
  /** 审批/提问应答：结果写卡并回 toast。 */
  | { kind: "respond"; generation: number; target: Target; itemId: string }
  /** 读终端画面：purpose 区分用途（进展 / 收尾兜底 / 需要处理卡）。 */
  | { kind: "readScreen"; generation: number; target: Target; purpose: "reply" | "final" | "attention" }
  /** 切换核对（startSwitch 记下的操作 id）。 */
  | { kind: "switch"; target: Target }
  /** 启动核对：Chat 读回合、终端核对句柄。 */
  | { kind: "startup"; target: Target }
  /** 启动时的可用性探测（Chat 绑定）。 */
  | { kind: "probe"; target: Target }
  /** 启动/新开/launch 的采纳：成功后按“切换”流程绑定。 */
  | { kind: "adopt"; surface: "terminal" | "chat"; agent: string | null }
  /** shell 任务的效果。 */
  | { kind: "shell"; phase: "start" | "poll" | "kill" | "tail"; jobId: string }
  /** 发卡：effectDone 按 purpose 把 messageId 记到对应位置。 */
  | { kind: "card"; purpose: CardPurpose }
  /** 发文字：结果无处理，失败由执行器记日志。 */
  | { kind: "notice" }
  /** 只读查询（/history、/status、/overview、listTerminals、agent 列表、/new）。 */
  | { kind: "query"; purpose: QueryPurpose };

/** 发卡效果的用途：effectDone 据此决定把返回的 messageId 记到哪。 */
export type CardPurpose =
  | "picker"          // 第一层选择卡：记 binding.pickerMessageId（落盘）
  | "pickerLevel"     // 第二层选择卡（在原卡上更新）：记 binding.pickerWorkspaceId（落盘）
  | "navigation"      // help/overview 等：记内存 navigationCards
  | "history"         // 历史卡：记翻页位置与 navigationCards
  | "reply"           // 回复卡：记 turn.messageId
  | "request"         // 审批/提问卡：记 requests.<itemId>.messageId
  | "attention"        // 需要处理卡：记 attention.messageId
  | "event"           // 未绑定短卡、shell 确认/结果卡等：不用记
  | "current";        // /status、切换后点的那张卡的就地更新：不用记

/** 只读查询效果的种类。 */
export type QueryPurpose =
  | "history" | "chatHistory" | "status" | "overview" | "listTerminals"
  | "installedAgents" | "agentPicker" | "surfacePicker" | "workspaceCreate";

/**
 * 领域事件：R2 从各入口（飞书、卡片、轮询、定时器、效果结果）投递进执行器。
 * tick 带 `changes`：适配层把 onChange 与 onPoll 合并成一个周期事件，seq 在周期
 * 开始时分配（退避按它判断“在此之后开始”）。
 */
export type SessionEvent =
  | { type: "text"; messageId: string; chatId: string; text: string }
  | { type: "card"; messageId: string; chatId: string; action: CardAction; respond: (r: CardResponse) => void }
  | { type: "tick"; seq: number; availability: ChatAvailability; changes: StatusChange[] }
  | { type: "tickFailed"; seq: number }
  | { type: "startup" }
  /** 回复卡写协调器到点：节流间隔已满，看看有没有积压的内容要写。 */
  | { type: "cardDue" }
  /** shell 轮询定时器：只投递，步骤里决定要不要登记轮询效果。 */
  | { type: "shellPoll" }
  | { type: "effectDone"; opId: OpId; label: EffectLabel; outcome: { ok: true; value: unknown } | { ok: false; error: unknown } };

/**
 * 纯函数与步骤共同登记的效果；R2 的翻译层把每种接到对应的 I/O（飞书 / Orca / shell）。
 * R1 的成员保持原形状（showPicker / expireCards 是“意图”：翻译层展开成发卡与写卡）；
 * R2 新增的成员是直接的单一 I/O 调用。
 */
export type SessionEffect =
  | { kind: "sendText"; chatId: string; text: string }
  | { kind: "showPicker"; chatId: string }
  | { kind: "expireCards"; turn: TurnCard | null; requests: RequestCard[] }
  | { kind: "sendChat"; opId: OpId; label: EffectLabel; sessionId: string; text: string }
  | { kind: "cancelChat"; opId: OpId; label: EffectLabel; sessionId: string; turnId: string }
  | { kind: "escTerminal"; opId: OpId; label: EffectLabel; ref: TerminalRef }
  | { kind: "closeChat"; opId: OpId; label: EffectLabel; sessionId: string }
  | { kind: "closeTerminal"; opId: OpId; label: EffectLabel; handle: string }
  | { kind: "verifyTerminal"; opId: OpId; label: EffectLabel; ref: TerminalRef }
  | { kind: "sendTerminal"; opId: OpId; label: EffectLabel; ref: TerminalRef; text: string }
  | { kind: "refreshTerminal"; opId: OpId; label: EffectLabel; ref: TerminalRef }
  | { kind: "sendKey"; opId: OpId; label: EffectLabel; ref: TerminalRef; key: TerminalKey }
  // ---- R2 新增 ----
  | { kind: "readChatTurn"; opId: OpId; label: EffectLabel; sessionId: string }
  | { kind: "readChatRequests"; opId: OpId; label: EffectLabel; sessionId: string }
  | { kind: "readChatHistory"; opId: OpId; label: EffectLabel; sessionId: string; before: string | null; limit: number }
  | { kind: "readScreen"; opId: OpId; label: EffectLabel; handle: string; maxLines: number }
  | { kind: "readTranscript"; opId: OpId; label: EffectLabel; sessionId: string; limit: number }
  | { kind: "listTerminals"; opId: OpId; label: EffectLabel; worktreeId: string }
  | { kind: "readStatus"; opId: OpId; label: EffectLabel }
  | { kind: "listInstalledAgents"; opId: OpId; label: EffectLabel }
  | { kind: "probeChat"; opId: OpId; label: EffectLabel }
  | { kind: "respondChat"; opId: OpId; label: EffectLabel; sessionId: string; itemId: string; revision: number; optionId: string; questionId: string | null }
  | { kind: "createTerminal"; opId: OpId; label: EffectLabel; worktreeId: string }
  | { kind: "launchAgent"; opId: OpId; label: EffectLabel; worktreeId: string; agent: string }
  | { kind: "launchChat"; opId: OpId; label: EffectLabel; worktreeId: string; agent: string }
  | { kind: "createWorkspace"; opId: OpId; label: EffectLabel; repoId: string; name: string }
  | { kind: "sendCard"; opId: OpId; label: EffectLabel; chatId: string; card: FeishuCard }
  | { kind: "updateCard"; opId: OpId; label: EffectLabel; messageId: string; card: FeishuCard }
  | { kind: "shellStart"; opId: OpId; label: EffectLabel; command: string; cwd: string; chatId: string }
  | { kind: "shellPoll"; opId: OpId; label: EffectLabel; job: ShellJob }
  | { kind: "shellKill"; opId: OpId; label: EffectLabel; job: ShellJob }
  | { kind: "shellTail"; opId: OpId; label: EffectLabel; job: ShellJob; maxChars: number };

// ───────── 装配 ─────────

export function emptySessionState(): SessionState {
  return {
    bound: null,
    generation: 0,
    switching: null,
    ops: new Map(),
    queue: {},
    inFlight: {},
    tickSeq: 0,
    availability: "unreachable",
    connected: false,
    sendBehavior: "queue",
    chatId: "",
    pendingSaveRetry: false,
  };
}

/** 启动装填：把磁盘上的绑定装成 view "unknown" 的 BoundView（执行器构造时、channel.start 之前）。 */
export function loadBoundView(state: SessionState, target: Target): BoundView {
  state.generation += 1;
  const view: BoundView = {
    target,
    generation: state.generation,
    view: "unknown",
    sent: null,
    interrupt: null,
    turn: null,
    requests: new Map(),
    readFailures: 0,
    readFailureNotified: false,
    lastMessage: null,
    finalWait: null,
    endedTurnIds: new Set(),
    baselineTurnId: null,
    attention: null,
  };
  state.bound = view;
  return view;
}

// ───────── 槽位 ─────────

/** 每个目标的操作状态；没有则按需创建。 */
export function opsOf(state: SessionState, key: string): TargetOps {
  let ops = state.ops.get(key);
  if (!ops) {
    ops = {
      key, writeSlot: null, readSlot: null, closing: null, pendingKeys: [],
      closed: false, backoffSeq: null, dequeuePauseNoticed: false, retryNoticedFor: null,
    };
    state.ops.set(key, ops);
  }
  return ops;
}

/** 占槽：空闲时占下；已被占返回 false。与是否当前绑定无关。 */
export function claimSlot(state: SessionState, key: string, slot: "write" | "read", opId: OpId): boolean {
  const ops = opsOf(state, key);
  if (slot === "write" ? ops.writeSlot !== null : ops.readSlot !== null) return false;
  if (slot === "write") ops.writeSlot = opId;
  else ops.readSlot = opId;
  return true;
}

/** 释放槽：只有槽上正是这个操作 id 才释放——迟到的结果不误释放新操作的槽。 */
export function releaseSlot(state: SessionState, key: string, slot: "write" | "read", opId: OpId): boolean {
  const ops = state.ops.get(key);
  if (!ops) return false;
  if (slot === "write" ? ops.writeSlot !== opId : ops.readSlot !== opId) return false;
  if (slot === "write") ops.writeSlot = null;
  else ops.readSlot = null;
  return true;
}

// ───────── 忙闲与回合标识 ─────────

/** Chat 与终端分别定义的忙闲（设计“忙闲”）。终端的 waiting/blocked 不算忙。 */
export function isBusy(state: SessionState, view: BoundView): boolean {
  const ops = opsOf(state, targetKey(view.target));
  if (ops.writeSlot !== null || ops.closing !== null) return true;
  if (view.view === "unknown") return true;
  if (view.sent !== null || view.interrupt !== null) return true;
  if (view.target.kind === "chat") {
    return view.view.kind === "chat" && (view.view.chat.working || view.view.chat.actionablePromptIds.length > 0);
  }
  return view.view.kind === "terminal" && view.view.row.state === "working";
}

/** Chat 当前回合的 turnId：正在跟的卡的回合，或最近读取里仍在跑的回合；没有为 null。 */
export function currentTurnId(view: BoundView): string | null {
  if (view.target.kind !== "chat") return null;
  if (view.turn?.turnId) return view.turn.turnId;
  const turn = view.view !== "unknown" && view.view.kind === "chat" ? view.view.chat.turn : null;
  return turn !== null && turn.state === "running" ? turn.turnId : null;
}

/** 发送前一刻的回合基线（设计“sent 的设置点”）。 */
export function sendBaseline(view: BoundView): TurnBaseline {
  if (view.target.kind === "chat") {
    const turn = view.view !== "unknown" && view.view.kind === "chat" ? view.view.chat.turn : null;
    return { kind: "chat", turnId: turn?.turnId ?? null };
  }
  const row = view.view !== "unknown" && view.view.kind === "terminal" ? view.view.row : null;
  return { kind: "terminal", stateStartedAt: row?.stateStartedAt ?? null, lastMessage: row?.lastAssistantMessage ?? null };
}

// ───────── 收到文字 ─────────

/** 收到文字时的处置决定（设计“发送方式”）；状态改动在 applySendDecision。 */
export type SendDecision =
  | { kind: "unbound" }
  | { kind: "reject"; reason: "switching" | "closing" }
  | { kind: "send" }
  | { kind: "queue"; hint: null | "reading" | "interrupt-ineffective" }
  /** 入队首并发起打断：turnId 是受理时 pin 下来的（终端为 null，发 Esc）。 */
  | { kind: "interrupt"; turnId: string | null };

/**
 * 发送方式决策：switching / closing 一律拒发；queue 忙时入队；steer 在状态已知、
 * 写槽空闲、不在关闭、不在打断等待中时直发（Orca 并入当前回合），否则按普通消息入队；
 * interrupt 在状态未知、写槽被占、已在打断等待中，或（仅 Chat）当前回合没有 turnId 时
 * 只入队并提示；否则入队首并发起打断（turnId 受理时 pin 下来）。
 */
export function decideSend(state: SessionState, behavior: SendBehavior): SendDecision {
  const bound = state.bound;
  if (!bound) return { kind: "unbound" };
  if (state.switching !== null) return { kind: "reject", reason: "switching" };
  const key = targetKey(bound.target);
  const ops = opsOf(state, key);
  if (ops.closing !== null) return { kind: "reject", reason: "closing" };
  if (behavior === "steer") {
    if (bound.view !== "unknown" && ops.writeSlot === null && bound.interrupt === null) return { kind: "send" };
    return { kind: "queue", hint: bound.view === "unknown" ? "reading" : null };
  }
  if (!isBusy(state, bound)) return { kind: "send" };
  if (behavior === "queue") return { kind: "queue", hint: bound.view === "unknown" ? "reading" : null };
  // behavior === "interrupt"
  if (bound.view === "unknown" || ops.writeSlot !== null || bound.interrupt !== null) {
    return { kind: "queue", hint: "interrupt-ineffective" };
  }
  if (bound.target.kind === "chat") {
    const turnId = currentTurnId(bound);
    if (turnId === null) return { kind: "queue", hint: "interrupt-ineffective" };
    return { kind: "interrupt", turnId };
  }
  return { kind: "interrupt", turnId: null };
}

/**
 * 入队。位置：`"tail"` 普通消息进队尾；`"head"` 打断消息放到队首；
 * `{ after: id }` 已有打断消息在队首时，新的打断消息排在它后面——按内存里
 * `BoundView.interrupt` 记下的消息 id 找位置（打断标记不持久化，重启后那条
 * 就是普通队首）。满了返回 full。
 */
export function placeQueued(
  state: SessionState,
  key: string,
  message: QueuedMessage,
  placement: "tail" | "head" | { after: string },
): { ok: true; depth: number } | { ok: false; reason: "full" } {
  const list = state.queue[key] ?? (state.queue[key] = []);
  if (list.length >= QUEUE_LIMIT_PER_TERMINAL) return { ok: false, reason: "full" };
  if (placement === "tail") {
    list.push(message);
    return { ok: true, depth: list.length };
  }
  let at = 0;
  if (placement !== "head") {
    const found = list.findIndex((m) => m.id === placement.after);
    at = found >= 0 ? found + 1 : 0;
  }
  list.splice(at, 0, message);
  return { ok: true, depth: at + 1 };
}

/** interrupt 受理：记下要取消的回合与放进队首的那条消息；取消效果由 applySendDecision 登记。 */
function startInterrupt(state: SessionState, turnId: string | null, messageId: string): void {
  const bound = state.bound;
  if (!bound) return;
  bound.interrupt = { turnId, polls: 0, cancelDone: false, messageId };
}

/** 一条手发消息。 */
export interface HandMessage {
  id: string;
  text: string;
  /** 入队时间。 */
  at: number;
}

/** 按 decideSend 的决定处置一条手发消息：改状态并给出要登记的效果与回复。 */
export function applySendDecision(
  state: SessionState,
  input: { decision: SendDecision; message: HandMessage; opId: OpId; runtimeId: string | null },
): { queued: { depth: number } | null; effects: SessionEffect[] } {
  const { decision, message, opId, runtimeId } = input;
  const effects: SessionEffect[] = [];
  const bound = state.bound;
  if (decision.kind === "unbound" || !bound) return { queued: null, effects };
  const key = targetKey(bound.target);
  const textOf = (hint: SendDecision & { kind: "queue" }, depth: number): string => hint.hint === "reading"
    ? "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。"
    : hint.hint === "interrupt-ineffective"
      ? "打断没有生效，已排队，本轮结束后发送。"
      : `已排队（第 ${depth} 条），本轮结束后发送。发 /queue 可查看。`;
  /** 抢不到槽时按忙处理：普通入队并回复；满了回复满队列的说明。 */
  const queueFallback = (): { queued: { depth: number } | null; effects: SessionEffect[] } => {
    const queued = placeQueued(state, key, message, "tail");
    if (!queued.ok) {
      return { queued: null, effects: [{ kind: "sendText", chatId: state.chatId, text: `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。` }] };
    }
    return { queued: { depth: queued.depth }, effects: [{ kind: "sendText", chatId: state.chatId, text: textOf({ kind: "queue", hint: null }, queued.depth) }] };
  };

  if (decision.kind === "reject") {
    // closing 的文案设计只给了 Chat；终端按同式补了一句（见“汇报”）。
    const text = decision.reason === "switching"
      ? "切换中：此消息未发送，请切换后重发。"
      : bound.target.kind === "chat" ? "这个 Chat 正在关闭，消息未发送。" : "这个终端正在关闭，消息未发送。";
    effects.push({ kind: "sendText", chatId: state.chatId, text });
    return { queued: null, effects };
  }

  if (decision.kind === "queue") {
    // 已在打断等待中：新的打断消息排在队首那条打断消息的后面（按记下的消息 id 找位置）。
    const wait = bound.interrupt;
    const queued = decision.hint === "interrupt-ineffective" && wait !== null
      ? placeQueued(state, key, message, { after: wait.messageId })
      : placeQueued(state, key, message, "tail");
    if (!queued.ok) {
      effects.push({ kind: "sendText", chatId: state.chatId, text: `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。` });
      return { queued: null, effects };
    }
    effects.push({ kind: "sendText", chatId: state.chatId, text: textOf(decision, queued.depth) });
    return { queued: { depth: queued.depth }, effects };
  }

  if (decision.kind === "send") {
    if (bound.target.kind === "chat") {
      // Chat 直发：占写槽、设 sent、登记 sendChat，都在派发写调用的这个步骤里。
      if (!claimSlot(state, key, "write", opId)) return queueFallback();
      markSentAtDispatch(state, key, opId, bound.generation, sendBaseline(bound));
      effects.push({
        kind: "sendChat", opId,
        label: { kind: "send", generation: bound.generation, target: bound.target, runtimeId },
        sessionId: bound.target.sessionId, text: message.text,
      });
      return { queued: null, effects };
    }
    // 终端直发拆成两步（设计“sent 的设置点”）：先核对（从登记起占写槽，核对期间终端忙），
    // 结果回来再判断一次，可以就设 sent 并登记 send。
    if (!claimSlot(state, key, "write", opId)) return queueFallback();
    effects.push({
      kind: "verifyTerminal", opId,
      label: { kind: "verify", generation: bound.generation, target: bound.target, hand: { id: message.id, text: message.text, at: message.at } },
      ref: { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle },
    });
    return { queued: null, effects };
  }

  // decision.kind === "interrupt"：消息先放到队首（持久），再发起打断；队列已满直接拒绝。
  const queued = placeQueued(state, key, message, "head");
  if (!queued.ok) {
    effects.push({ kind: "sendText", chatId: state.chatId, text: `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。` });
    return { queued: null, effects };
  }
  startInterrupt(state, decision.turnId, message.id);
  claimSlot(state, key, "write", opId);
  if (bound.target.kind === "chat") {
    const turnId = decision.turnId ?? "";
    effects.push({
      kind: "cancelChat", opId,
      label: { kind: "cancel", generation: bound.generation, target: bound.target, turnId, runtimeId },
      sessionId: bound.target.sessionId, turnId,
    });
  } else {
    effects.push({
      kind: "escTerminal", opId,
      label: { kind: "cancel", generation: bound.generation, target: bound.target, turnId: null, runtimeId: null },
      ref: { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle },
    });
  }
  return { queued: { depth: queued.depth }, effects };
}

// ───────── 推进队列 ─────────

/** 不能推进队列的原因。 */
export type AdvanceBlock = "unbound" | "switching" | "busy" | "empty" | "backoff" | "unavailable";

/**
 * 推进队列的判断（设计“推进队列”）：不忙、队列非空、可用、不在退避、不在切换。
 * 终端的核对从登记起占写槽，核对期间终端忙，第二次出队被“忙”挡住。
 */
export function canAdvance(state: SessionState): { ok: true; key: string } | { ok: false; reason: AdvanceBlock } {
  const bound = state.bound;
  if (!bound) return { ok: false, reason: "unbound" };
  if (state.switching !== null) return { ok: false, reason: "switching" };
  const key = targetKey(bound.target);
  if (isBusy(state, bound)) return { ok: false, reason: "busy" };
  const queue = state.queue[key];
  if (!queue || queue.length === 0) return { ok: false, reason: "empty" };
  const ops = opsOf(state, key);
  if (ops.backoffSeq !== null) return { ok: false, reason: "backoff" };
  if (bound.target.kind === "chat") {
    if (state.availability !== "available") return { ok: false, reason: "unavailable" };
  } else {
    if (!state.connected) return { ok: false, reason: "unavailable" };
  }
  return { ok: true, key };
}

/** 出队受理：占写槽并登记核对/发送效果。 */
export interface DequeueClaim {
  message: QueuedMessage;
  /**
   * Chat：已移进在途记录，步骤写盘，成功才派发发送。
   * 终端：消息仍在队首，核对通过、即将派发 send 的那个步骤里才移进在途并写盘。
   */
  inFlight: boolean;
}

/**
 * 出队：占写槽。Chat 把队首移进在途记录；终端不移，先核对（同样占写槽），
 * 核对通过发送前的那一步才移进在途。
 */
export function claimDequeue(state: SessionState, key: string, opId: OpId): DequeueClaim | null {
  const ops = opsOf(state, key);
  if (ops.writeSlot !== null) return null; // canAdvance 已保证空闲；防御。
  const queue = state.queue[key];
  const bound = state.bound;
  const chat = bound !== null && bound.target.kind === "chat" && targetKey(bound.target) === key;
  const message = chat ? queue?.shift() ?? null : queue?.[0] ?? null;
  if (!message) return null;
  ops.writeSlot = opId;
  if (chat) {
    if (queue !== undefined && queue.length === 0) delete state.queue[key];
    state.inFlight[key] = message;
  }
  return { message, inFlight: chat };
}

/**
 * 出队写盘失败：放回队首（内存对齐磁盘上的旧状态，重启后不会重发）、释放槽，
 * 提示一次“状态写盘失败，排队的消息暂停发送”，并退避到下一个成功 tick 再试
 * （不依赖下一次写盘）；写盘恢复（markSaved）后，下一次失败会再提示。
 */
export function undoClaim(state: SessionState, key: string, opId: OpId): SessionEffect[] {
  const message = state.inFlight[key];
  if (message === undefined) return [];
  delete state.inFlight[key];
  releaseSlot(state, key, "write", opId);
  releaseSlot(state, key, "read", opId);
  (state.queue[key] ?? (state.queue[key] = [])).unshift(message);
  const ops = opsOf(state, key);
  ops.backoffSeq = state.tickSeq;
  if (ops.dequeuePauseNoticed) return [];
  ops.dequeuePauseNoticed = true;
  return [{ kind: "sendText", chatId: state.chatId, text: "状态写盘失败，排队的消息暂停发送" }];
}

/**
 * 出队核对不过：写槽释放、消息留在队首等下一次；reason 非空时按“只提示一次”报告。
 */
function queueRetryNotice(state: SessionState, key: string, reason: string | null): SessionEffect[] {
  if (reason === null) return [];
  const ops = opsOf(state, key);
  const message = state.queue[key]?.[0];
  if (!message || ops.retryNoticedFor === message.id) return [];
  ops.retryNoticedFor = message.id;
  return [{ kind: "sendText", chatId: state.chatId, text: `排队的消息还没发出：${reason}。仍保留在队列中，稍后自动再试；/queue 可查看或清空。` }];
}

/** 写盘成功后：出队暂停的提示位与关闭的重试位清掉（写盘失败的重试不依赖这一步，见 onTick）。 */
export function markSaved(state: SessionState): void {
  state.pendingSaveRetry = false;
  for (const ops of state.ops.values()) ops.dequeuePauseNoticed = false;
}

/** 关闭等关键落盘失败后置位：内存已照常生效，步骤在每个成功 tick 重试写盘直到成功。 */
export function markSaveRetry(state: SessionState): void {
  state.pendingSaveRetry = true;
}

/**
 * /queue clear：清空该目标的排队消息，同时清掉打断等待（打断的目标消息已被清掉，
 * 等待没有意义）。返回清掉的消息，供 R2 报告。
 */
export function clearQueue(state: SessionState, key: string): QueuedMessage[] {
  const dropped = state.queue[key] ?? [];
  delete state.queue[key];
  const bound = state.bound;
  if (bound !== null && targetKey(bound.target) === key) bound.interrupt = null;
  return dropped;
}

/** 设 sent：在派发写调用的那个步骤里调用；绑定已不是标签那个时跳过（结果照常结清）。 */
export function markSentAtDispatch(
  state: SessionState,
  key: string,
  opId: OpId,
  generation: number,
  baseline: TurnBaseline,
): void {
  const bound = state.bound;
  if (!bound || bound.generation !== generation || targetKey(bound.target) !== key) return;
  bound.sent = { opId, baseline, polls: 0 };
}

// ───────── 终端发送两步 ─────────

/** 终端核对（verifyTerminal）的结果。核对从登记起占写槽，到这里写槽仍是它占着。 */
export interface TerminalVerifyInput {
  key: string;
  /** 核对效果的操作 id：写槽按它释放或继续占用（发送沿用同一个操作 id）。 */
  opId: OpId;
  label: Extract<EffectLabel, { kind: "verify" }>;
  /** getTerminalFresh 的结果；error=核对本身抛错。 */
  row: TerminalSummary | null;
  error: boolean;
}

/**
 * 终端核对之后的结果。`ready`：可以发送——出队的消息在这一步移进在途记录
 * （手发不移动）。步骤随后：手发直接派发 `effect`；出队先写盘，成功才设 sent
 * 并派发（写槽沿用核对的操作 id，由发送结果的结清释放），失败用 undoClaim 放回并退避。
 */
export type TerminalSendPlan =
  | {
    kind: "ready";
    /** 出队发送才移进在途；手发为 null。 */
    inFlight: QueuedMessage | null;
    /** 写盘成功后设 sent 用的基线与代次（核对的操作 id 就是发送的操作 id）。 */
    baseline: TurnBaseline;
    generation: number;
    /** 要登记的 sendTerminal 效果。 */
    effect: Extract<SessionEffect, { kind: "sendTerminal" }>;
  }
  | { kind: "restored"; effects: SessionEffect[] }
  | { kind: "dropped"; effects: SessionEffect[] };

/**
 * 终端发送的第二步（设计“sent 的设置点”）：核对结果回来再判断一次是否仍可发送。
 * sent 不在这里设置——由步骤在写盘成功、即将派发 `send` 时设置，所以核对自身
 * 触发的轮询发生在 sent 之前，看到的 done→done 不会被误认成本轮结束。
 */
export function planTerminalSend(state: SessionState, input: TerminalVerifyInput): TerminalSendPlan {
  const { key, opId, label, row, error } = input;
  const hand = label.hand;
  if (error) {
    releaseSlot(state, key, "write", opId);
    if (hand) return { kind: "dropped", effects: [{ kind: "sendText", chatId: state.chatId, text: "核对终端状态失败，消息未发送，请稍后重试。" }] };
    return { kind: "restored", effects: queueRetryNotice(state, key, "Orca 暂时不可用") };
  }
  if (row === null) {
    // 终端不在了：写槽释放、这条报告；解绑与丢队列由 R2 按“绑定丢失”处理，消息留在队首。
    releaseSlot(state, key, "write", opId);
    return { kind: "dropped", effects: [{ kind: "sendText", chatId: state.chatId, text: "绑定的终端已不存在，消息未发送。" }] };
  }
  if (row.agent === null && !hand) {
    // 只剩普通 shell：agent 已经退出。出队（含打断排队后的那条）的消息是给 agent 的，
    // 不能当命令写进 shell；手发不受此限（“新开终端”就是普通 shell，见设计“sent 的设置点”）。
    releaseSlot(state, key, "write", opId);
    return { kind: "restored", effects: queueRetryNotice(state, key, "这个终端已经没有 agent 了，请重新选择") };
  }
  if (row.state === "working") {
    // 等核对的时候这一轮又忙起来了：写槽释放，出队的消息留在队首静默等下一次；手发按普通消息入队。
    releaseSlot(state, key, "write", opId);
    if (hand) {
      const queued = placeQueued(state, key, { id: hand.id, text: hand.text, at: hand.at }, "tail");
      const effects: SessionEffect[] = queued.ok
        ? [{ kind: "sendText", chatId: state.chatId, text: `已排队（第 ${queued.depth} 条），本轮结束后发送。发 /queue 可查看。` }]
        : [{ kind: "sendText", chatId: state.chatId, text: `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。` }];
      return { kind: "restored", effects };
    }
    return { kind: "restored", effects: queueRetryNotice(state, key, null) };
  }
  // 可以发送：出队的消息这时才移进在途（写槽仍由核对的操作 id 占着，发送沿用），
  // 步骤写盘成功后设 sent 并派发 sendTerminal。基线取核对到的行。
  const target = label.target;
  if (target.kind !== "terminal") {
    releaseSlot(state, key, "write", opId);
    return { kind: "restored", effects: queueRetryNotice(state, key, null) };
  }
  const ref: TerminalRef = { worktreeId: target.worktreeId, paneKey: target.paneKey, handle: row.handle ?? target.handle };
  const baseline: TurnBaseline = { kind: "terminal", stateStartedAt: row.stateStartedAt, lastMessage: row.lastAssistantMessage };
  const effect: Extract<SessionEffect, { kind: "sendTerminal" }> = {
    kind: "sendTerminal", opId,
    label: { kind: "send", generation: label.generation, target, runtimeId: null },
    ref, text: hand ? hand.text : "",
  };
  if (hand) {
    return { kind: "ready", inFlight: null, baseline, generation: label.generation, effect };
  }
  const queue = state.queue[key];
  const message = queue?.shift() ?? null;
  if (!message) {
    releaseSlot(state, key, "write", opId);
    return { kind: "restored", effects: [] };
  }
  if (queue !== undefined && queue.length === 0) delete state.queue[key];
  state.inFlight[key] = message;
  return { kind: "ready", inFlight: message, baseline, generation: label.generation, effect: { ...effect, text: message.text } };
}

// ───────── 发送结果 ─────────

/** 发送结果的结清（设计“发送结果”）：结清本操作不看标签；动 sent 只看当前绑定。 */
export function settleSend(
  state: SessionState,
  input: { key: string; opId: OpId; label: Extract<EffectLabel, { kind: "send" }>; result: SendResult },
): SessionEffect[] {
  const { key, opId, label, result } = input;
  const effects: SessionEffect[] = [];
  const ops = state.ops.get(key);
  const message = state.inFlight[key] ?? null;
  const bound = state.bound;
  const isCurrent = bound !== null && bound.generation === label.generation && targetKey(bound.target) === key;
  // 结清本操作：无论标签是否过期都释放写槽。
  releaseSlot(state, key, "write", opId);
  const clearSent = (): void => {
    if (isCurrent && bound && bound.sent !== null && bound.sent.opId === opId) bound.sent = null;
  };
  const report = (text: string): void => {
    effects.push({ kind: "sendText", chatId: state.chatId, text });
  };

  if (result.ok) {
    // ok：删在途；sent 留着等回合判定观察到回合开始（R2 接 live-replies）再清。
    if (message) {
      delete state.inFlight[key];
      if (ops) ops.retryNoticedFor = null;
    } else {
      report(OUTCOME_TEXT.accepted);
    }
    return effects;
  }
  if (result.reason === "not_connected" || result.reason === "incompatible") {
    if (message) {
      // 放回队首、撤销 sent、进入退避；同一条消息连续失败只提示一次。
      delete state.inFlight[key];
      (state.queue[key] ?? (state.queue[key] = [])).unshift(message);
      if (ops) {
        ops.backoffSeq = state.tickSeq;
        if (ops.retryNoticedFor !== message.id) {
          ops.retryNoticedFor = message.id;
          report(`排队的消息还没发出：${result.reason === "incompatible" ? CHAT_UNAVAILABLE_TEXT.incompatible : "Orca 暂时不可用"}。仍保留在队列中，稍后自动再试；/queue 可查看或清空。`);
        }
      }
    } else {
      report(result.reason === "incompatible" ? OUTCOME_TEXT.incompatible : OUTCOME_TEXT.not_connected);
    }
    clearSent();
    return effects;
  }

  // rejected / not_found / prompt_blocked / unknown：在途不再保留。
  if (message) delete state.inFlight[key];
  if (ops) ops.retryNoticedFor = null;
  // 排队的消息（在途记录里那条）说清楚是哪一条；手发的用通用结论。
  const queued = message !== null;
  const quote = (what: string): string => `排队消息「${headText(message!.text)}」${what}`;
  if (result.reason === "rejected") {
    report(queued ? quote("没有发出（Orca 拒绝了它）。") : OUTCOME_TEXT.rejected);
    clearSent();
  } else if (result.reason === "not_found" && label.target.kind === "chat") {
    report(queued ? quote("没有发出：这个 Chat 会话已不在。") : "这个 Chat 会话已不在，消息未发送。");
    clearSent();
    if (isCurrent && bound) {
      const dropped = dropTargetQueue(state, key);
      state.bound = null;
      const lost = droppedText(dropped);
      effects.push({ kind: "sendText", chatId: state.chatId, text: `这个 Chat 会话已不在，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。` });
      effects.push({ kind: "showPicker", chatId: state.chatId });
    }
  } else if (result.reason === "not_found") {
    report(queued ? quote("没有发出（目标已不存在）。") : OUTCOME_TEXT.not_found);
    clearSent();
  } else if (result.reason === "prompt_blocked") {
    report(OUTCOME_TEXT.prompt_blocked);
    clearSent();
  } else {
    // unknown：可能已提交。删在途、保留 sent 继续观察、报告不确定、不重发。
    report(queued ? quote(`不确定是否送达，请看${label.target.kind === "chat" ? " Orca" : "终端"}。`) : OUTCOME_TEXT.unknown);
  }
  return effects;
}

/** 排队消息的报告里引用正文时截断（与 session 的 head 一致）。 */
function headText(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 30 ? `${line.slice(0, 30)}…` : line;
}

// ───────── 关闭 ─────────

/** 关闭效果的结果（Chat closeChat 与终端 closeTerminal 的并集）。 */
export type CloseOutcome =
  | { ok: true }
  | { ok: false; reason: "not_found" | "gone" | "unknown" | "not_connected" | "incompatible" | "still_running" | "rejected" | "failed"; detail?: string };

/** /close 受理：切换核对进行中拒绝；已在关闭中或写槽被占当场拒绝（不排队等待）；否则设 closing、占写槽、登记关闭效果。 */
export function startClose(
  state: SessionState,
  input: { target: Target; opId: OpId; runtimeId: string | null },
): { ok: true; effects: SessionEffect[] } | { ok: false; reason: "switching" | "closing" | "busy" | "unavailable"; effects: SessionEffect[] } {
  const { target, opId, runtimeId } = input;
  const key = targetKey(target);
  const ops = opsOf(state, key);
  if (state.switching !== null) {
    return { ok: false, reason: "switching", effects: [{ kind: "sendText", chatId: state.chatId, text: "切换中，请稍后再关闭。" }] };
  }
  if (ops.closing !== null) {
    // 上一个 /close 还在等结果（closing 占着写槽）：文案与现有实现一致。
    return {
      ok: false, reason: "closing",
      effects: [{ kind: "sendText", chatId: state.chatId, text: target.kind === "chat" ? "这个 Chat 正在关闭，请稍候。" : "这个终端正在关闭，请稍候。" }],
    };
  }
  if (ops.writeSlot !== null) {
    return { ok: false, reason: "busy", effects: [{ kind: "sendText", chatId: state.chatId, text: "正在发送，稍后再关" }] };
  }
  if (target.kind === "chat" && state.availability !== "available") {
    return { ok: false, reason: "unavailable", effects: [{ kind: "sendText", chatId: state.chatId, text: `没能关闭这个 Chat：${CHAT_UNAVAILABLE_TEXT[state.availability]}。绑定保留。` }] };
  }
  if (target.kind === "terminal" && !state.connected) {
    return { ok: false, reason: "unavailable", effects: [{ kind: "sendText", chatId: state.chatId, text: "Orca 未连接，关不了终端。" }] };
  }
  ops.closing = opId;
  ops.writeSlot = opId;
  const effects: SessionEffect[] = target.kind === "chat"
    ? [{ kind: "closeChat", opId, label: { kind: "close", target, runtimeId }, sessionId: target.sessionId }]
    : [{ kind: "closeTerminal", opId, label: { kind: "close", target, runtimeId: null }, handle: target.handle }];
  return { ok: true, effects };
}

/**
 * 关闭结果的结清（设计“关闭”）：
 * - 成功、not_found、gone → 丢弃该目标队列与在途、记“已关闭”；仍是当前绑定就解绑并回选择卡；
 * - unknown → 同样丢弃并列出丢掉的消息（用户本意是关闭，自动出队会把它拉起来）、
 *   记“已关闭”；仍是当前绑定也解绑并回选择卡；
 * - 确定失败 → 清 closing、释放写槽，队列保留，报告原因。
 *
 * `mustPersist`：丢弃队列与解绑必须落盘才算生效。步骤据此写盘；写盘失败时内存照常
 * 生效（不再出队、不再发送），markSaveRetry 置位，之后每个成功 tick 重试写盘直到成功。
 */
export function settleClose(
  state: SessionState,
  input: { opId: OpId; label: Extract<EffectLabel, { kind: "close" }>; result: CloseOutcome },
): { effects: SessionEffect[]; mustPersist: boolean } {
  const { opId, label, result } = input;
  const key = targetKey(label.target);
  const ops = opsOf(state, key);
  const effects: SessionEffect[] = [];
  const bound = state.bound;
  const isCurrent = bound !== null && targetKey(bound.target) === key;

  // 结清本操作：closing 与写槽，无论结果如何。
  if (ops.writeSlot === opId) ops.writeSlot = null;
  if (ops.closing === opId) ops.closing = null;

  if (!result.ok && result.reason !== "not_found" && result.reason !== "gone") {
    if (result.reason === "unknown") {
      // 结果不确定：按已关闭处理，丢弃队列并逐条列出。
      const dropped = dropTargetQueue(state, key);
      ops.closed = true;
      const lost = droppedText(dropped);
      if (isCurrent && bound) {
        state.bound = null;
        effects.push({ kind: "sendText", chatId: state.chatId, text: `关闭结果不确定，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。` });
        effects.push({ kind: "showPicker", chatId: state.chatId });
      } else {
        effects.push({ kind: "sendText", chatId: state.chatId, text: "关闭结果不确定，按已关闭处理；当前已绑定别的目标，没有改动它。" });
        if (lost) effects.push({ kind: "sendText", chatId: state.chatId, text: lost });
      }
      return { effects, mustPersist: true };
    }
    // 确定失败：队列保留、绑定不动，报告原因。
    const name = label.target.kind === "chat" ? "Chat" : "终端";
    if (result.reason === "still_running") {
      effects.push({ kind: "sendText", chatId: state.chatId, text: `关闭请求已经发出，但 Orca 报告进程仍在运行${detailOf(result.detail)}。绑定保留，可以稍后再发 /close。` });
    } else if (result.reason === "not_connected" || result.reason === "incompatible") {
      const text = label.target.kind === "chat"
        ? `没能关闭这个 Chat：${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。绑定保留。`
        : "Orca 未连接，关不了终端。";
      effects.push({ kind: "sendText", chatId: state.chatId, text });
    } else {
      effects.push({ kind: "sendText", chatId: state.chatId, text: `没能关闭这个${name}${detailOf(result.detail ?? result.reason)}。绑定保留。` });
    }
    return { effects, mustPersist: false };
  }

  // 成功、not_found、gone：丢弃该目标的队列与在途、记“已关闭”。
  const dropped = dropTargetQueue(state, key);
  ops.closed = true;
  const cause = result.ok
    ? (label.target.kind === "chat" ? "已关闭当前 Chat" : "已关闭当前终端")
    : (label.target.kind === "chat" ? "要关闭的 Chat 已经不存在" : "要关闭的终端已经不存在");
  const lost = droppedText(dropped);
  if (isCurrent && bound) {
    state.bound = null;
    effects.push({ kind: "sendText", chatId: state.chatId, text: `${cause}，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。` });
    effects.push({ kind: "showPicker", chatId: state.chatId });
  } else {
    effects.push({ kind: "sendText", chatId: state.chatId, text: `${cause}；当前已绑定别的目标，没有改动它。` });
    if (lost) effects.push({ kind: "sendText", chatId: state.chatId, text: lost });
  }
  return { effects, mustPersist: true };
}

/**
 * “已关闭”的清除条件之一（R2 的 tick 步骤调用）：快照差分里它先消失过、再重新出现
 * （previous === null && next !== null）才清；关闭前已在途的轮询里它仍在（previous 非
 * null），不算重新出现。
 */
export function reopenOnSnapshot(state: SessionState, key: string, previous: TargetSummary | null, next: TargetSummary | null): void {
  if (previous !== null || next === null) return;
  const ops = state.ops.get(key);
  if (ops) ops.closed = false;
}

/** “已关闭”的清除条件之二：本进程重新启动了这个目标（R2 的启动流程调用）。 */
export function reopenTarget(state: SessionState, key: string): void {
  const ops = state.ops.get(key);
  if (ops) ops.closed = false;
}

/** 丢弃一个目标的队列与在途记录，返回丢掉的消息。 */
function dropTargetQueue(state: SessionState, key: string): QueuedMessage[] {
  const dropped = state.queue[key] ?? [];
  delete state.queue[key];
  delete state.inFlight[key];
  const ops = state.ops.get(key);
  if (ops) ops.retryNoticedFor = null;
  return dropped;
}

// ───────── 切换 ─────────

/** 切换核对的效果结果（R2 的步骤按核对的实际经过填写）。 */
export interface SwitchCheckResult {
  ok: boolean;
  /** 读到的视图（核对读了才有）；Chat 只查快照没读时为 null，采纳后按“未知”处理。 */
  view: TargetView | null;
  why?: "not-connected" | "terminal-starting" | "terminal-gone" | "chat-gone" | "chat-unavailable" | "create-failed";
}

/** 切换核对结果的采纳（设计“切换”）。 */
export type SwitchAdoption =
  /** 不是最新的切换操作（被更新的切换取代或绑定已没了）：只结清，不动状态。 */
  | { kind: "stale" }
  | { kind: "failed"; effects: SessionEffect[] }
  | { kind: "adopted"; previous: BoundView | null; effects: SessionEffect[] };

/**
 * 受理一次切换：记下“切换进行中”。已在切换中也照常受理——新的切换取代旧的
 * （旧的核对结果回来只结清、什么都不清）。
 */
export function startSwitch(
  state: SessionState,
  input: { target: Target; opId: OpId },
): { ok: true } | { ok: false; reason: "closed" } {
  if (opsOf(state, targetKey(input.target)).closed) return { ok: false, reason: "closed" };
  state.switching = { target: input.target, opId: input.opId };
  return { ok: true };
}

/**
 * 采纳规则：核对成功、操作 id 仍是最新的切换、目标未被标记“已关闭”，才递增代次、
 * 把旧 BoundView 的卡片置为过期、建新的 BoundView（视图用核对结果作基线）。
 * 核对失败时，只有结果的操作 id 仍是当前“切换进行中”记下的那个，才清掉这个标记
 * 并保留原绑定；被更新的切换取代的旧结果什么都不清（先点 B 再点 C，B 的结果先
 * 回来，C 的“切换进行中”保持不变）。
 */
export function settleSwitchCheck(
  state: SessionState,
  input: { opId: OpId; target: Target; result: SwitchCheckResult },
): SwitchAdoption {
  const { opId, target, result } = input;
  const switching = state.switching;
  if (!switching || switching.opId !== opId) return { kind: "stale" };
  state.switching = null;
  if (!result.ok || opsOf(state, targetKey(target)).closed) {
    const text = !result.ok
      ? (result.why === "not-connected" ? "未切换：Orca 未连接，保留原绑定。"
        : result.why === "terminal-starting" ? "未切换：目标终端还在启动，请稍后再试，保留原绑定。"
        : result.why === "terminal-gone" ? "未切换：目标终端不存在，保留原绑定。"
        : result.why === "chat-gone" ? "未切换：找不到这个 Chat 会话，保留原绑定。"
        : result.why === "create-failed" ? "未能启动或新开这个目标，保留原绑定。"
        : "未切换：Chat 接口不可用，核对不了这个会话，保留原绑定。")
      : "未切换：这个目标刚刚被关闭，保留原绑定。";
    return { kind: "failed", effects: [{ kind: "sendText", chatId: state.chatId, text }] };
  }
  const previous = state.bound;
  state.generation += 1;
  state.bound = {
    target,
    generation: state.generation,
    view: result.view ?? "unknown",
    sent: null,
    interrupt: null,
    turn: null,
    requests: new Map(),
    readFailures: 0,
    readFailureNotified: false,
    lastMessage: null,
    finalWait: null,
    endedTurnIds: new Set(),
    baselineTurnId: null,
    attention: null,
  };
  const effects: SessionEffect[] = previous !== null
    ? [{ kind: "expireCards", turn: previous.turn, requests: [...previous.requests.values()] }]
    : [];
  return { kind: "adopted", previous, effects };
}

// ───────── 终端按键 ─────────

/** 按键入队（点击受理时）：写槽空闲时逐个发出。 */
export function pushPendingKey(state: SessionState, key: string, pending: PendingKey): void {
  opsOf(state, key).pendingKeys.push(pending);
}

/**
 * 取队首按键：写槽空闲才取；占写槽登记“刷新终端”效果（从登记起就占着，直到
 * 发键与读画面结束或比对失败才释放），结果回来由 checkPendingKey 比对后才发键。
 */
export function takePendingKey(
  state: SessionState,
  key: string,
  opId: OpId,
): { pending: PendingKey; effects: SessionEffect[] } | null {
  const ops = state.ops.get(key);
  if (!ops || ops.pendingKeys.length === 0 || ops.writeSlot !== null) return null;
  const pending = ops.pendingKeys.shift()!;
  if (!claimSlot(state, key, "write", opId)) return null;
  return {
    pending,
    effects: [{
      kind: "refreshTerminal", opId,
      label: { kind: "keyCheck", generation: pending.generation, target: { kind: "terminal", worktreeId: pending.ref.worktreeId, paneKey: pending.ref.paneKey, handle: pending.ref.handle } },
      ref: pending.ref,
    }],
  };
}

/**
 * 刷新结果与按键比对（设计“终端按键”）：绑定代次未变、终端仍在该提示
 * （状态与 stateStartedAt 等于按键记下的值）才登记发键，发完由步骤再读画面、
 * 之后释放写槽取下一个；不一致就不发、释放写槽，并作废剩余同提示的按键。
 */
export function checkPendingKey(
  state: SessionState,
  input: { key: string; opId: OpId; pending: PendingKey; row: TerminalSummary | null },
): { action: "send" | "drop"; effects: SessionEffect[] } {
  const { key, opId, pending, row } = input;
  const ops = opsOf(state, key);
  const bound = state.bound;
  const generationOk = bound !== null && bound.generation === pending.generation && targetKey(bound.target) === key;
  const promptOk = row !== null && row.state === pending.state && row.stateStartedAt === pending.stateStartedAt;
  if (!generationOk || !promptOk) {
    // 不发、释放写槽，并作废剩余同提示的按键。
    releaseSlot(state, key, "write", opId);
    ops.pendingKeys = ops.pendingKeys.filter((p) => !(p.state === pending.state && p.stateStartedAt === pending.stateStartedAt));
    return { action: "drop", effects: [] };
  }
  // 发键沿用同一个操作 id：写槽从刷新起一直占着，到发键与读画面结束（R2 调 releaseSlot）。
  return {
    action: "send",
    effects: [{
      kind: "sendKey", opId,
      label: { kind: "keyCheck", generation: pending.generation, target: { kind: "terminal", worktreeId: pending.ref.worktreeId, paneKey: pending.ref.paneKey, handle: pending.ref.handle } },
      ref: pending.ref, key: pending.key,
    }],
  };
}

// ───────── 打断收尾 ─────────

/** Chat 打断（cancelChat）结果的结清（设计“打断收尾”）：结清本操作不看标签。 */
export function settleCancel(
  state: SessionState,
  input: { key: string; opId: OpId; label: Extract<EffectLabel, { kind: "cancel" }>; result: ChatResult & { cancelled?: boolean } },
): SessionEffect[] {
  const { key, opId, label, result } = input;
  const effects: SessionEffect[] = [];
  releaseSlot(state, key, "write", opId);
  const bound = state.bound;
  const isCurrent = bound !== null && bound.generation === label.generation && targetKey(bound.target) === key;
  const interrupt = bound?.interrupt ?? null;
  if (!isCurrent || !bound || !interrupt) return effects;
  if (result.ok) {
    if (result.cancelled === false) {
      // 受理时那一轮已经结束：不再等，提示一次；消息在队首，下一轮空闲就发出。
      bound.interrupt = null;
      effects.push({ kind: "sendText", chatId: state.chatId, text: "打断没有生效，已排队，本轮结束后发送。" });
      return effects;
    }
    // 受理：等受理时的回合结束（R2 观察到回合结束时清掉）；周期数从现在起计。
    interrupt.cancelDone = true;
    return effects;
  }
  if (result.reason === "gone") {
    // 会话不在了：解绑并丢弃该目标队列。
    const dropped = dropTargetQueue(state, key);
    bound.interrupt = null;
    state.bound = null;
    const lost = droppedText(dropped);
    effects.push({ kind: "sendText", chatId: state.chatId, text: `这个 Chat 会话已不在，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。` });
    effects.push({ kind: "showPicker", chatId: state.chatId });
    return effects;
  }
  if (result.reason === "incompatible") {
    bound.interrupt = null;
    effects.push({ kind: "sendText", chatId: state.chatId, text: `打断没有生效，已排队：${CHAT_UNAVAILABLE_TEXT.incompatible}。接口恢复且本轮结束后发送。` });
    return effects;
  }
  // not_connected、unknown（超时）等：取消没有把握。消息一直在队首，提示一次。
  bound.interrupt = null;
  effects.push({ kind: "sendText", chatId: state.chatId, text: "打断没有生效，已排队，本轮结束后发送。" });
  return effects;
}

/** 终端 Esc 结果的结清：与 Chat 打断同理，没有 gone 一类（终端在不在由核对判断）。 */
export function settleEsc(
  state: SessionState,
  input: { key: string; opId: OpId; label: Extract<EffectLabel, { kind: "cancel" }>; result: SendResult },
): SessionEffect[] {
  const { key, opId, label, result } = input;
  const effects: SessionEffect[] = [];
  releaseSlot(state, key, "write", opId);
  const bound = state.bound;
  const isCurrent = bound !== null && bound.generation === label.generation && targetKey(bound.target) === key;
  if (!isCurrent || !bound?.interrupt) return effects;
  if (result.ok) {
    // Esc 送到了：等状态离开 working（R2 观察到时清掉）；周期数从现在起计。
    bound.interrupt.cancelDone = true;
    return effects;
  }
  bound.interrupt = null;
  effects.push({ kind: "sendText", chatId: state.chatId, text: "打断没有生效，已排队，本轮结束后发送。" });
  return effects;
}

// ───────── 周期与读取 ─────────

/**
 * 成功 tick：记录序号与可用性、清掉到期的退避（“至少等到下一个在此之后开始的
 * 成功 tick”——seq 由适配层在周期开始时分配，比退避记下的序号大即为之后开始的）；
 * 打断等待的周期数在这里推进，计满提示一次。
 */
export function onTick(state: SessionState, seq: number, availability: ChatAvailability): SessionEffect[] {
  state.tickSeq = Math.max(state.tickSeq, seq);
  state.availability = availability;
  state.connected = true;
  for (const ops of state.ops.values()) {
    if (ops.backoffSeq !== null && seq > ops.backoffSeq) ops.backoffSeq = null;
  }
  const effects: SessionEffect[] = [];
  const bound = state.bound;
  if (bound?.interrupt && bound.interrupt.cancelDone) {
    bound.interrupt.polls += 1;
    if (bound.interrupt.polls >= INTERRUPT_WAIT_POLLS) {
      bound.interrupt = null;
      effects.push({ kind: "sendText", chatId: state.chatId, text: "打断没有生效，已排队，本轮结束后发送。" });
    }
  }
  return effects;
}

/** 失败的 tick：CLI 不算连通（终端出队被挡住）。 */
export function onTickFailed(state: SessionState): void {
  state.connected = false;
}

/**
 * 状态未知期间读回合失败：计数；连续第 READ_FAILURE_NOTICE_POLLS 次提示一次
 * （成功一次就归零，启动重试不清零——那是 R2 的重试循环，不经过这里）。
 */
export function noteReadFailure(state: SessionState, code?: string): SessionEffect[] {
  const bound = state.bound;
  if (!bound || bound.target.kind !== "chat" || bound.view !== "unknown") return [];
  bound.readFailures += 1;
  if (bound.readFailures < READ_FAILURE_NOTICE_POLLS || bound.readFailureNotified) return [];
  bound.readFailureNotified = true;
  const why = code ? `（${code}）` : "";
  return [{ kind: "sendText", chatId: state.chatId, text: `读取会话状态失败${why}，排队的消息暂不发送，请到 Orca 查看` }];
}

/** 读到回合：失败计数与提示位清零。 */
export function noteReadSuccess(state: SessionState): void {
  const bound = state.bound;
  if (!bound) return;
  bound.readFailures = 0;
  bound.readFailureNotified = false;
}

// ───────── 小工具 ─────────

/** 丢掉排队消息的报告（与现在的格式一致）。 */
export function droppedText(dropped: QueuedMessage[]): string {
  if (dropped.length === 0) return "";
  const heads = dropped.map((q) => q.text.replace(/\s+/g, " ").slice(0, 20)).join("｜");
  return `丢掉 ${dropped.length} 条排队消息：${heads}`;
}

function detailOf(detail: string | undefined): string {
  return detail ? `（${detail}）` : "";
}
