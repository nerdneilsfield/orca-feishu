import { randomBytes } from "node:crypto";
import type {
  Binding,
  CardResponse,
  ChatRequest,
  ChatResult,
  ChatSummary,
  ChatTurnView,
  DeliveryState,
  IncomingCardAction,
  IncomingText,
  OrcaPort,
  PersistedState,
  PendingShellCommand,
  QueuedMessage,
  ReplyView,
  SendResult,
  SessionController,
  SessionDeps,
  ShellJob,
  StatusChange,
  Target,
  TerminalRef,
  TerminalSummary,
  TickEvent,
  ToastType,
  WorkspaceSummary,
} from "./contracts.js";
import { CHAT_UNAVAILABLE_TEXT, isTerminalSummary, PHASE, RECORD_LIMIT, SHELL_JOB_LIMIT, targetKey } from "./contracts.js";
import { createExecutor, type EffectDone, type Executor, type StepContext } from "./executor.js";
import {
  applySendDecision,
  canAdvance,
  checkPendingKey,
  claimDequeue,
  claimSlot,
  clearQueue,
  decideSend,
  emptySessionState,
  type AttentionCard,
  type EffectLabel,
  type HandMessage,
  type OpId,
  type PendingKey,
  type RequestCard,
  type SessionEffect,
  type SessionEvent,
  type SessionState,
  type SwitchCheckResult,
  type TurnBaseline,
  type TurnCard,
  loadBoundView,
  markSaveRetry,
  markSaved,
  markSentAtDispatch,
  noteReadFailure,
  noteReadSuccess,
  onTick as ruleOnTick,
  onTickFailed,
  opsOf,
  OUTCOME_TEXT,
  droppedText,
  headLine,
  isForAgent,
  planTerminalSend,
  releaseSlot,
  reopenOnSnapshot,
  reopenTarget,
  settleCancel,
  type CloseOutcome,
  settleClose,
  settleEsc,
  settleSend,
  settleSwitchCheck,
  sendBaseline,
  startClose,
  startSwitch,
  takePendingKey,
  undoClaim,
} from "./state.js";
import {
  type TokenMaker,
  chatClearedView,
  chatFinalView,
  chatReplyView,
  expiredReplyView,
  isPromptState,
  newAttention,
  renderRequestCard,
  requestCardOf,
  respondNote,
  SCREEN_LINES,
  terminalEndedView,
  terminalFinalView,
  terminalProgressView,
  terminalTurnView,
  turnEnded,
  writeIntervalElapsed,
} from "./live-replies.js";
import { noticeKey, unboundNotice } from "./notifications.js";
import { readChatHistoryPage, readHistory, type ChatHistoryPosition, type HistoryPosition } from "./history.js";
import { describeRisk } from "./shell.js";
import { idHint, logError, logInfo } from "./log.js";

// channel 负责外部输入校验；这里负责全部会话状态。状态只在执行器的步骤里改：
// 步骤只读写内存，持久状态有变化时写一次盘；一切外部 I/O（Orca、飞书、shell）都是效果，
// 结果作为 effectDone 事件回到执行器（docs/plans/2026-11-25-session-executor.md）。

/** 写卡串行链的单次上限：超时后放行下一张卡，不让一次挂起的 API 阻断所有卡片。 */
const CARD_WRITE_TIMEOUT_MS = 10_000;
/** done 之后 lastAssistantMessage 最多再等几个轮询周期，之后走画面兜底。 */
const FINAL_WAIT_POLLS = 3;
/** 已发出之后，快照一直没观察到这次发送：过这么多周期就按本轮结束收尾。 */
const UNOBSERVED_POLLS = 5;
/** 结果回传的正文上限。完整日志留在文件里，正文只给结论。 */
const SHELL_LOG_TAIL = 3000;
/** 后台任务的结果轮询周期，默认 2 秒。 */
const SHELL_POLL_MS_DEFAULT = 2_000;
/** 回复卡节流的默认间隔。 */
const WRITE_INTERVAL_MS_DEFAULT = 1_000;
/** navigationCards 的容量：帮卡/历史卡不需要无限记。 */
const NAVIGATION_CARD_LIMIT = 32;

/** 一个操作在执行器外的附加记录：效果结果按它回 toast、记 deliveries、写卡、取上下文。 */
interface OpRecord {
  respond?: (r: CardResponse) => void;
  /** 这条发送对应的飞书 messageId：结果回来记 deliveries。 */
  messageId?: string;
  /** 终端按键：比对失败或发完时回 toast 用。 */
  pending?: PendingKey;
  /** 发键之后的读画面结束时要释放的写槽。 */
  releaseWrite?: OpId;
  /** 审批/提问应答：结果写卡与 toast 用。 */
  request?: RequestCard;
  option?: { optionId: string; label: string };
  /** shell 效果对应的任务；killConfirm 表示这是 kill 前的死活确认。 */
  job?: ShellJob;
  killConfirm?: boolean;
  /** 危险命令的确认卡：发送失败时按这个 id 清掉 pending 并报告。 */
  shellConfirm?: string;
  /** 回复卡收尾：写卡失败时把正文并进提醒；成功只发短句。 */
  finalize?: { reminder: string; view: ReplyView; chatId: string };
  /** 回复卡写效果对应的回合（进展写卡）。 */
  turn?: TurnCard;
  /** 读画面收尾/进展：发起时的那张回复卡，结果回来只用于它，不写到新回合的卡上。 */
  screenTurn?: TurnCard | null;
  /** 收尾兜底画面：发起收尾时的那一行（新回合开始后仍用它组装旧回合的最终卡）。 */
  screenRow?: TerminalSummary;
  /** 需要处理卡的建卡效果：过期时拿到 messageId 后补写。 */
  attention?: AttentionCard;
  /** 会话卡写竞争：写卡时号已被更新的点击取代就丢弃。 */
  epoch?: number;
  /** 切换/启动类的目标与摘要。 */
  target?: Target;
  created?: boolean;
  /** 只读查询发起时的绑定代次：结果回来代次变了就丢弃。 */
  generation?: number;
  workspaceId?: string;
  agent?: string;
  page?: number;
  pickerRev?: number;
  /** 就地更新的那张卡的 messageId（第二层选择卡、agent 列表、切换后改成当前目标）。 */
  cardMessageId?: string | null;
  /** 通用文本上下文（如 /new 的名字）。 */
  text?: string;
  /** 回复卡“取消”按钮的点击（与打断的 cancelChat 区分）。 */
  cancelButton?: boolean;
  /** 终端按键的两阶段：refresh（刷新核对）或 send（发键完成）。 */
  keyPhase?: "refresh" | "send";
  history?: { chat: boolean; position: HistoryPosition | null; chatPosition: ChatHistoryPosition | null };
}

/** 切换核对效果的返回：终端核对或 Chat 快照/回合读取的结果。 */
interface SwitchProbe {
  ok: boolean;
  why?: SwitchCheckResult["why"];
  terminal?: TerminalSummary | null;
  chat?: ChatSummary | null;
  view?: ChatTurnView | null;
}

function toast(type: ToastType, content: string): CardResponse {
  return { toast: { type, content } };
}

function short(id: string): string {
  return `…${id.slice(-6)}`;
}

function logErr(scope: string, err: unknown, sensitive: readonly string[] = []): void {
  logError("session.failed", err, { scope }, sensitive);
}

/** CLI 的错误详情压成一行、限长，用在给用户看的句子里。 */
function detailLine(detail: string): string {
  const line = detail.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

const BEHAVIOR_LABEL: Record<PersistedState["sendBehavior"], string> = {
  queue: "排队（本轮结束后再发）",
  steer: "插入（直接发到正在跑的终端）",
  interrupt: "打断（先发 Esc，轮次停下后再发；没停下就排队）",
};

function isSendResult(value: unknown): value is SendResult {
  return typeof value === "object" && value !== null && "ok" in value;
}

function isChatResult(value: unknown): value is ChatResult {
  return typeof value === "object" && value !== null && "ok" in value;
}

/** 效果结果里的终端行：形状对得上才算，unknown 不会混进来。 */
function asTerminalSummary(value: unknown): TerminalSummary | null {
  return typeof value === "object" && value !== null && "paneKey" in value ? value as TerminalSummary : null;
}

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const { ownerOpenId, store: storeDep, orca, feishu, cards } = deps;
  const now = deps.now ?? Date.now;
  const newToken: TokenMaker = deps.newToken ?? (() => randomBytes(8).toString("hex"));
  const writeInterval = deps.cardWriteIntervalMs ?? WRITE_INTERVAL_MS_DEFAULT;
  const shellPollMs = deps.shellPollMs ?? SHELL_POLL_MS_DEFAULT;

  const persisted: PersistedState = await storeDep.load();
  /** 会话状态（执行器内唯一可变）：queue / inFlight 与持久状态共享同一引用。 */
  const state: SessionState = {
    ...emptySessionState(),
    queue: persisted.queue,
    inFlight: persisted.inFlight,
    sendBehavior: persisted.sendBehavior,
    chatId: persisted.binding?.chatId ?? "",
  };
  // 执行器构造时（channel.start 之前）就把磁盘上的绑定装成 view "unknown"：任何早到的文字都按忙处理。
  if (persisted.binding?.target) loadBoundView(state, persisted.binding.target);
  let binding: Binding = persisted.binding ?? {
    chatId: "",
    openId: ownerOpenId,
    target: null,
    bindingRevision: 0,
    pickerMessageId: null,
    pickerRevision: 0,
    pickerWorkspaceId: null,
  };

  // ---- 内存态（不持久化；只在步骤里改）----
  const opRecords = new Map<OpId, OpRecord>();
  /** 帮卡 / 总览 / 历史这类卡的点击校验。 */
  const navigationCards = new Map<string, { generation: number; chatId: string }>();
  /** position 是终端的翻页位置（只有画面时为 null）；chatPosition 是 Chat 的，终端为 null。 */
  let history: { position: HistoryPosition | null; chatPosition: ChatHistoryPosition | null; messageId: string; chatId: string } | null = null;
  /** 第二层选择卡上每个终端的引用：点“切换”时不必再跑一次 terminal list。 */
  let terminalRefs: ReadonlyMap<string, TerminalRef> = new Map();
  /** 选择、刷新、翻页画的是同一张卡：点击时同步取号，写卡前号变了就丢弃。 */
  let sessionCardEpoch = 0;
  /** 回复卡写协调器：每秒最多一次、只写最新内容（节流由 cardDue 事件驱动）。 */
  const writer: {
    /** 待写记录按回复卡（回合）分开：新回合的进展不覆盖上一回合还没写出的终态与完成提醒。 */
    pending: Map<TurnCard, { turn: TurnCard; view: ReplyView; finalize?: { reminder: string; view: ReplyView; chatId: string } }>;
    writing: boolean; lastWriteAt: number; timer: ReturnType<typeof setTimeout> | null;
  } = { pending: new Map(), writing: false, lastWriteAt: -Infinity, timer: null };
  /** 飞书卡片写串行链：同一张卡的更新不会乱序落，一次挂住的 API 只拖住兜底时长。 */
  let cardChain: Promise<unknown> = Promise.resolve();
  /** shell 轮询定时器：只投递事件。 */
  let shellPoll: ReturnType<typeof setInterval> | null = null;
  let shellSeq = 0;
  let closed = false;
  /** startup 事件是否已处理：之前不派发读取、不出队。 */
  let startupDone = false;
  /** 本进程启动前落盘的在途记录（构造时快照）；stepStartup 只清这些。 */
  const startupLeftovers: Array<[string, QueuedMessage]> = Object.entries(state.inFlight);
  /** 同一任务的 shell 轮询还没回来：不发下一轮。 */
  const shellPolling = new Set<string>();

  // ---- 快照查询（同步内存，不是 I/O；步骤里随时可用）----

  function rowOf(paneKey: string): TerminalSummary | null {
    for (const w of orca.listWorkspaces()) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  function chatSummaryOf(sessionId: string): ChatSummary | null {
    for (const w of orca.listWorkspaces()) {
      const found = w.chats.find((c) => c.sessionId === sessionId);
      if (found) return found;
    }
    return null;
  }

  function workspaceOf(target: Target): WorkspaceSummary | null {
    return orca.listWorkspaces().find((w) => w.id === target.worktreeId) ?? null;
  }

  function boundTitle(): string {
    const bound = state.bound;
    if (!bound) return "Chat";
    if (bound.target.kind === "chat") return chatSummaryOf(bound.target.sessionId)?.title ?? "Chat";
    return (bound.view !== "unknown" && bound.view.kind === "terminal" ? bound.view.row.title : rowOf(bound.target.paneKey)?.title) ?? "Chat";
  }

  // ---- 飞书输出 ----

  function writeCard(work: () => Promise<unknown>): Promise<unknown> {
    const run = cardChain.then(work, work);
    cardChain = run.catch(() => undefined);
    // 一次挂住的写不能把之后所有写卡都排到天荒地老；SDK 自身的 20 秒超时兜底。
    return Promise.race([run, new Promise<unknown>((resolve) => setTimeout(() => resolve(undefined), CARD_WRITE_TIMEOUT_MS))]);
  }

  async function safeSendText(chatId: string, text: string): Promise<void> {
    try {
      await feishu.sendText(chatId, text);
    } catch (err) {
      logErr(`sendText to ${short(chatId)}`, err, [text]);
    }
  }

  function notice(ctx: StepContext<EffectLabel>, chatId: string, text: string): void {
    ctx.effect({ opId: ctx.nextOpId(), label: { kind: "notice" }, run: () => safeSendText(chatId, text) });
  }

  /** 登记一个写卡效果（走写卡链，保证同卡顺序）。run 返回建卡时的 messageId。 */
  function cardEffect(
    ctx: StepContext<EffectLabel>,
    purpose: import("./state.js").CardPurpose,
    run: () => Promise<unknown>,
    record?: OpRecord,
  ): OpId {
    const opId = ctx.nextOpId();
    if (record) opRecords.set(opId, record);
    ctx.effect({ opId, label: { kind: "card", purpose }, run: () => writeCard(run) });
    return opId;
  }

  function rememberNavigation(messageId: string, chatId: string): void {
    navigationCards.set(messageId, { generation: state.generation, chatId });
    if (navigationCards.size > NAVIGATION_CARD_LIMIT) navigationCards.delete(navigationCards.keys().next().value!);
  }

  // ---- 持久状态落盘与绑定同步 ----

  function save(): Promise<void> {
    return storeDep.save(persisted);
  }

  /** 内存里的去重表也要封顶：只在落盘时裁剪会让长时间运行越走越慢。 */
  function trimInMemory(): void {
    const deliveries = Object.keys(persisted.deliveries);
    if (deliveries.length > RECORD_LIMIT) {
      for (const key of deliveries.slice(0, deliveries.length - RECORD_LIMIT)) delete persisted.deliveries[key];
    }
    if (persisted.notified.length > RECORD_LIMIT) persisted.notified.splice(0, persisted.notified.length - RECORD_LIMIT);
  }

  /** 记下投递结果，返回给用户看的结论。 */
  function recordDelivery(messageId: string, result: SendResult): string {
    const delivery: DeliveryState = result.ok ? "accepted" : result.reason === "unknown" ? "unknown" : "rejected";
    persisted.deliveries[messageId] = { state: delivery, at: now() };
    trimInMemory();
    return result.ok ? "accepted" : result.reason;
  }

  function ensureBinding(chatId: string): void {
    if (binding.chatId === "") binding.chatId = chatId;
    if (state.chatId === "") state.chatId = chatId;
  }

  /** 绑定翻转（采纳/解绑）后同步到持久记录；步骤随后写盘。 */
  function syncBinding(target: Target | null, picker?: { messageId: string | null; revision?: number }): void {
    binding.target = target;
    binding.bindingRevision += 1;
    if (picker) {
      binding.pickerMessageId = picker.messageId;
      if (picker.revision !== undefined) binding.pickerRevision = picker.revision;
    }
    persisted.binding = { ...binding };
  }

  /**
   * 绑定的目标保不住了：清掉绑定和它的队列，回选择卡并说明原因。
   * expected 非空时只在当前绑定仍是这个目标时才动：关一个终端期间切到了别的，不能误伤那一个。
   */
  async function loseBinding(ctx: StepContext<EffectLabel>, cause: string, expected?: Target): Promise<void> {
    const bound = state.bound;
    if (!bound) return;
    if (expected && targetKey(bound.target) !== targetKey(expected)) return;
    expireAllCards(ctx, cause);
    const key = targetKey(bound.target);
    const dropped = persisted.queue[key] ?? [];
    delete persisted.queue[key];
    delete persisted.inFlight[key];
    state.bound = null;
    syncBinding(null);
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
    const chatId = state.chatId;
    const lost = droppedText(dropped);
    notice(ctx, chatId, `${cause}，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。`);
    sendPickerCard(ctx, chatId, 0);
  }

  /** 把当前绑定还开着的卡片全部置为过期（切换/解绑/会话丢失时）。 */
  function expireAllCards(ctx: StepContext<EffectLabel>, reason: string): void {
    const bound = state.bound;
    if (!bound) return;
    const t = bound.turn && !bound.turn.sealed ? bound.turn : null;
    if (t) {
      t.sealed = true;
      writeReplyCardNow(ctx, t, expiredReplyView(t.view, reason, now()));
    }
    for (const card of bound.requests.values()) {
      if (card.state !== "open") continue;
      card.state = "expired";
      card.note ??= reason;
      if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
    }
    const attention = bound.attention;
    if (attention && !attention.expired) {
      attention.expired = true;
      if (attention.messageId) {
        cardEffect(ctx, "attention", () => feishu.updateCard(attention.messageId!, cards.attention({
          terminal: attention.terminal, screen: attention.screen, expired: true, seq: attention.seq,
        })));
      }
    }
    bound.attention = null;
  }

  // ---- 回复卡的写协调器（每秒最多一次、只写最新内容）----

  function writeReplyCard(chatId: string, turn: TurnCard, view: ReplyView): Promise<string | void> {
    const card = cards.reply(view);
    if (turn.messageId) return feishu.updateCard(turn.messageId, card).then(() => undefined);
    return feishu.sendCard(chatId, card);
  }

  function scheduleCardDue(): void {
    if (writer.timer !== null) return;
    const wait = Math.max(0, writer.lastWriteAt + writeInterval - now());
    writer.timer = setTimeout(() => {
      writer.timer = null;
      executor.post({ type: "cardDue" });
    }, wait);
    writer.timer.unref?.();
  }

  /** 收尾提醒：卡片写不出去（建卡失败）时把正文并进文字提醒，正文不至于丢。 */
  function noticeFinalize(ctx: StepContext<EffectLabel>, finalize: { reminder: string; view: ReplyView; chatId: string }): void {
    const { reminder, view, chatId } = finalize;
    notice(ctx, chatId, view.text ? `${reminder}\n${view.text}` : reminder);
  }

  /**
   * 把一条要写的内容记到它自己的回合上（同一回合只留最新一条）。已有收尾信息时不能被
   * 普通写入覆盖：建卡超时后的重试会用最新内容再写一次，若把 finalize 冲掉，正文与完成
   * 提醒就丢了（finalize 只可能有一次，新的调用没带 finalize 就沿用已有的）。
   */
  function queuePending(turn: TurnCard, view: ReplyView, finalize?: { reminder: string; view: ReplyView; chatId: string }): void {
    const keepFinalize = finalize ?? writer.pending.get(turn)?.finalize;
    writer.pending.set(turn, { turn, view, ...(keepFinalize ? { finalize: keepFinalize } : {}) });
    scheduleCardDue();
  }

  /**
   * 回复卡内容变化（进展）：能立即写就写，否则积着等 cardDue（每秒最多一次）。
   * 立即派发时不留下待写记录——否则节流到期会把同一内容再写一遍、完成提醒发两次。
   */
  function offerReplyCard(ctx: StepContext<EffectLabel>, turn: TurnCard, view: ReplyView): void {
    if (turn.sealed || turn.creationFailed) return;
    turn.view = view;
    if (writer.writing || !writeIntervalElapsed(writer.lastWriteAt, now())) {
      queuePending(turn, view);
      return;
    }
    writer.pending.delete(turn);
    writer.writing = true;
    cardEffect(ctx, "reply", () => writeReplyCard(state.chatId, turn, view), { turn });
  }

  /**
   * 收尾/过期这类必须写的内容：建卡在途时不另发一张卡（见“回复卡写协调器”的说明），
   * 积着等前一次拿到 messageId，cardDue 时会走 updateCard。没有在途写入时立即写，
   * 不受节流限制。finalize 随 pending 走，延后写卡时提醒仍只发一次。
   * 建卡已经失败（creationFailed）时把正文并进文字提醒发出（发布版行为）。
   */
  function writeReplyCardNow(
    ctx: StepContext<EffectLabel>,
    turn: TurnCard,
    view: ReplyView,
    finalize?: { reminder: string; view: ReplyView; chatId: string },
  ): void {
    turn.view = view;
    if (turn.creationFailed) {
      if (finalize) noticeFinalize(ctx, finalize);
      return;
    }
    if (writer.writing) {
      queuePending(turn, view, finalize);
      return;
    }
    writer.pending.delete(turn);
    writer.writing = true;
    cardEffect(ctx, "reply", () => writeReplyCard(state.chatId, turn, view), finalize ? { finalize } : { turn });
  }

  function stepCardDue(ctx: StepContext<EffectLabel>): void {
    if (writer.writing || writer.pending.size === 0) return;
    if (!writeIntervalElapsed(writer.lastWriteAt, now())) {
      scheduleCardDue();
      return;
    }
    // 每拍写一张卡（写卡串行链一次只推一个）；建卡已失败的直接出文字提醒。
    for (const [turn, entry] of writer.pending) {
      writer.pending.delete(turn);
      if (entry.turn.creationFailed) {
        if (entry.finalize) noticeFinalize(ctx, entry.finalize);
        continue;
      }
      writer.writing = true;
      cardEffect(ctx, "reply", () => writeReplyCard(state.chatId, entry.turn, entry.view), entry.finalize ? { finalize: entry.finalize } : { turn: entry.turn });
      return;
    }
  }

  // ---- 效果翻译：把 state.ts 纯函数给出的效果接到对应的 I/O ----

  function dispatchRuleEffects(ctx: StepContext<EffectLabel>, effects: SessionEffect[]): void {
    for (const e of effects) {
      switch (e.kind) {
        case "sendText":
          notice(ctx, e.chatId, e.text);
          break;
        case "showPicker":
          sendPickerCard(ctx, e.chatId, 0);
          break;
        case "expireCards": {
          // 纯函数只带身份：内容仍挂在旧绑定的卡上（过期总是对开着的卡做的）。
          const reason = "会话已切换。";
          const t = e.turn;
          if (t && !t.sealed) {
            t.sealed = true;
            writeReplyCardNow(ctx, t, expiredReplyView(t.view, reason, now()));
          }
          for (const card of e.requests) {
            if (card.state !== "open") continue;
            card.state = "expired";
            card.note ??= reason;
            if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
          }
          break;
        }
        case "sendChat":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.sendChat(e.sessionId, e.text) });
          break;
        case "cancelChat":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.cancelChat(e.sessionId, e.turnId) });
          break;
        case "escTerminal":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.sendKey(e.ref, "esc") });
          break;
        case "closeChat":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.closeChat(e.sessionId) });
          break;
        case "closeTerminal":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.closeTerminal(e.handle) });
          break;
        case "verifyTerminal":
        case "refreshTerminal":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.getTerminalFresh(e.ref) });
          break;
        case "sendTerminal":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.send(e.ref, e.text) });
          break;
        case "sendKey":
          ctx.effect({ opId: e.opId, label: e.label, run: () => orca.sendKey(e.ref, e.key) });
          break;
        default:
          logInfo("session.effect.unhandled", { kind: (e as { kind: string }).kind });
      }
    }
  }

  // ---- 终端回合判定 ----

  /** 终端绑定的一行变了；next 为 null 表示行消失（agent 退出或 PTY 关闭）。 */
  async function applyTerminalChange(ctx: StepContext<EffectLabel>, change: StatusChange): Promise<void> {
    const bound = state.bound!;
    if (bound.target.kind !== "terminal") return;
    const target = bound.target;
    const previous = bound.view !== "unknown" && bound.view.kind === "terminal" ? bound.view.row : null;
    const next = isTerminalSummary(change.next) ? change.next : null;
    const hadSent = bound.sent !== null;
    const inTurn = bound.lastMessage;
    bound.view = next === null ? "unknown" : { kind: "terminal", row: next };
    if (next?.lastAssistantMessage) bound.lastMessage = next.lastAssistantMessage;
    // 观察到新回合（stateStartedAt 变了，或 agent 行消失）：上一回合若还挂着收尾等待，
    // 先把它以“不完整”收尾（提醒照发），再处理新回合；它的兜底读取不再发起。
    if (bound.finalWait && (next === null || next.stateStartedAt !== bound.finalWait.row.stateStartedAt)) {
      settleFinalWaitIncomplete(ctx);
    }
    // 快照看到了这次发送（working，或新的 stateStartedAt），它就不再算“已发出、未观察到”。
    if (bound.sent !== null) {
      const baseline = bound.sent.baseline;
      if (!next || next.state === "working" || next.stateStartedAt !== (baseline.kind === "terminal" ? baseline.stateStartedAt : null)) {
        bound.sent = null;
      }
    }
    // 打断观察：Esc 发出后状态离开 working 就算生效。
    if (bound.interrupt !== null && next && next.state !== "working") bound.interrupt = null;
    // 需要处理卡：state 或 stateStartedAt 一变，旧卡上的按键就不能再用了。
    const attention = bound.attention;
    if (attention && (next === null || next.state !== attention.state || next.stateStartedAt !== attention.stateStartedAt)) {
      expireAttentionCard(ctx, attention);
      bound.attention = null;
    }
    if (turnEnded(previous, next, hadSent)) {
      bound.sent = null;
      bound.finalWait = null;
      endTerminalTurn(ctx, next!, inTurn);
      return;
    }
    if (!next) {
      // agent 行消失：不会先变成 done。这一轮不会再有结果。
      const t = bound.turn && !bound.turn.sealed ? bound.turn : null;
      if (t) {
        t.sealed = true;
        writeReplyCardNow(ctx, t, terminalEndedView(t, now()));
      }
      // 排队消息里“给 agent 的”不能当命令写进 shell：丢掉并说明；普通 shell 上合法排队的
      // 命令留着。在途记录属于正在进行的发送，只由那次发送的结果结清，这里不动它。
      const key = targetKey(target);
      const queued = persisted.queue[key] ?? [];
      const dropped = queued.filter(isForAgent);
      if (dropped.length > 0) {
        const kept = queued.filter((m) => !isForAgent(m));
        if (kept.length > 0) persisted.queue[key] = kept; else delete persisted.queue[key];
        const ok = await ctx.save();
        if (ok) markSaved(state); else markSaveRetry(state);
        notice(ctx, state.chatId, `终端的 agent 已退出，${droppedText(dropped)}。`);
      }
      return;
    }
    // 等回填的收尾：done 且 lastAssistantMessage 有值就落定。
    if (bound.finalWait && next.state === "done" && next.lastAssistantMessage) {
      bound.finalWait = null;
      finalizeTerminalTurn(ctx, next, bound.turn, { text: next.lastAssistantMessage, incomplete: false });
      return;
    }
    if (isPromptState(next.state)) {
      // 回复卡的阶段切到“等待处理”（画面与正文仍归这张卡）。
      if (bound.turn && !bound.turn.sealed) {
        offerReplyCard(ctx, bound.turn, terminalProgressView(bound.turn, next, bound.turn.view.screen, now()));
      }
      if (!bound.attention) {
        bound.attention = newAttention(next);
        const boundHandle = target.handle;
        ctx.effect({
          opId: ctx.nextOpId(),
          label: { kind: "readScreen", generation: bound.generation, target, purpose: "attention" },
          run: () => orca.readScreen(next.handle ?? boundHandle, SCREEN_LINES),
        });
      }
      return;
    }
    // 轮次开始：state 变成 working（上一状态是 done，或者行刚出现）。
    // 从 waiting/blocked 回到 working 是同一轮次的继续，不开新卡。
    if (next.state === "working" && (previous === null || previous.state === "done")) {
      startTerminalTurn(ctx, next);
      return;
    }
    if (bound.turn && !bound.turn.sealed) {
      offerReplyCard(ctx, bound.turn, terminalProgressView(bound.turn, next, bound.turn.view.screen, now()));
    }
  }

  function expireAttentionCard(ctx: StepContext<EffectLabel>, attention: AttentionCard): void {
    attention.expired = true;
    if (attention.messageId) {
      cardEffect(ctx, "attention", () => feishu.updateCard(attention.messageId!, cards.attention({
        terminal: attention.terminal, screen: attention.screen, expired: true, seq: attention.seq,
      })));
    }
  }

  /**
   * 上一回合的收尾等待就此作废：以“不完整，正文请看 /history”收尾并发完成提醒。收尾等待
   * 只有一个槽，新回合开始或旧回合的兜底读取到期前，先把它落定，A 的提醒才不会被后续回合
   * 冲掉、也不让后续回合的状态/画面替它收尾。
   */
  function settleFinalWaitIncomplete(ctx: StepContext<EffectLabel>): void {
    const bound = state.bound;
    if (!bound || !bound.finalWait) return;
    const fw = bound.finalWait;
    bound.finalWait = null;
    finalizeTerminalTurn(ctx, fw.row, fw.turn, { text: "", incomplete: true });
  }

  function startTerminalTurn(ctx: StepContext<EffectLabel>, row: TerminalSummary): void {
    const bound = state.bound!;
    const target = bound.target;
    if (target.kind !== "terminal") return;
    // 新回合开始前，先把上一回合还挂着的收尾兜底收掉：现在读到的是这一新回合的画面，
    // 不能贴进上一回合的卡。上一回合以“不完整”收尾，完成提醒照发——它的收尾等待只属于它，
    // 后续回合的开始与结束都不该把它冲掉或换成别的画面。
    settleFinalWaitIncomplete(ctx);
    const startedAt = row.stateStartedAt ?? now();
    bound.turn = {
      turnId: null, cancelToken: "", messageId: null, sealed: false, creationFailed: false,
      startedAt, view: terminalTurnView(row, startedAt, now()),
    };
    offerReplyCard(ctx, bound.turn, bound.turn.view);
    const handle = target.handle;
    const op = ctx.nextOpId();
    opRecords.set(op, { screenTurn: bound.turn });
    ctx.effect({
      opId: op,
      label: { kind: "readScreen", generation: bound.generation, target, purpose: "reply" },
      run: () => orca.readScreen(handle, SCREEN_LINES),
    });
  }

  /** 轮次结束的收尾：正文有了就写最终卡；还没有就等回填（最多 FINAL_WAIT_POLLS 个周期，之后走画面）。 */
  function endTerminalTurn(ctx: StepContext<EffectLabel>, endRow: TerminalSummary, inTurn: string | null): void {
    const bound = state.bound!;
    const t = bound.turn && !bound.turn.sealed ? bound.turn : null;
    if (t) t.sealed = true;
    logInfo("live.turn.ended", { paneKey: idHint(endRow.paneKey), hadCard: t !== null });
    const atDone = endRow.lastAssistantMessage;
    if (atDone && atDone !== inTurn) {
      finalizeTerminalTurn(ctx, endRow, t, { text: atDone, incomplete: false });
      return;
    }
    bound.finalWait = { seen: atDone, remaining: FINAL_WAIT_POLLS, turn: t, row: endRow };
  }

  /** 写最终卡 + 发完成提醒；卡片操作失败才把正文并进提醒（正文不至于丢）。 */
  function finalizeTerminalTurn(
    ctx: StepContext<EffectLabel>,
    endRow: TerminalSummary,
    turn: TurnCard | null,
    body: { text: string; incomplete: boolean },
  ): void {
    const bound = state.bound;
    if (!bound) return;
    // 只在收尾的仍是当前跟踪的那张卡时清 finalWait：兜底画面迟到时可能已在跟踪新回合。
    if (bound.turn === turn) bound.finalWait = null;
    const view = terminalFinalView(endRow, turn, body.text, body.incomplete, now());
    const reminder = `${endRow.title} · ${PHASE.DONE}`;
    const chatId = state.chatId;
    if (turn) {
      writeReplyCardNow(ctx, turn, view, { reminder, view, chatId });
      return;
    }
    cardEffect(ctx, "reply", () => feishu.sendCard(chatId, cards.reply(view)), { finalize: { reminder, view, chatId } });
  }

  // ---- Chat 回合判定 ----

  /** 读到一帧回合视图：回合开始/结束、忙闲、请求读取的接续都在这里。 */
  function applyChatView(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>, view: ChatTurnView): void {
    if (bound.target.kind !== "chat") return;
    const previousView = bound.view !== "unknown" && bound.view.kind === "chat" ? bound.view.chat : null;
    const turnId = view.turn?.turnId ?? null;
    const running = view.turn?.state === "running";
    const afterSend = bound.sent !== null && (view.working || running);

    // 已发出、未观察到：看到 working，或 turnId 与发送前的基线不同，就算观察到了。
    if (bound.sent !== null) {
      const baseline = bound.sent.baseline;
      if (view.working || turnId !== (baseline.kind === "chat" ? baseline.turnId : null)) {
        bound.sent = null;
      } else if (++bound.sent.polls >= UNOBSERVED_POLLS) {
        logInfo("live.chat.unobserved", { sessionId: idHint(bound.target.sessionId) });
        bound.sent = null;
      }
    }

    bound.view = { kind: "chat", chat: view };
    noteReadSuccess(state);
    const first = previousView === null;
    // 第一次读取里已经结束的回合是绑定前的事：不再收尾、不提醒。
    if (first && turnId !== null && !running) bound.endedTurnIds.add(turnId);
    if (first && !afterSend) {
      // 绑定后的第一次读取只作基线：当时正在跑的那一轮不变就不算新回合，结束了才算状态变化。
      bound.baselineTurnId = running ? turnId : null;
    } else {
      if (bound.turn) {
        const tracked = bound.turn;
        if (turnId === tracked.turnId) {
          if (view.turn && view.turn.state !== "running") {
            bound.endedTurnIds.add(tracked.turnId!);
            bound.turn = null;
            finishChatTurn(ctx, bound, tracked, view);
          } else {
            offerReplyCard(ctx, tracked, chatReplyView({ title: boundTitle(), view, startedAt: tracked.startedAt, cancelToken: tracked.cancelToken, now: now() }));
          }
        } else if (turnId === null && !view.working) {
          // /clear：封口为“会话已清空”，不发完成提醒。
          tracked.sealed = true;
          bound.turn = null;
          writeReplyCardNow(ctx, tracked, chatClearedView({ title: boundTitle(), turn: tracked, now: now() }));
        } else {
          // 两次轮询之间旧回合已经结束：用上一帧的 items 找它的正文。
          bound.endedTurnIds.add(tracked.turnId!);
          bound.turn = null;
          finishChatTurn(ctx, bound, tracked, previousView);
        }
      }
      if (!bound.turn && view.turn && !bound.endedTurnIds.has(view.turn.turnId)) {
        if (running) {
          // 绑定时就在跑的那一轮没开过卡：还在跑不开，等它结束。
          if (view.turn.turnId !== bound.baselineTurnId) startChatTurn(ctx, bound, view);
        } else {
          // 两次轮询之间整轮跑完了：直接出一张已完成卡 + 提醒。
          bound.endedTurnIds.add(view.turn.turnId);
          finishChatTurn(ctx, bound, null, view);
        }
      }
    }
    // 打断观察：受理时要取消的那个回合不再在跑了（结束、换轮或清空），打断就算生效；
    // 消息一直在队首，回合空间下来后按出队规则发出。
    if (bound.interrupt !== null && bound.interrupt.turnId !== null && !(turnId === bound.interrupt.turnId && running)) {
      bound.interrupt = null;
    }

    // 审批与提问：有提示、或者还有开着的卡时才读一次完整列表（同一读槽，接续登记，不并行）。
    if (view.actionablePromptIds.length > 0 || [...bound.requests.values()].some((card) => card.state === "open")) {
      const target = bound.target;
      if (opsOf(state, targetKey(target)).readSlot === null) {
        const opId = ctx.nextOpId();
        if (claimSlot(state, targetKey(target), "read", opId)) {
          const sessionId = target.sessionId;
          ctx.effect({
            opId,
            label: { kind: "readRequests", generation: bound.generation, target },
            run: () => orca.pendingChatRequests(sessionId),
          });
        }
      }
    }
  }

  function startChatTurn(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>, view: ChatTurnView): void {
    if (bound.target.kind !== "chat") return;
    const target = bound.target;
    const startedAt = chatSummaryOf(target.sessionId)?.stateStartedAt ?? now();
    const turn: TurnCard = {
      turnId: view.turn!.turnId, cancelToken: newToken(), messageId: null, sealed: false, creationFailed: false,
      startedAt, view: { ...chatReplyView({ title: boundTitle(), view, startedAt, cancelToken: null, now: now() }), cancelToken: undefined },
    };
    turn.view = { ...turn.view, cancelToken: turn.cancelToken };
    bound.turn = turn;
    offerReplyCard(ctx, turn, turn.view);
  }

  /** Chat 一轮结束：封住卡、写最终正文、发完成提醒。 */
  function finishChatTurn(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>, turn: TurnCard | null, view: ChatTurnView | null): void {
    if (turn) turn.sealed = true;
    const finalView = chatFinalView({ title: boundTitle(), turn, view, now: now() });
    const reminder = `${boundTitle()} · ${finalView.phase}`;
    const chatId = state.chatId;
    if (turn) {
      writeReplyCardNow(ctx, turn, finalView, { reminder, view: finalView, chatId });
      return;
    }
    cardEffect(ctx, "reply", () => feishu.sendCard(chatId, cards.reply(finalView)), { finalize: { reminder, view: finalView, chatId } });
  }

  // ---- 审批与提问的对齐 ----

  /**
   * 读一次完整待处理列表，和处理过的卡对齐：新 item 发卡、revision 变了换卡、
   * open 的 item 不在列表里了置为“已在别处处理”。列表里出现过、但本进程点过的卡不重发。
   */
  function reconcileChatRequests(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>, requests: ChatRequest[]): void {
    const sessionId = bound.target.kind === "chat" ? bound.target.sessionId : "";
    const current = new Map(requests.map((r) => [r.itemId, r]));
    for (const card of bound.requests.values()) {
      if (card.state !== "open") continue;
      const request = current.get(card.itemId);
      if (!request) {
        card.state = "expired";
        card.note = "这个请求已经在别处处理了。";
        if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
      } else if (request.kind !== "unreadable" && request.revision !== card.revision) {
        card.state = "expired";
        card.note = "请求已更新，请看最新的卡。";
        if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
      }
    }
    for (const request of requests) {
      const existing = bound.requests.get(request.itemId);
      // 看不懂的请求同一个 itemId 只提醒一次，不随 revision 换卡。
      if (existing && (request.kind === "unreadable" || existing.kind === "unreadable")) continue;
      // 发过、且（已处理，或者还是同一个 revision）的不再发。
      if (existing && request.kind !== "unreadable" && (existing.state === "settled" || existing.revision === request.revision)) continue;
      const card = requestCardOf(request, boundTitle(), sessionId, newToken);
      bound.requests.set(card.itemId, card);
      cardEffect(ctx, "request", () => feishu.sendCard(state.chatId, renderRequestCard(card, cards)), { request: card });
    }
  }

  // ---- 选择卡 ----

  /** 发第一层选择卡：revision +1，回执后记 pickerMessageId 并落盘。 */
  function sendPickerCard(ctx: StepContext<EffectLabel>, chatId: string, page: number): void {
    const nextRev = binding.pickerRevision + 1;
    const connected = orca.isReady();
    const card = cards.workspacePicker({
      workspaces: connected ? orca.listWorkspaces() : [],
      page,
      pickerRevision: nextRev,
      currentWorktreeId: binding.target?.worktreeId ?? null,
      connected,
      truncated: orca.truncated(),
    });
    binding.pickerRevision = nextRev;
    binding.pickerWorkspaceId = null;
    cardEffect(ctx, "picker", () => feishu.sendCard(chatId, card));
  }

  /** 第二层：先查终端列表（效果），回执后把这张卡换成第二层（另一个效果）。 */
  function openSessionPicker(ctx: StepContext<EffectLabel>, chatId: string, workspaceId: string, messageId: string, rev: number): void {
    const workspace = orca.isReady() ? orca.listWorkspaces().find((w) => w.id === workspaceId) ?? null : null;
    if (!workspace) {
      notice(ctx, chatId, orca.isReady() ? "这个 workspace 已不可用，请重新打开选择卡。" : "Orca 未连接，读不了终端列表，请稍后刷新。");
      return;
    }
    const opId = ctx.nextOpId();
    opRecords.set(opId, { workspaceId, pickerRev: rev, cardMessageId: messageId, generation: state.generation, epoch: ++sessionCardEpoch });
    ctx.effect({ opId, label: { kind: "query", purpose: "listTerminals" }, run: () => orca.listTerminals(workspaceId) });
  }

  // ---- shell ----

  function ensureShellPoller(): void {
    if (closed || shellPoll || !persisted.shellJobs.some((j) => j.endedAt === null)) return;
    shellPoll = setInterval(() => { executor.post({ type: "shellPoll" }); }, shellPollMs);
    shellPoll.unref();
  }

  function stopShellPoller(): void {
    if (shellPoll) clearInterval(shellPoll);
    shellPoll = null;
  }

  /** 后台任务的默认工作目录：当前绑定终端所在 workspace 的目录。拿不到就退回进程目录。 */
  function resolveShellCwd(): string {
    const target = state.bound?.target ?? binding.target ?? null;
    if (!target || !orca.isReady()) return deps.defaultCwd;
    return orca.listWorkspaces().find((w) => w.id === target.worktreeId)?.directory ?? deps.defaultCwd;
  }

  async function handleShellCommand(ctx: StepContext<EffectLabel>, chatId: string, rest: string): Promise<void> {
    if (rest === "") {
      listShellJobs(ctx, chatId);
      return;
    }
    const [word, ...tail] = rest.split(/\s+/);
    if ((word === "log" || word === "kill") && tail.length === 1) {
      const job = persisted.shellJobs.find((j) => j.id === tail[0]);
      if (!job) {
        notice(ctx, chatId, `没有 #${tail[0]} 这条记录。发 /shell 看最近的任务。`);
        return;
      }
      if (word === "log") {
        const logOpId = ctx.nextOpId();
        opRecords.set(logOpId, { job });
        ctx.effect({
          opId: logOpId,
          label: { kind: "shell", phase: "tail", jobId: job.id },
          run: () => deps.shell.readTail(job, SHELL_LOG_TAIL),
        });
        return;
      }
      // 先确认一次死活：pid 可能早就被系统复用，不该对着一个陌生的进程组开枪。
      const opId = ctx.nextOpId();
      opRecords.set(opId, { job, killConfirm: true });
      ctx.effect({ opId, label: { kind: "shell", phase: "poll", jobId: job.id }, run: () => deps.shell.poll(job) });
      return;
    }
    const cwd = resolveShellCwd();
    const risk = describeRisk(rest);
    if (risk) {
      const pending: PendingShellCommand = { id: `${now().toString(36)}-p${++shellSeq}`, command: rest, cwd, chatId, risk, at: now() };
      persisted.shellPending = pending;
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
      // 确认卡发不出去时（doneCard 的失败分支）清掉 pending 并回“确认卡发送失败，命令未执行。”。
      cardEffect(ctx, "event", () => feishu.sendCard(chatId, cards.shellConfirm({ pending, connected: orca.isReady() })), { shellConfirm: pending.id });
      return;
    }
    startShellJob(ctx, chatId, rest, cwd);
  }

  function startShellJob(ctx: StepContext<EffectLabel>, chatId: string, command: string, cwd: string): void {
    const id = `${now().toString(36)}-${++shellSeq}`;
    ctx.effect({
      opId: ctx.nextOpId(),
      label: { kind: "shell", phase: "start", jobId: id },
      run: () => deps.shell.start({ id, command, cwd, chatId }),
    });
    // “已启动”的提示在效果成功后发（doneShell/start），失败只回“命令未能启动”。
  }

  function listShellJobs(ctx: StepContext<EffectLabel>, chatId: string): void {
    const recent = persisted.shellJobs.slice(-5).reverse();
    const usage = "用法：/shell <命令>｜/shell log <id>｜/shell kill <id>";
    if (recent.length === 0) {
      notice(ctx, chatId, `还没有 shell 任务。\n${usage}`);
      return;
    }
    const lines = recent.map((j) => {
      const status = j.endedAt === null ? "运行中" : j.exitCode === null ? "已结束（无退出码）" : `退出码 ${j.exitCode}`;
      return `#${j.id} ${status}｜${j.command.replace(/\s+/g, " ").slice(0, 60)}`;
    });
    notice(ctx, chatId, `最近 ${recent.length} 条：\n${lines.join("\n")}\n\n${usage}`);
  }

  function reportShellJob(job: ShellJob, output: string): Promise<void> {
    return writeCard(async () => {
      try {
        await feishu.sendCard(job.chatId, cards.shellResult({ job, output }));
      } catch (err) {
        logErr("shell result card", err);
        // 卡片发不出去也不能让结果消失：退回一条文字，至少把退出码说清楚。
        await safeSendText(job.chatId, `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`).catch(() => undefined);
      }
    }).then(() => undefined);
  }

  // ---- 文字消息 ----

  async function stepText(event: Extract<SessionEvent, { type: "text" }>, ctx: StepContext<EffectLabel>): Promise<void> {
    const msg = event;
    ensureBinding(msg.chatId);
    // 去重放在入口：未绑定/切换中/命令这些不转发的消息也要记一笔，
    // 否则重投后已绑定，它们会被当成普通提示词转给终端。
    if (persisted.deliveries[msg.messageId]) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "duplicate", deliveryState: persisted.deliveries[msg.messageId]?.state });
      return;
    }
    const consume = async (): Promise<void> => {
      persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      trimInMemory();
      await ctx.save();
    };

    const cmd = msg.text.trim();
    const [first, ...args] = cmd.split(/\s+/);
    if (first === "/help" || first === "/history") {
      logInfo("session.routed", { messageId: msg.messageId, action: first === "/help" ? "help" : "history" });
      await consume();
      if (first === "/help") {
        if (args.length) notice(ctx, msg.chatId, "用法：/help");
        else sendHelpCard(ctx, msg.chatId, false);
      } else if (!args.length || (args.length === 1 && args[0] === "more")) {
        await sendHistory(ctx, msg.chatId, args.length === 1, null);
      } else notice(ctx, msg.chatId, "用法：/history 或 /history more");
      return;
    }
    if (first === "/behavior" || first === "/queue") {
      await consume();
      await handleQueueCommands(ctx, msg.chatId, first as "/behavior" | "/queue", args);
      return;
    }
    if (first === "/shell") {
      await consume();
      // 命令原样取用：`/shell` 之后到行尾都是命令，不按空格切词，否则引号、管道、重定向都会被切碎。
      await handleShellCommand(ctx, msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (cmd === "/sessions" || cmd === "/status" || cmd === "/overview") {
      const action = cmd === "/sessions" ? "picker" : cmd === "/overview" ? "overview" : "status";
      logInfo("session.routed", { messageId: msg.messageId, action });
      await consume();
      if (action === "picker") sendPickerCard(ctx, msg.chatId, 0);
      else if (action === "overview") sendOverview(ctx, msg.chatId);
      else sendStatus(ctx, msg.chatId);
      return;
    }
    if (first === "/new") {
      await consume();
      handleNewWorkspace(ctx, msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (first === "/close") {
      // 要关的目标在受理时就定下来：consume() 期间用户可能已经切走。
      const closingTarget = cmd === "/close" ? state.bound?.target ?? null : null;
      await consume();
      if (cmd !== "/close") {
        notice(ctx, msg.chatId, "用法：/close");
        return;
      }
      await handleClose(ctx, msg.chatId, closingTarget);
      return;
    }
    if (state.switching !== null) {
      logInfo("session.routed", { messageId: msg.messageId, action: "switching" });
      await consume();
      notice(ctx, msg.chatId, "切换中：此消息未发送，请切换后重发。");
      return;
    }
    if (!state.bound) {
      logInfo("session.routed", { messageId: msg.messageId, action: "picker", reason: "unbound" });
      await consume();
      notice(ctx, msg.chatId, "当前未绑定终端，请先选择终端。");
      sendPickerCard(ctx, msg.chatId, 0);
      return;
    }
    await forwardText(ctx, msg);
  }

  /** 非命令文字：按忙闲与用户的处置方式转发（decideSend 的规则在 state.ts）。 */
  async function forwardText(ctx: StepContext<EffectLabel>, msg: IncomingText): Promise<void> {
    const bound = state.bound!;
    const key = targetKey(bound.target);
    const behavior = persisted.sendBehavior;
    logInfo("session.routed", { messageId: msg.messageId, action: "forward", key: short(key) });
    // Chat 的可用性与 CLI 的连通是硬前提：确定发不出去时如实拒绝，不入队。
    if (bound.target.kind === "chat" && state.availability !== "available") {
      persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      await ctx.save();
      notice(ctx, msg.chatId, `${CHAT_UNAVAILABLE_TEXT[state.availability]}。`);
      return;
    }
    if (bound.target.kind === "terminal" && !state.connected) {
      persisted.deliveries[msg.messageId] = { state: "rejected", at: now() };
      await ctx.save();
      notice(ctx, msg.chatId, OUTCOME_TEXT.not_connected);
      return;
    }
    const decision = decideSend(state, behavior);
    const message: HandMessage = { id: `q-${now()}-${persisted.queue[key]?.length ?? 0}`, text: msg.text, at: now() };
    const opId = ctx.nextOpId();
    const applied = applySendDecision(state, { decision, message, opId, steer: behavior === "steer" });
    // deliveries 的口径：直发先记 claimed（结果回来更新），入队/打断记 accepted，拒绝记 rejected。
    const delivery: DeliveryState = decision.kind === "send" ? "claimed" : (decision.kind === "queue" || decision.kind === "interrupt") ? "accepted" : "rejected";
    persisted.deliveries[msg.messageId] = { state: delivery, at: now() };
    trimInMemory();
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
    // 手发的 deliveries 写盘失败照常发送：重启后飞书不会重投同一条已处理的消息。
    if (decision.kind === "send") opRecords.set(opId, { messageId: msg.messageId });
    dispatchRuleEffects(ctx, applied.effects);
  }

  async function handleQueueCommands(ctx: StepContext<EffectLabel>, chatId: string, command: "/behavior" | "/queue", args: string[]): Promise<void> {
    if (command === "/behavior") {
      if (args.length === 0) {
        const lines = (Object.keys(BEHAVIOR_LABEL) as PersistedState["sendBehavior"][])
          .map((k) => `${k === persisted.sendBehavior ? "**→**" : "　"} \`${k}\` ${BEHAVIOR_LABEL[k]}`)
          .join("\n");
        notice(ctx, chatId, `忙时新消息的处理方式：\n${lines}\n\n用 /behavior queue|steer|interrupt 切换。`);
        return;
      }
      const value = args[0];
      if (value !== "queue" && value !== "steer" && value !== "interrupt") {
        notice(ctx, chatId, "用法：/behavior queue|steer|interrupt");
        return;
      }
      persisted.sendBehavior = value;
      state.sendBehavior = value;
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
      notice(ctx, chatId, `已切换为：${BEHAVIOR_LABEL[value]}`);
      return;
    }
    const key = state.bound ? targetKey(state.bound.target) : binding.target ? targetKey(binding.target) : null;
    if (!key) {
      notice(ctx, chatId, "当前未绑定终端，没有队列。");
      return;
    }
    if (args[0] === "clear") {
      const dropped = clearQueue(state, key);
      delete persisted.queue[key];
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
      notice(ctx, chatId, `已清空 ${dropped.length} 条排队消息。`);
      return;
    }
    if (args.length > 0) {
      notice(ctx, chatId, "用法：/queue 或 /queue clear");
      return;
    }
    const queue = persisted.queue[key] ?? [];
    if (queue.length === 0) {
      notice(ctx, chatId, `队列为空。当前方式：${BEHAVIOR_LABEL[persisted.sendBehavior]}`);
      return;
    }
    const lines = queue.map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 80)}`).join("\n");
    notice(ctx, chatId, `排队中 ${queue.length} 条（本轮结束后逐条发送）：\n${lines}\n\n用 /queue clear 清空。`);
  }

  /** /close：关闭当前绑定的终端或 Chat。关的是用户自己选的，不做二次确认。 */
  async function handleClose(ctx: StepContext<EffectLabel>, chatId: string, target: Target | null): Promise<void> {
    if (!target) {
      notice(ctx, chatId, "当前未绑定终端，没有可关闭的终端。");
      return;
    }
    const opId = ctx.nextOpId();
    // startClose 受理时已生成关闭效果（R1 的 effects 里带 opId 与标签），翻译层直接登记。
    const accepted = startClose(state, { target, opId });
    dispatchRuleEffects(ctx, accepted.effects);
    if (!accepted.ok) return;
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
  }

  function handleNewWorkspace(ctx: StepContext<EffectLabel>, chatId: string, name: string): void {
    const usage = "用法：/new <名字>（在当前绑定终端所在的项目下新建 workspace）";
    const target = state.bound?.target ?? binding.target ?? null;
    if (!target) {
      notice(ctx, chatId, `当前未绑定终端，不知道在哪个项目下新建。${usage}`);
      return;
    }
    if (!name) {
      notice(ctx, chatId, usage);
      return;
    }
    if (!state.connected) {
      notice(ctx, chatId, "Orca 未连接，建不了 workspace。");
      return;
    }
    const repoId = workspaceOf(target)?.repoId;
    if (!repoId) {
      notice(ctx, chatId, "找不到当前绑定终端所在的 workspace，没能新建。");
      return;
    }
    const opId = ctx.nextOpId();
    opRecords.set(opId, { generation: state.generation, text: name });
    ctx.effect({ opId, label: { kind: "query", purpose: "workspaceCreate" }, run: () => orca.createWorkspace(repoId, name) });
  }

  // ---- 只读命令 ----

  function sendHelpCard(ctx: StepContext<EffectLabel>, chatId: string, commands: boolean): void {
    cardEffect(ctx, "navigation", () => feishu.sendCard(chatId, cards.help({ commands })));
  }

  function sendOverview(ctx: StepContext<EffectLabel>, chatId: string): void {
    ctx.effect({ opId: ctx.nextOpId(), label: { kind: "query", purpose: "overview" }, run: () => orca.readStatus() });
  }

  function sendStatus(ctx: StepContext<EffectLabel>, chatId: string): void {
    const bound = state.bound;
    if (!bound) {
      notice(ctx, chatId, state.switching !== null ? "切换中，请稍后查询状态。" : "当前未绑定终端，请先选择终端。");
      return;
    }
    if (!state.connected) {
      notice(ctx, chatId, "Orca 未连接，无法读取当前终端状态。");
      return;
    }
    if (bound.target.kind === "chat") {
      const chat = chatSummaryOf(bound.target.sessionId);
      if (!chat) {
        notice(ctx, chatId, "这个 Chat 会话不在快照里（可能刚建还没用过，或被隐藏）。");
        return;
      }
      cardEffect(ctx, "current", () => feishu.sendCard(chatId, cards.chatCurrent({
        chat, workspace: workspaceOf(bound.target), availability: state.availability,
      })));
      return;
    }
    // 终端：读一次最新状态再画卡（句柄可能刷新）。轮询失败要区分出来（不能报成“终端不存在”）。
    if (bound.target.kind !== "terminal") return;
    const ref: TerminalRef = { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle };
    const opId = ctx.nextOpId();
    opRecords.set(opId, { generation: bound.generation, workspaceId: bound.target.worktreeId });
    ctx.effect({
      opId,
      label: { kind: "query", purpose: "status" },
      run: () => orca.getTerminalFresh(ref),
    });
  }

  /** /history 与历史卡的“更早”：先校验位置，再读一页（效果），回执后发卡、记位置。 */
  function sendHistory(ctx: StepContext<EffectLabel>, chatId: string, more: boolean, expectedMessageId: string | null): void {
    const bound = state.bound;
    if (!bound) {
      notice(ctx, chatId, state.switching !== null ? "切换中，请稍后重新查询历史。" : "当前未绑定终端，请先选择终端。");
      return;
    }
    if (expectedMessageId !== null && (!history || history.messageId !== expectedMessageId || history.chatId !== chatId)) {
      notice(ctx, chatId, "历史卡片已过期，请重新发送 /history。");
      return;
    }
    if (more && !history) {
      notice(ctx, chatId, "尚无历史位置，请先发送 /history。");
      return;
    }
    const isChat = bound.target.kind === "chat";
    if (isChat) {
      const position = more ? history!.chatPosition : null;
      // 位置是 RPC 的 olderCursor：接口变得不可用后没有东西可以交给 CLI，位置不动，让用户重新 /history。
      if (position?.source === "rpc" && state.availability !== "available") {
        notice(ctx, chatId, "Chat 接口现在不可用，往前翻不了。请重新发送 /history，改用 CLI 读最近的历史。");
        return;
      }
      if (position && (position.source === "rpc" ? position.olderCursor === null : position.end === 0)) {
        notice(ctx, chatId, "没有更早的内容了。");
        return;
      }
    } else if (more && !history!.position) {
      notice(ctx, chatId, "这次 /history 显示的是终端画面，没有更早的内容。");
      return;
    }
    if (!state.connected) {
      notice(ctx, chatId, "Orca 未连接，历史未读取。");
      return;
    }
    const rec: OpRecord = {
      generation: state.generation,
      history: {
        chat: isChat,
        position: !isChat && more ? history!.position : null,
        chatPosition: isChat && more ? history!.chatPosition : null,
      },
    };
    const opId = ctx.nextOpId();
    opRecords.set(opId, rec);
    if (bound.target.kind === "chat") {
      const sessionId = bound.target.sessionId;
      const position = more ? history!.chatPosition : null;
      ctx.effect({ opId, label: { kind: "query", purpose: "chatHistory" }, run: () => readChatHistoryPage(orca, sessionId, position) });
    } else {
      const ref: TerminalRef = { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle };
      ctx.effect({ opId, label: { kind: "query", purpose: "history" }, run: async () => {
        const fresh = await orca.getTerminalFresh(ref).catch(() => null);
        const terminal = fresh ?? rowOf(ref.paneKey);
        if (!terminal) return null;
        return readHistory(orca, terminal, more ? history!.position : null);
      } });
    }
  }

  // ---- 卡片动作 ----

  function isCurrentPicker(messageId: string, revision: number, chatId: string): boolean {
    return binding.pickerMessageId === messageId && binding.pickerRevision === revision && binding.chatId === chatId;
  }

  /**
   * 受理一次切换（选择卡或短卡上的点击）。toast 在核对完成后给出（设计“卡片回调”）；
   * 新的切换取代旧的（先点 B 再点 C），旧的核对结果回来只结清。
   */
  function beginSwitch(
    ctx: StepContext<EffectLabel>,
    input: { target: Target; respond: (r: CardResponse) => void; cardMessageId: string | null; probe: () => Promise<SwitchProbe>; picker: boolean },
  ): void {
    const opId = ctx.nextOpId();
    const accepted = startSwitch(state, { target: input.target, opId });
    if (!accepted.ok) {
      // 目标刚被本进程关闭。
      input.respond(toast("warning", "这个目标刚刚被关闭，请到 Orca 里重新打开后再选。"));
      return;
    }
    const rec: OpRecord = {
      respond: input.respond, target: input.target, cardMessageId: input.cardMessageId,
      epoch: ++sessionCardEpoch, created: false,
      ...(input.picker ? { pickerRev: binding.pickerRevision } : {}),
    };
    opRecords.set(opId, rec);
    if (!claimSlot(state, targetKey(input.target), "read", opId)) {
      // 这个目标的读槽被占（已有的读取在途）：不派发核对，撤回这次切换。
      opRecords.delete(opId);
      if (state.switching !== null && state.switching.opId === opId) state.switching = null;
      input.respond(toast("info", "正在核对这个目标，请稍候再试。"));
      return;
    }
    ctx.effect({ opId, label: { kind: "switch", target: input.target }, run: input.probe });
  }

  /** 终端核对（选择卡第二层、短卡）：缓存里没有句柄就先 terminal list，再 getTerminalFresh。 */
  function probeTerminal(worktreeId: string, paneKey: string, cachedHandle: string | null): () => Promise<SwitchProbe> {
    return async () => {
      const connected = orca.isReady();
      let ref: TerminalRef | null = cachedHandle ? { worktreeId, paneKey, handle: cachedHandle } : null;
      if (!ref) {
        try {
          const listed = (await orca.listTerminals(worktreeId)).find((t) => t.paneKey === paneKey);
          if (listed?.handle) ref = { worktreeId, paneKey, handle: listed.handle };
        } catch {
          // 列表读不到：按核对失败处理，保留原绑定。
        }
      }
      if (!ref?.handle) {
        return connected ? { ok: false, why: "terminal-gone" } : { ok: false, why: "not-connected" };
      }
      // 轮询失败要区分出来：短暂失败不能报成“终端不存在”，否则会误导并解绑。
      let summary: TerminalSummary | null;
      try {
        summary = await orca.getTerminalFresh(ref);
      } catch {
        return { ok: false, why: "not-connected" };
      }
      if (!summary) return { ok: false, why: "terminal-gone" };
      if (!summary.handle) return { ok: false, why: "terminal-starting" };
      return { ok: true, terminal: summary };
    };
  }

  /** Chat 核对：快照里有行就选中（不读 RPC）；没有且可用时读一次回合，读不到就找不到。 */
  function probeChat(target: Extract<Target, { kind: "chat" }>): () => Promise<SwitchProbe> {
    return async () => {
      if (!orca.isReady()) return { ok: false, why: "not-connected" };
      const summary = chatSummaryOf(target.sessionId);
      if (summary) return { ok: true, chat: summary, view: null };
      if (state.availability !== "available") return { ok: false, why: "chat-unavailable" };
      try {
        const view = await orca.readChatTurn(target.sessionId);
        if (view === null) return { ok: false, why: "chat-gone" };
        return { ok: true, chat: { sessionId: target.sessionId, worktreeId: target.worktreeId, agent: null, title: "Chat", state: view.working ? "working" : "done", stateStartedAt: null, lastAssistantMessage: null }, view };
      } catch {
        return { ok: false, why: "chat-gone" };
      }
    };
  }

  async function stepCard(event: Extract<SessionEvent, { type: "card" }>, ctx: StepContext<EffectLabel>): Promise<void> {
    const { messageId, chatId, action, respond } = event;
    // 卡片动作只接受来自已绑定私聊的 chatId（权限与来源校验在改动任何状态之前）。
    // 尚无绑定（从未私聊过）时一律拒绝，不能把绑定写进点卡片的那个聊天。
    if (binding.chatId === "" || binding.chatId !== chatId) {
      respond(toast("error", "无操作权限"));
      return;
    }
    switch (action.action) {
      case "navigate": {
        const card = navigationCards.get(messageId);
        if (!card || card.generation !== state.generation || card.chatId !== chatId || state.switching !== null) {
          respond(toast("warning", "卡片已过期，请重新打开 /help"));
          return;
        }
        respond(toast("loading", "正在打开…"));
        switch (action.destination) {
          case "sessions": sendPickerCard(ctx, chatId, 0); return;
          case "overview": sendOverview(ctx, chatId); return;
          case "status": sendStatus(ctx, chatId); return;
          case "history": void sendHistory(ctx, chatId, false, null); return;
          case "help":
          case "commands": sendHelpCard(ctx, chatId, action.destination === "commands"); return;
        }
        return;
      }
      case "history_page":
        respond(toast("loading", "正在读取历史…"));
        void sendHistory(ctx, chatId, !action.latest, messageId);
        return;
      case "select_workspace": {
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        respond(toast("loading", "正在打开…"));
        openSessionPicker(ctx, chatId, action.workspaceId, messageId, action.pickerRevision);
        return;
      }
      case "back_workspaces": {
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        respond(toast("loading", "正在返回…"));
        sendPickerCard(ctx, chatId, 0);
        return;
      }
      case "select_terminal": {
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        // 幂等：重复点击当前终端没有任何副作用。句柄换过了（终端重开）就继续走，去刷新句柄。
        const bound = state.bound;
        const knownHandle = rowOf(action.paneKey)?.handle ?? terminalRefs.get(action.paneKey)?.handle ?? null;
        if (
          bound?.target.kind === "terminal" &&
          bound.target.paneKey === action.paneKey &&
          bound.target.worktreeId === action.worktreeId &&
          (knownHandle === null || knownHandle === bound.target.handle)
        ) {
          respond(toast("info", "已是当前终端，无需切换"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，无法核对终端"));
          return;
        }
        beginSwitch(ctx, {
          target: { kind: "terminal", worktreeId: action.worktreeId, paneKey: action.paneKey, handle: knownHandle ?? "" },
          respond, cardMessageId: messageId, picker: true,
          probe: probeTerminal(action.worktreeId, action.paneKey, knownHandle),
        });
        return;
      }
      case "select_chat": {
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        const bound = state.bound;
        if (bound?.target.kind === "chat" && bound.target.sessionId === action.sessionId && bound.target.worktreeId === action.worktreeId) {
          respond(toast("info", "已是当前会话，无需切换"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，无法核对会话"));
          return;
        }
        beginSwitch(ctx, {
          target: { kind: "chat", worktreeId: action.worktreeId, sessionId: action.sessionId },
          respond, cardMessageId: messageId, picker: true,
          probe: probeChat({ kind: "chat", worktreeId: action.worktreeId, sessionId: action.sessionId }),
        });
        return;
      }
      case "switch_terminal": {
        // 只能由绑定所在的那个聊天点：转发出去的短卡在群聊里被点，不能把绑定写进群聊。
        if (binding.chatId !== chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        const bound = state.bound;
        const knownHandle = rowOf(action.paneKey)?.handle ?? null;
        if (bound?.target.kind === "terminal" && bound.target.paneKey === action.paneKey && bound.target.worktreeId === action.worktreeId && (knownHandle === null || knownHandle === bound.target.handle)) {
          respond(toast("info", "已是当前终端，无需切换"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，无法核对终端"));
          return;
        }
        beginSwitch(ctx, {
          target: { kind: "terminal", worktreeId: action.worktreeId, paneKey: action.paneKey, handle: knownHandle ?? "" },
          respond, cardMessageId: messageId, picker: false,
          probe: probeTerminal(action.worktreeId, action.paneKey, knownHandle),
        });
        return;
      }
      case "switch_chat": {
        if (binding.chatId !== chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        const bound = state.bound;
        if (bound?.target.kind === "chat" && bound.target.sessionId === action.sessionId && bound.target.worktreeId === action.worktreeId) {
          respond(toast("info", "已是当前会话，无需切换"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，无法核对会话"));
          return;
        }
        beginSwitch(ctx, {
          target: { kind: "chat", worktreeId: action.worktreeId, sessionId: action.sessionId },
          respond, cardMessageId: messageId, picker: false,
          probe: probeChat({ kind: "chat", worktreeId: action.worktreeId, sessionId: action.sessionId }),
        });
        return;
      }
      case "new_terminal": {
        if (state.switching !== null) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，开不了终端"));
          return;
        }
        respond(toast("loading", "正在新开终端…"));
        const target: Target = { kind: "terminal", worktreeId: action.worktreeId, paneKey: "", handle: "" };
        const opId = ctx.nextOpId();
        if (!startSwitch(state, { target, opId }).ok) {
          notice(ctx, chatId, "未能启动或新开这个目标，保留原绑定。");
          return;
        }
        opRecords.set(opId, { respond, target, cardMessageId: messageId, pickerRev: binding.pickerRevision, epoch: ++sessionCardEpoch, created: true });
        ctx.effect({ opId, label: { kind: "adopt", surface: "terminal", agent: null }, run: () => orca.createTerminal(action.worktreeId) });
        return;
      }
      case "pick_surface": {
        if (state.switching !== null) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，启动不了 agent"));
          return;
        }
        respond(toast("loading", `正在启动 ${action.agent}…`));
        const target: Target = action.surface === "chat"
          ? { kind: "chat", worktreeId: action.worktreeId, sessionId: "" }
          : { kind: "terminal", worktreeId: action.worktreeId, paneKey: "", handle: "" };
        const opId = ctx.nextOpId();
        if (!startSwitch(state, { target, opId }).ok) {
          notice(ctx, chatId, "未能启动或新开这个目标，保留原绑定。");
          return;
        }
        opRecords.set(opId, { respond, target, cardMessageId: messageId, pickerRev: binding.pickerRevision, epoch: ++sessionCardEpoch, created: true, agent: action.agent });
        if (action.surface === "chat") {
          ctx.effect({ opId, label: { kind: "adopt", surface: "chat", agent: action.agent }, run: () => orca.launchChat(action.worktreeId, action.agent) });
        } else {
          ctx.effect({ opId, label: { kind: "adopt", surface: "terminal", agent: action.agent }, run: () => orca.launchAgent(action.worktreeId, action.agent) });
        }
        return;
      }
      case "launch_agent": {
        if (state.switching !== null) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，启动不了 agent"));
          return;
        }
        respond(toast("loading", "正在读取已安装的 agent…"));
        const opId = ctx.nextOpId();
        opRecords.set(opId, { workspaceId: action.worktreeId, cardMessageId: messageId, pickerRev: action.pickerRevision, generation: state.generation, epoch: ++sessionCardEpoch });
        ctx.effect({ opId, label: { kind: "query", purpose: "installedAgents" }, run: () => orca.listInstalledAgents() });
        return;
      }
      case "pick_agent_kind": {
        if (state.switching !== null) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", "Orca 未连接，启动不了 agent"));
          return;
        }
        respond(toast("loading", "正在打开…"));
        const workspace = orca.listWorkspaces().find((w) => w.id === action.worktreeId);
        if (!workspace) {
          notice(ctx, chatId, "这个 workspace 已不可用，请重新打开选择卡。");
          return;
        }
        const epoch = ++sessionCardEpoch;
        cardEffect(ctx, "current", () => feishu.updateCard(messageId, cards.surfacePicker({ workspace, agent: action.agent, pickerRevision: action.pickerRevision })), { epoch });
        return;
      }
      case "refresh_agents":
      case "page_agents": {
        if (state.switching !== null) {
          respond(toast("loading", "正在切换，请稍候"));
          return;
        }
        if (!isCurrentPicker(messageId, action.pickerRevision, chatId)) {
          respond(toast("warning", "卡片已过期，请重新打开"));
          return;
        }
        respond(toast("loading", "正在刷新…"));
        // 刷新留在用户当前那一层：在终端列表里点刷新不该被弹回 workspace 列表。
        const openWorkspaceId = binding.pickerWorkspaceId;
        const workspace = orca.isReady() && action.action === "refresh_agents" ? orca.listWorkspaces().find((w) => w.id === openWorkspaceId) ?? null : null;
        if (workspace && action.action === "refresh_agents") {
          openSessionPicker(ctx, chatId, workspace.id, messageId, action.pickerRevision);
          return;
        }
        const page = action.action === "page_agents" ? action.page : 0;
        const nextRev = binding.pickerRevision;
        const connected = orca.isReady();
        const card = cards.workspacePicker({
          workspaces: connected ? orca.listWorkspaces() : [],
          page,
          pickerRevision: nextRev,
          currentWorktreeId: binding.target?.worktreeId ?? null,
          connected,
          truncated: orca.truncated(),
        });
        cardEffect(ctx, "current", () => feishu.updateCard(messageId, card), { epoch: ++sessionCardEpoch });
        return;
      }
      case "send_key": {
        const bound = state.bound;
        if (state.switching !== null) {
          respond(toast("warning", "正在切换终端，请稍后再按"));
          return;
        }
        if (!bound || bound.target.kind !== "terminal" || bound.target.paneKey !== action.paneKey || chatId !== state.chatId) {
          respond(toast("info", "这个终端已不是当前绑定，未发送"));
          return;
        }
        if (!state.connected) {
          respond(toast("error", OUTCOME_TEXT.not_connected));
          return;
        }
        // 点击时的提示与代次：取自快照里的当前行，与卡上记的 stateStartedAt 对得上才受理。
        const row = rowOf(action.paneKey);
        if (!row || !isPromptState(row.state) || row.stateStartedAt !== action.stateStartedAt) {
          respond(toast("warning", "提示已变化，请看最新的卡"));
          return;
        }
        const pending: PendingKey = {
          key: action.key,
          state: row.state ?? "waiting",
          stateStartedAt: row.stateStartedAt,
          generation: bound.generation,
          reply: respond,
          ref: { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle },
        };
        const ops = opsOf(state, action.paneKey);
        ops.pendingKeys.push(pending);
        // 点击时就把这张卡的按钮换一组 value（SDK 按 value 去重，不换的话同一个键只能按一次）。
        const attention = bound.attention;
        if (attention && !attention.expired) {
          attention.seq += 1;
          if (attention.messageId) {
            cardEffect(ctx, "attention", () => feishu.updateCard(attention.messageId!, cards.attention({
              terminal: attention.terminal, screen: attention.screen, expired: false, seq: attention.seq,
            })));
          }
        }
        return;
      }
      case "chat_option": {
        const bound = state.bound;
        if (!bound || bound.target.kind !== "chat" || chatId !== state.chatId) {
          respond(toast("info", "这个会话已不是当前绑定"));
          return;
        }
        // 这张卡属于哪个会话以登记为准：不是当前绑定的会话，它就已经作废。
        let found: { card: RequestCard; optionId: string; questionId: string | null; label: string } | null = null;
        for (const card of bound.requests.values()) {
          if (card.sessionId !== bound.target.sessionId) continue;
          const option = card.options.find((o) => o.token === action.t);
          if (option) { found = { card, optionId: option.optionId, questionId: option.questionId, label: option.label }; break; }
        }
        if (!found || found.card.state !== "open") {
          respond(toast("warning", "卡片已过期，请看最新的卡"));
          return;
        }
        if (state.availability !== "available") {
          respond(toast("error", `${CHAT_UNAVAILABLE_TEXT[state.availability]}。`));
          return;
        }
        const opId = ctx.nextOpId();
        if (!claimSlot(state, targetKey(bound.target), "write", opId)) {
          respond(toast("error", "发送失败，请稍后重试"));
          return;
        }
        const card = found.card;
        const chatTarget = bound.target;
        const optionId = found.optionId;
        const questionId = found.questionId;
        opRecords.set(opId, { respond, request: card, option: { optionId: found.optionId, label: found.label } });
        ctx.effect({
          opId,
          label: { kind: "respond", generation: bound.generation, target: chatTarget, itemId: card.itemId },
          run: () => (card.kind === "approval"
            ? orca.respondApproval(chatTarget.sessionId, card.itemId, card.revision, optionId)
            : orca.respondQuestion(chatTarget.sessionId, card.itemId, card.revision, questionId ?? "", optionId)),
        });
        return;
      }
      case "chat_cancel": {
        const bound = state.bound;
        if (!bound || bound.target.kind !== "chat" || chatId !== state.chatId) {
          respond(toast("info", "这个会话已不是当前绑定"));
          return;
        }
        const t = bound.turn;
        if (!t || t.sealed || t.cancelToken !== action.t) {
          respond(toast("info", "这一轮已经结束了"));
          return;
        }
        if (state.availability !== "available") {
          respond(toast("error", `${CHAT_UNAVAILABLE_TEXT[state.availability]}。`));
          return;
        }
        const opId = ctx.nextOpId();
        if (!claimSlot(state, targetKey(bound.target), "write", opId)) {
          respond(toast("error", "取消失败，请稍后重试"));
          return;
        }
        const chatTarget = bound.target;
        const turnId = t.turnId ?? "";
        opRecords.set(opId, { respond, cancelButton: true });
        ctx.effect({
          opId,
          label: { kind: "cancel", generation: bound.generation, target: chatTarget, turnId },
          run: () => orca.cancelChat(chatTarget.sessionId, turnId),
        });
        return;
      }
      case "shell_confirm":
      case "shell_cancel": {
        const pending = persisted.shellPending;
        if (!pending || pending.id !== action.id) {
          respond(toast("info", "这条确认已失效"));
          return;
        }
        if (chatId !== pending.chatId) {
          respond(toast("error", "无操作权限"));
          return;
        }
        persisted.shellPending = null;
        await ctx.save();
        if (action.action === "shell_cancel") {
          notice(ctx, pending.chatId, "已取消，未执行。");
          respond(toast("success", "已取消"));
          return;
        }
        respond(toast("loading", "正在执行…"));
        startShellJob(ctx, pending.chatId, pending.command, pending.cwd);
        return;
      }
    }
  }

  // ---- tick（轮询周期）----

  /** 未绑定目标的快照变化：轮次结束或开始等人时发一张短卡，同一个状态变化只提醒一次。 */
  function notifyUnboundChange(ctx: StepContext<EffectLabel>, change: StatusChange): boolean {
    const kind = unboundNotice(change);
    if (kind === null) return false;
    const key = noticeKey(change, kind);
    if (persisted.notified.some((n) => n.key === key)) return false;
    persisted.notified.push({ key, at: now() });
    trimInMemory();
    const chatId = state.chatId;
    const known = orca.listWorkspaces().find((w) => w.id === change.worktreeId);
    const workspace = { id: change.worktreeId, name: known?.name ?? change.worktreeId };
    const next = change.next!;
    cardEffect(ctx, "event", () => feishu.sendCard(chatId, isTerminalSummary(next)
      ? cards.terminalEvent({ workspace, terminal: next, ended: kind === "ended" })
      : cards.chatEvent({ workspace, chat: next, ended: kind === "ended" })));
    return true;
  }

  async function stepTick(event: Extract<SessionEvent, { type: "tick" }>, ctx: StepContext<EffectLabel>): Promise<void> {
    dispatchRuleEffects(ctx, ruleOnTick(state, event.seq, event.availability));
    // 处理 startup 之前只更新快照与可用性：第一个 tick 可能早于 startup 进入执行器（适配层
    // start() 里就投了一次），这时不能出队、不能派发读取——磁盘上的绑定还没核对过。
    if (!startupDone) return;
    let notifiedChanged = false;
    const boundKey = state.bound ? targetKey(state.bound.target) : null;
    for (const change of event.changes) {
      // “已关闭”的清除条件：快照差分里先消失过、再重新出现才算重新打开。
      reopenOnSnapshot(state, change.key, change.previous, change.next);
      if (state.bound && change.key === boundKey && state.bound.target.kind === "terminal") {
        await applyTerminalChange(ctx, change);
      } else if (state.bound && change.key === boundKey) {
        // 绑定的 Chat 不看快照行：行消失既可能是隐藏，也可能是刚建还没用（T0）。
      } else {
        notifiedChanged = notifyUnboundChange(ctx, change) || notifiedChanged;
      }
    }
    if (notifiedChanged) {
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
    const bound = state.bound;
    if (!bound) return;
    if (bound.target.kind === "chat") {
      // 每个成功周期读一次绑定的 Chat：可用且读槽空闲才登记（与启动核对共用读槽，不并行）。
      const chatTarget = bound.target;
      if (state.availability === "available" && opsOf(state, targetKey(chatTarget)).readSlot === null) {
        const opId = ctx.nextOpId();
        if (claimSlot(state, targetKey(chatTarget), "read", opId)) {
          const sessionId = chatTarget.sessionId;
          ctx.effect({
            opId,
            label: { kind: "readTurn", generation: bound.generation, target: chatTarget },
            run: () => orca.readChatTurn(sessionId),
          });
        }
      }
      return;
    }
    // ---- 终端周期维护 ----
    const termTarget = bound.target;
    const key = termTarget.paneKey;
    const row = rowOf(key);
    // 启动核对的延续：一直没读到过状态就每周期重试（占读槽，与设计的重试等价）。
    if (bound.view === "unknown" && opsOf(state, key).readSlot === null) {
      const opId = ctx.nextOpId();
      if (claimSlot(state, key, "read", opId)) {
        const ref: TerminalRef = { worktreeId: termTarget.worktreeId, paneKey: termTarget.paneKey, handle: termTarget.handle };
        ctx.effect({ opId, label: { kind: "startup", generation: bound.generation, target: termTarget }, run: () => orca.getTerminalFresh(ref) });
      }
    }
    // done 之后还在等 lastAssistantMessage 回填：每个周期递减，归零走画面兜底。
    if (bound.finalWait) {
      const fw = bound.finalWait;
      fw.remaining -= 1;
      if (fw.remaining <= 0) {
        bound.finalWait = null;
        const rowNow = fw.row;
        if (rowNow) {
          const handle = rowNow.handle ?? termTarget.handle;
          const op = ctx.nextOpId();
          // 兜底画面绑定发起收尾时的那张回复卡：新回合可能已经开始，不能写错卡。
          opRecords.set(op, { screenTurn: fw.turn, screenRow: fw.row });
          ctx.effect({
            opId: op,
            label: { kind: "readScreen", generation: bound.generation, target: termTarget, purpose: "final" },
            run: () => orca.readScreen(handle, SCREEN_LINES),
          });
        }
      }
    }
    // 已发出、快照一直没观察到（紧跟上一轮的短回合 done→done）：按本轮结束收尾。
    if (bound.sent !== null && row && row.state === "done") {
      const baseline = bound.sent.baseline;
      if (baseline.kind === "terminal" && row.stateStartedAt === baseline.stateStartedAt) {
        bound.sent.polls += 1;
        if (bound.sent.polls >= UNOBSERVED_POLLS) {
          logInfo("live.turn.unobserved", { paneKey: idHint(key) });
          const seen = baseline.lastMessage;
          const answered = row.lastAssistantMessage && row.lastAssistantMessage !== seen ? row.lastAssistantMessage : null;
          bound.sent = null;
          // 与旧实现一致：观察到新正文就用它，否则直接走画面兜底（不再等回填周期）。
          if (answered) finalizeTerminalTurn(ctx, row, bound.turn, { text: answered, incomplete: false });
          else {
            const handle = row.handle ?? termTarget.handle;
            if (handle) {
              const op = ctx.nextOpId();
              opRecords.set(op, { screenTurn: bound.turn, screenRow: row });
              ctx.effect({
                opId: op,
                label: { kind: "readScreen", generation: bound.generation, target: termTarget, purpose: "final" },
                run: () => orca.readScreen(handle, SCREEN_LINES),
              });
            }
          }
        }
      }
    }
    // 轮次进行中：工具变化不产生事件，每周期自己对比；working 时读一次画面。
    const turn = bound.turn;
    if (turn && !turn.sealed && row?.state === "working") {
      const tool = row.tool;
      const sameTool = (a: TerminalSummary["tool"], b: TerminalSummary["tool"] | undefined): boolean => {
        if (!a || !b) return a === b;
        return a.name === b.name && a.input === b.input;
      };
      if (!sameTool(tool, turn.view.tool)) {
        offerReplyCard(ctx, turn, terminalProgressView(turn, row, turn.view.screen, now()));
      }
      const handle = termTarget.handle;
      const op = ctx.nextOpId();
      opRecords.set(op, { screenTurn: turn });
      ctx.effect({
        opId: op,
        label: { kind: "readScreen", generation: bound.generation, target: termTarget, purpose: "reply" },
        run: () => orca.readScreen(handle, SCREEN_LINES),
      });
    }
  }

  // ---- startup ----

  async function stepStartup(ctx: StepContext<EffectLabel>): Promise<void> {
    // startup 已处理：此后的 tick 可以出队与派发读取。
    startupDone = true;
    // 上次退出时可能已经发出的消息——只认本进程启动前落盘的那些（构造时快照）；
    // 本进程已派发、仍在途的发送不能当成遗留清掉。不重发，告诉用户去核对，然后丢弃记录。
    let clearedLeftover = false;
    for (const [key, msg] of startupLeftovers) {
      if (state.inFlight[key] !== msg) continue; // 已被结清，不是遗留。
      notice(ctx, state.chatId, `上次退出时「${headLine(msg.text)}」可能已经发出，没有重发，请到对应的终端或 Orca 里核对。`);
      delete state.inFlight[key];
      clearedLeftover = true;
    }
    if (clearedLeftover) {
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
    const bound = state.bound;
    if (!bound) return;
    // Orca 还没有一份成功的快照时无从核对（与旧实现一致）：等第一个成功周期，
    // tick 里 view 仍是 unknown 就会重新核对。
    if (!orca.isReady()) return;
    if (bound.target.kind === "chat") {
      // Chat：先探一次接口。可用就按 RPC 核对，记录不在才解绑；不可用保留绑定，提示只读。
      const chatTarget = bound.target;
      const opId = ctx.nextOpId();
      if (!claimSlot(state, targetKey(chatTarget), "read", opId)) return;
      ctx.effect({ opId, label: { kind: "probe", generation: bound.generation, target: chatTarget }, run: () => orca.chatAvailability() });
      return;
    }
    // 终端：核对句柄与 agent 行（占读槽）。
    const termTarget = bound.target;
    const opId = ctx.nextOpId();
    if (!claimSlot(state, termTarget.paneKey, "read", opId)) return;
    const ref: TerminalRef = { worktreeId: termTarget.worktreeId, paneKey: termTarget.paneKey, handle: termTarget.handle };
    ctx.effect({ opId, label: { kind: "startup", generation: bound.generation, target: termTarget }, run: () => orca.getTerminalFresh(ref) });
  }

  // ---- shell 轮询 ----

  function stepShellPoll(ctx: StepContext<EffectLabel>): void {
    for (const job of [...persisted.shellJobs]) {
      if (job.endedAt !== null) continue;
      // 同一任务的轮询不重叠：上一轮还没回来就不再发下一轮（结果卡也只发一次）。
      if (shellPolling.has(job.id)) continue;
      shellPolling.add(job.id);
      const opId = ctx.nextOpId();
      opRecords.set(opId, { job });
      ctx.effect({ opId, label: { kind: "shell", phase: "poll", jobId: job.id }, run: () => deps.shell.poll(job) });
    }
  }

  // ---- 步骤收尾：关键落盘重试、推进队列、按键 FIFO ----

  async function stepTail(ctx: StepContext<EffectLabel>): Promise<void> {
    if (state.pendingSaveRetry) {
      const ok = await ctx.save();
      if (ok) markSaved(state);
    }
    // startup 之前不出队：磁盘上的绑定还没核对过。
    if (startupDone) await tryAdvance(ctx);
    pumpPendingKey(ctx);
  }

  /** 绑定目标空闲且队列非空就推进一次：切走再切回、核对失败、队首被拒后队列靠它继续走。 */
  async function tryAdvance(ctx: StepContext<EffectLabel>): Promise<void> {
    const check = canAdvance(state);
    if (!check.ok) return;
    const bound = state.bound!;
    const key = check.key;
    const opId = ctx.nextOpId();
    const claim = claimDequeue(state, key, opId);
    if (!claim) return;
    if (claim.inFlight) {
      // Chat：已在在途记录里。写盘成功才派发发送——磁盘上的旧状态里它还在队首，若照发，重启后会再发一次。
      const ok = await ctx.save();
      if (!ok) {
        dispatchRuleEffects(ctx, undoClaim(state, key, opId));
        return;
      }
      markSentAtDispatch(state, key, opId, bound.generation, sendBaseline(bound));
      if (bound.target.kind !== "chat") {
        releaseSlot(state, key, "write", opId);
        return;
      }
      const chatTarget = bound.target;
      const text = claim.message.text;
      ctx.effect({
        opId,
        label: { kind: "send", generation: bound.generation, target: chatTarget },
        run: () => orca.sendChat(chatTarget.sessionId, text),
      });
      return;
    }
    // 终端：核对（从登记起占写槽，核对期间终端忙）；核对通过、写盘成功才设 sent 并派发 send。
    if (bound.target.kind !== "terminal") return;
    const ref: TerminalRef = { worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: bound.target.handle };
    ctx.effect({
      opId,
      label: { kind: "verify", generation: bound.generation, target: bound.target, hand: null },
      run: () => orca.getTerminalFresh(ref),
    });
  }

  /** 写槽空闲时取一个按键去发（步骤末尾）。 */
  function pumpPendingKey(ctx: StepContext<EffectLabel>): void {
    const bound = state.bound;
    if (!bound || bound.target.kind !== "terminal") return;
    const key = bound.target.paneKey;
    const ops = opsOf(state, key);
    if (ops.pendingKeys.length === 0 || ops.writeSlot !== null) return;
    const opId = ctx.nextOpId();
    const taken = takePendingKey(state, key, opId);
    if (!taken) return;
    opRecords.set(opId, { pending: taken.pending, keyPhase: "refresh" });
    dispatchRuleEffects(ctx, taken.effects);
  }

  // ---- 效果结果的结清 ----

  async function stepEffectDone(event: EffectDone<EffectLabel>, ctx: StepContext<EffectLabel>): Promise<void> {
    const { opId, label, outcome } = event;
    const rec = opRecords.get(opId);
    if (rec) opRecords.delete(opId);
    const value = outcome.ok ? outcome.value : undefined;
    switch (label.kind) {
      case "notice":
        break;
      case "send":
        await doneSend(ctx, opId, label, outcome, rec);
        break;
      case "verify":
        await doneVerify(ctx, opId, label, outcome, rec);
        break;
      case "cancel":
        await doneCancel(ctx, opId, label, outcome, rec);
        break;
      case "close":
        await doneClose(ctx, opId, label, outcome, rec);
        break;
      case "readTurn":
        await doneReadTurn(ctx, opId, label, outcome, rec);
        break;
      case "readRequests":
        doneReadRequests(ctx, opId, label, outcome, rec);
        break;
      case "respond":
        await doneRespond(ctx, opId, label, outcome, rec);
        break;
      case "keyCheck":
        doneKeyCheck(ctx, opId, label, outcome, rec);
        break;
      case "readScreen":
        doneReadScreen(ctx, opId, label, outcome, rec);
        break;
      case "switch":
        await doneSwitch(ctx, opId, label, outcome.ok ? value : undefined, rec);
        break;
      case "startup":
        await doneStartup(ctx, opId, label, outcome, rec);
        break;
      case "probe":
        doneProbe(ctx, opId, label, outcome.ok ? value : undefined);
        break;
      case "adopt":
        await doneAdopt(ctx, opId, label, outcome.ok ? value : undefined, rec);
        break;
      case "shell":
        await doneShell(ctx, opId, label, outcome.ok ? value : undefined, rec);
        break;
      case "card":
        await doneCard(ctx, opId, label, outcome, rec);
        break;
      case "query":
        await doneQuery(ctx, opId, label, outcome, rec);
        break;
    }
  }

  /** 发送结果（Chat sendChat / 终端 send）：结清本操作不看标签；动视图只看当前绑定。 */
  async function doneSend(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "send" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    const result = outcome.ok && isSendResult(outcome.value) ? outcome.value : ({ ok: false, reason: "unknown" } as const);
    const hadInFlight = state.inFlight[key] !== undefined;
    const wasBound = state.bound;
    const effects = settleSend(state, { key, opId, label, result });
    if (rec?.messageId) {
      recordDelivery(rec.messageId, result);
      logInfo("session.forward.result", { messageId: rec.messageId, key: short(key), outcome: result.ok ? "accepted" : result.reason });
    }
    // settleSend 的 not_found（Chat gone）分支解绑了内存状态：同步到持久记录。
    const bindingLost = wasBound && !state.bound;
    if (bindingLost) syncBinding(null);
    // 出队的发送改变了在途记录与队列（两者与持久状态共享引用），必须落盘；手发的 deliveries 也要落盘。
    if (hadInFlight || bindingLost || rec?.messageId) {
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
    dispatchRuleEffects(ctx, effects);
  }

  /** 终端核对（发送前的两步）：核对通过才派发 send；出队的要先写盘。 */
  async function doneVerify(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "verify" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    // 迟到的核对（核对期间切走/切换过 A→B→A）：绑定代次已变，不发送、不动当前绑定与队列，
    // 只结清本操作。出队的消息仍在队首，等回到它时再走一遍。
    const boundNow = state.bound;
    const currentGen = boundNow !== null && boundNow.generation === label.generation && targetKey(boundNow.target) === key;
    if (!currentGen) {
      releaseSlot(state, key, "write", opId);
      if (label.hand) notice(ctx, state.chatId, "切换中：此消息未发送，请切换后重发。");
      return;
    }
    const error = !outcome.ok;
    const row = error ? null : outcome.value === null || outcome.value === undefined ? null : asTerminalSummary(outcome.value);
    const plan = planTerminalSend(state, { key, opId, label, row, error });
    if (plan.kind !== "ready") {
      dispatchRuleEffects(ctx, plan.effects);
      if (!error && row === null && label.target.kind === "terminal") {
        // 核对发现终端不在了：除报告外按“绑定丢失”处理——丢掉队列、解绑、回选择卡。
        // expected 传标签里的目标：期间切到别的目标时不误伤那一个，本操作照常结清。
        await loseBinding(ctx, "绑定的终端已不存在（Orca 可能重启过）", label.target);
        return;
      }
      // 核对不过（这一轮又忙了、agent 退出、CLI 报错）：退避到下一个成功 tick 再试，
      // 否则每个步骤末尾都会立即重试，核对效果无限循环（忙的情形 canAdvance 会挡住，这里统一退避最稳）。
      const ops = opsOf(state, key);
      if (ops.backoffSeq === null) ops.backoffSeq = state.tickSeq;
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
      return;
    }
    // 句柄可能换了新的：只有标签代次仍是当前绑定（延时回来的核对不碰新绑定）才写回，
    // 与在途写盘合并成一次。
    const bound = state.bound;
    const current = bound !== null && bound.generation === plan.generation && targetKey(bound.target) === key;
    const handleChanged = current && bound!.target.kind === "terminal" && !!row?.handle && row.handle !== bound!.target.handle;
    if (handleChanged && bound && bound.target.kind === "terminal") {
      bound.target = { kind: "terminal", worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: row!.handle! };
      syncBinding(bound.target);
    }
    if (plan.inFlight) {
      // 出队：核对通过、消息已移进在途。写盘成功才设 sent 并派发。
      const ok = await ctx.save();
      if (!ok) {
        dispatchRuleEffects(ctx, undoClaim(state, key, opId));
        return;
      }
    } else if (handleChanged) {
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
    // 普通 shell 终端（没有 agent 行）不设 sent：它没有回合可观察，设了会让第二条命令永远排队。
    if (row !== null && row.agent !== null) markSentAtDispatch(state, key, opId, plan.generation, plan.baseline);
    if (rec?.messageId) opRecords.set(opId, { messageId: rec.messageId });
    ctx.effect({ opId, label: plan.effect.label, run: () => orca.send(plan.effect.ref, plan.effect.text) });
  }

  /** 打断（Chat cancelChat / 终端 Esc）与回复卡取消按钮共用的结清。 */
  async function doneCancel(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "cancel" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    // 回复卡“取消”按钮：结果只回 toast、不动打断等待。
    if (rec?.cancelButton) {
      releaseSlot(state, key, "write", opId);
      const result = outcome.ok && isChatResult(outcome.value) ? outcome.value : ({ ok: false, reason: "unknown" } as const);
      if (result.ok) {
        if ("cancelled" in result && result.cancelled === false) rec.respond?.(toast("info", "这一轮已经结束了"));
        else rec.respond?.(toast("success", "已取消这一轮"));
      } else if (result.reason === "incompatible" || result.reason === "not_connected") {
        rec.respond?.(toast("error", `${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。`));
      } else {
        rec.respond?.(toast("error", "取消失败，请稍后重试"));
      }
      return;
    }
    const wasBound = state.bound;
    const chat = label.target.kind === "chat";
    const effects = chat
      ? settleCancel(state, { key, opId, label, result: outcome.ok && isChatResult(outcome.value) ? outcome.value : { ok: false, reason: "unknown" } })
      : settleEsc(state, { key, opId, label, result: outcome.ok && isSendResult(outcome.value) ? outcome.value : { ok: false, reason: "unknown" } });
    if (wasBound && !state.bound) {
      syncBinding(null);
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
    dispatchRuleEffects(ctx, effects);
  }

  /** /close 的结果：丢弃或保留队列、解绑或报告，都必须落盘才算生效。 */
  async function doneClose(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "close" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    const raw = outcome.ok && typeof outcome.value === "object" && outcome.value !== null ? outcome.value as Record<string, unknown> : null;
    let result: CloseOutcome;
    if (raw === null) result = { ok: false, reason: "unknown" };
    else if (raw.ok === true) result = { ok: true };
    else {
      const reason = typeof raw.reason === "string" ? raw.reason : "unknown";
      const detail = typeof raw.detail === "string" ? raw.detail : undefined;
      if (reason === "gone" || reason === "not_found" || reason === "not_connected" || reason === "incompatible" || reason === "still_running" || reason === "unknown") {
        result = { ok: false, reason, detail };
      } else result = { ok: false, reason: "failed", detail: detail ?? reason };
    }
    const wasBound = state.bound;
    const settled = settleClose(state, { opId, label, result });
    // settleClose 可能解绑：同步持久记录。
    if (wasBound && !state.bound) syncBinding(null);
    if (settled.mustPersist) {
      const ok = await ctx.save();
      if (ok) markSaved(state);
      else markSaveRetry(state);
    }
    dispatchRuleEffects(ctx, settled.effects);
  }

  /** tick 的 Chat 回合读取：null 是会话不在（recordMissing），失败只计数。 */
  async function doneReadTurn(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "readTurn" }>, outcome: { ok: boolean; value?: unknown; error?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    releaseSlot(state, key, "read", opId);
    const bound = state.bound;
    if (!bound || bound.generation !== label.generation || targetKey(bound.target) !== key || bound.target.kind !== "chat") return;
    const sessionId = bound.target.sessionId;
    if (!outcome.ok) {
      const error = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      const code = error.message.split(":")[0]?.trim() || "unknown";
      logError("live.chat.read.failed", error, { sessionId: idHint(sessionId) });
      dispatchRuleEffects(ctx, noteReadFailure(state, code));
      return;
    }
    if (outcome.value === null || outcome.value === undefined) {
      logInfo("live.chat.gone", { sessionId: idHint(sessionId) });
      await loseBinding(ctx, "这个 Chat 会话已不在");
      return;
    }
    applyChatView(ctx, bound, outcome.value as ChatTurnView);
  }

  /** 待处理请求读取：对齐卡列表（新 item 发卡、revision 变化换卡、消失置为已在别处处理）。 */
  function doneReadRequests(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "readRequests" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): void {
    const key = targetKey(label.target);
    releaseSlot(state, key, "read", opId);
    const bound = state.bound;
    if (!bound || bound.generation !== label.generation || targetKey(bound.target) !== key || bound.target.kind !== "chat") return;
    if (!outcome.ok || !Array.isArray(outcome.value)) return;
    reconcileChatRequests(ctx, bound, outcome.value as ChatRequest[]);
  }

  /** 审批/提问应答的结果：写卡 + toast；gone 走绑定丢失。 */
  async function doneRespond(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "respond" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const key = targetKey(label.target);
    releaseSlot(state, key, "write", opId);
    const respond = rec?.respond;
    const card = rec?.request;
    const result = outcome.ok && isChatResult(outcome.value) ? outcome.value : ({ ok: false, reason: "unknown" } as const);
    if (!respond || !card) return;
    const stillOpen = state.bound?.requests.get(card.itemId) === card;
    if (result.ok) {
      const note = respondNote(card, rec!.option!.optionId, rec!.option!.label);
      card.state = "settled";
      card.note = note;
      if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
      respond(toast("success", note));
      return;
    }
    if (result.reason === "resolved") {
      card.state = "settled";
      card.note = "这个请求已经处理过了。";
      if (card.messageId) cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
      respond(toast("info", "这个请求已经处理过了"));
      return;
    }
    if (result.reason === "stale") {
      respond(toast("warning", "请求已更新，请看最新的卡"));
      return;
    }
    if (result.reason === "gone") {
      if (stillOpen) await loseBinding(ctx, "这个 Chat 会话已不在");
      respond(toast("error", "这个 Chat 会话已不在"));
      return;
    }
    if (result.reason === "incompatible" || result.reason === "not_connected") {
      respond(toast("error", `${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。`));
      return;
    }
    respond(toast("error", "处理失败，请稍后重试"));
  }

  /** 终端按键的两步结清：刷新核对 → 比对一致才发键 → 发完读画面、释放写槽。 */
  function doneKeyCheck(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "keyCheck" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): void {
    const key = targetKey(label.target);
    const pending = rec?.pending;
    if (!pending) {
      releaseSlot(state, key, "write", opId);
      return;
    }
    if (rec?.keyPhase === "refresh") {
      // 核对本身失败（getTerminalFresh 在轮询失败时抛错）：不能拿缓存行当“还在该提示”，
      // 视同不可确认——不发键、作废剩余同提示的按键，按连通性给文案。
      const row = outcome.ok && outcome.value !== null && outcome.value !== undefined ? asTerminalSummary(outcome.value) : null;
      const check = checkPendingKey(state, { key, opId, pending, row });
      if (check.action === "drop") {
        const note = state.connected
          ? toast("warning", "提示已变化，请看最新的卡")
          : toast("error", OUTCOME_TEXT.not_connected);
        pending.reply(note);
        for (const p of check.dropped) p.reply(note);
        dispatchRuleEffects(ctx, check.effects);
        return;
      }
      // 发键沿用同一个操作 id：写槽从刷新起一直占着，到发键与读画面结束才释放。
      opRecords.set(opId, { pending, keyPhase: "send" });
      dispatchRuleEffects(ctx, check.effects);
      return;
    }
    // 发键完成：回 toast，读一次画面把需要处理卡更新成新内容，读完释放写槽。
    const result = outcome.ok && isSendResult(outcome.value) ? outcome.value : ({ ok: false, reason: "unknown" } as const);
    if (result.ok) pending.reply(toast("success", "已发送"));
    else if (result.reason === "unknown") pending.reply(toast("warning", "按键结果不确定，请看终端"));
    else if (result.reason === "not_found") pending.reply(toast("error", "终端已不存在，按键未发送"));
    else if (result.reason === "not_connected") pending.reply(toast("error", "Orca 未连接，按键未发送"));
    else pending.reply(toast("warning", "Orca 拒绝了这次按键"));
    const readOpId = ctx.nextOpId();
    opRecords.set(readOpId, { releaseWrite: opId });
    ctx.effect({
      opId: readOpId,
      label: { kind: "readScreen", generation: pending.generation, target: { kind: "terminal", worktreeId: pending.ref.worktreeId, paneKey: pending.ref.paneKey, handle: pending.ref.handle }, purpose: "attention" },
      run: () => orca.readScreen(pending.ref.handle, SCREEN_LINES),
    });
  }

  /** 读画面（reply 进展 / final 收尾兜底 / attention 需要处理卡）。 */
  function doneReadScreen(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "readScreen" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): void {
    const bound = state.bound;
    if (!bound || bound.generation !== label.generation || targetKey(bound.target) !== keyOfLabel(label)) {
      // 发键之后的读画面结束要释放写槽（即使绑定已切走：槽按操作 id 释放）。
      if (rec?.releaseWrite) releaseSlot(state, keyOfLabel(label), "write", rec.releaseWrite);
      return;
    }
    const screen = outcome.ok && Array.isArray(outcome.value) ? outcome.value as string[] : [];
    const screenTurn = rec?.screenTurn;
    if (label.purpose === "final") {
      // 兜底画面绑定的是发起收尾时的那张回复卡（screenTurn）；结果回来时新回合可能已经开始，
      // 也只写旧卡，不动新回合。screenTurn === null 表示收尾时没有卡，按无卡收尾处理。
      if (screenTurn === undefined) return;
      const row = rec?.screenRow ?? (bound.view !== "unknown" && bound.view.kind === "terminal" ? bound.view.row : null);
      if (row) finalizeTerminalTurn(ctx, row, screenTurn, { text: screen.join("\n"), incomplete: true });
      return;
    }
    if (label.purpose === "reply") {
      const turn = bound.turn;
      if (!turn || turn.sealed || screenTurn === undefined || screenTurn !== turn) return;
      const same = turn.view.screen !== null && turn.view.screen.length === screen.length && turn.view.screen.every((line, i) => line === screen[i]);
      if (same) return;
      offerReplyCard(ctx, turn, { ...turn.view, screen, updatedAt: now() });
      return;
    }
    // attention：更新需要处理卡的内容与序号；发键流程的读画面在这里收尾（释放写槽取下一个键）。
    const attention = bound.attention;
    if (attention && !attention.expired) {
      attention.screen = screen;
      attention.seq += 1;
      const card = cards.attention({ terminal: attention.terminal, screen, expired: false, seq: attention.seq });
      if (attention.messageId) cardEffect(ctx, "attention", () => feishu.updateCard(attention.messageId!, card), { attention });
      else cardEffect(ctx, "attention", () => feishu.sendCard(state.chatId, card), { attention });
    }
    if (rec?.releaseWrite) releaseSlot(state, keyOfLabel(label), "write", rec.releaseWrite);
  }

  function keyOfLabel(label: EffectLabel): string {
    return "target" in label ? targetKey(label.target) : "";
  }

  /** 切换核对的结果：采纳（递增代次、旧卡过期）或失败；点的那张卡就地改成当前目标。 */
  async function doneSwitch(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "switch" }>, value: unknown, rec?: OpRecord): Promise<void> {
    releaseSlot(state, targetKey(label.target), "read", opId);
    const probe = (typeof value === "object" && value !== null ? value : {}) as SwitchProbe;
    const target = rec?.target ?? label.target;
    const result: SwitchCheckResult = {
      ok: probe.ok === true,
      view: probe.terminal ? { kind: "terminal", row: probe.terminal } : probe.view ? { kind: "chat", chat: probe.view } : null,
      why: probe.why,
    };
    // 核对到的句柄就是新绑定的句柄。
    const adoptTarget: Target = probe.ok && probe.terminal && target.kind === "terminal"
      ? { kind: "terminal", worktreeId: target.worktreeId, paneKey: target.paneKey, handle: probe.terminal.handle ?? target.handle }
      : target;
    const adoption = settleSwitchCheck(state, { opId, target: adoptTarget, result });
    if (adoption.kind === "stale") {
      rec?.respond?.(toast("info", "正在切换，请稍候"));
      return;
    }
    if (adoption.kind === "failed") {
      // 失败说明走 toast（现有实现是发文字；此处一并交代，不再另发消息）。
      const text = "effects" in adoption ? adoption.effects.map((e) => e.kind === "sendText" ? e.text : "").join("") : "";
      rec?.respond?.(toast("error", text || "未切换，保留原绑定。"));
      return;
    }
    // 采纳：落盘、把点的那张卡改成“当前目标”、回 toast。
    // 只有从选择卡点过来的才动 picker 字段（短卡的就地更新不动 pickerMessageId/revision）。
    if (rec?.pickerRev !== undefined) syncBinding(adoptTarget, { messageId: rec.cardMessageId ?? null, revision: rec.pickerRev + 1 });
    else syncBinding(adoptTarget);
    reopenTarget(state, targetKey(adoptTarget));
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
    dispatchRuleEffects(ctx, adoption.effects);
    const bound = state.bound!;
    // 切换核对带回了终端行：装上视图并开始跟进（working 开卡、提示开需要处理卡）。
    if (probe.terminal && bound.target.kind === "terminal") await adoptTerminalView(ctx, bound, probe.terminal);
    if (rec?.cardMessageId && rec.epoch !== undefined && rec.epoch === sessionCardEpoch) {
      const card = probe.terminal && bound.target.kind === "terminal"
        ? cards.current({ terminal: probe.terminal, workspace: workspaceOf(bound.target) })
        : cards.chatCurrent({
          chat: probe.chat ?? {
            sessionId: bound.target.kind === "chat" ? bound.target.sessionId : "",
            worktreeId: bound.target.worktreeId, agent: null, title: "Chat",
            state: "done", stateStartedAt: null, lastAssistantMessage: null,
          },
          workspace: workspaceOf(bound.target), availability: state.availability,
        });
      cardEffect(ctx, "current", () => feishu.updateCard(rec.cardMessageId!, card));
    }
    rec?.respond?.(toast("success", "已切换"));
    // 采纳后的第一个周期自己读回合；不等下一个 tick 也可以先把队列推进（stepTail 会做）。
    if (bound.target.kind === "chat" && state.availability === "available" && opsOf(state, targetKey(bound.target)).readSlot === null) {
      const readOpId = ctx.nextOpId();
      if (claimSlot(state, targetKey(bound.target), "read", readOpId)) {
        const sessionId = bound.target.sessionId;
        ctx.effect({
          opId: readOpId,
          label: { kind: "readTurn", generation: bound.generation, target: bound.target },
          run: () => orca.readChatTurn(sessionId),
        });
      }
    }
  }

  /** 启动核对（Chat 读回合 / 终端核句柄）：核对完成装基线；记录不在就解绑。 */
  async function doneStartup(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "startup" }>, outcome: { ok: boolean; value?: unknown; error?: unknown }, rec?: OpRecord): Promise<void> {
    releaseSlot(state, targetKey(label.target), "read", opId);
    const bound = state.bound;
    // 目标或绑定代次对不上（结果迟到、已切到别的目标）：只结清本操作。
    if (!bound || bound.generation !== label.generation || targetKey(bound.target) !== targetKey(label.target)) return;
    if (!outcome.ok) {
      // 核对失败：不能当成不在（也不能当成在）；下个 tick 会重试（view 仍是 unknown，按忙处理）。
      return;
    }
    if (bound.target.kind === "chat") {
      if (outcome.value === null || outcome.value === undefined) {
        await loseBinding(ctx, "上次绑定的 Chat 会话已不在");
        return;
      }
      applyChatView(ctx, bound, outcome.value as ChatTurnView);
      return;
    }
    const row = outcome.value === null || outcome.value === undefined ? null : asTerminalSummary(outcome.value);
    if (!row) {
      await loseBinding(ctx, "上次绑定的终端已不在（Orca 可能重启过）");
      return;
    }
    await adoptTerminalView(ctx, bound, row);
    if (bound.target.kind === "terminal" && row.handle && row.handle !== bound.target.handle) {
      bound.target = { kind: "terminal", worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: row.handle };
      syncBinding(bound.target);
      const ok = await ctx.save();
      if (ok) markSaved(state); else markSaveRetry(state);
    }
  }

  /**
   * 采纳一个终端为当前绑定前：它若已经没有 agent 行（agent 退出、只剩 shell），它上面
   * “给 agent 的”排队消息不能当命令写进 shell。丢弃这些、落盘并逐条列出；普通 shell 上
   * 合法排进来的命令（forAgent 明确为 false）留着照常出队。在途记录属于正在进行的发送，
   * 只由那次发送的结果结清，这里不动它（否则发送随后成功、用户按“没有发出”重发会执行两次）。
   *
   * 走到这里的原因：本进程停机/切走期间 agent 退出，首份快照就是基线，没有“agent 消失”
   * 事件可清队列；上一轮又放开了“普通 shell 照常出队”。之后在这个 shell 上新排的消息
   * 按普通 shell 的出队规则正常发送（不再经过这里）。
   */
  async function dropMessagesForExitedAgent(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>): Promise<void> {
    const key = targetKey(bound.target);
    const queued = state.queue[key] ?? [];
    const dropped = queued.filter(isForAgent);
    if (dropped.length === 0) return;
    const kept = queued.filter((m) => !isForAgent(m));
    if (kept.length > 0) state.queue[key] = kept; else delete state.queue[key];
    const ops = state.ops.get(key);
    if (ops) ops.retryNoticedFor = null;
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
    notice(ctx, state.chatId, `终端里的 agent 已退出，这些排队消息没有发出：${dropped.map((m) => headLine(m.text)).join("｜")}`);
  }

  /**
   * 终端视图装上（启动核对、切换采纳）：绑定到一个还在轮次里的终端时开始跟进——
   * working 开回复卡、waiting/blocked 开需要处理卡；done 只装视图（等变化事件）。
   */
  async function adoptTerminalView(ctx: StepContext<EffectLabel>, bound: NonNullable<SessionState["bound"]>, row: TerminalSummary): Promise<void> {
    if (row.agent === null) await dropMessagesForExitedAgent(ctx, bound);
    bound.view = { kind: "terminal", row };
    if (row.lastAssistantMessage) bound.lastMessage = row.lastAssistantMessage;
    if (row.state === "working") {
      startTerminalTurn(ctx, row);
      return;
    }
    if (isPromptState(row.state)) {
      bound.attention = newAttention(row);
      const handle = row.handle ?? (bound.target.kind === "terminal" ? bound.target.handle : "");
      ctx.effect({
        opId: ctx.nextOpId(),
        label: { kind: "readScreen", generation: bound.generation, target: bound.target, purpose: "attention" },
        run: () => orca.readScreen(handle, SCREEN_LINES),
      });
    }
  }

  /** 启动时的可用性探测：可用就接着核对回合；不可用保留绑定、提示只读。 */
  function doneProbe(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "probe" }>, value: unknown): void {
    releaseSlot(state, targetKey(label.target), "read", opId);
    const bound = state.bound;
    if (!bound || bound.generation !== label.generation || targetKey(bound.target) !== targetKey(label.target) || bound.target.kind !== "chat") return;
    const availability = value === "available" || value === "unreachable" || value === "incompatible" ? value : "unreachable";
    // 探测结果就是当前的 Chat 可用性：后续判忙、拒发都用它（不必等下一个 tick）。
    // 连通性（state.connected）只由 tick 结果决定，探测不动它。
    state.availability = availability;
    if (availability !== "available") {
      notice(ctx, state.chatId, `上次绑定的 Chat 现在只读：${CHAT_UNAVAILABLE_TEXT[availability]}。仍可以选中它、看 /history；发消息、审批、取消、关闭现在都用不了。`);
      return;
    }
    const opId2 = ctx.nextOpId();
    if (!claimSlot(state, targetKey(bound.target), "read", opId2)) return;
    const sessionId = bound.target.sessionId;
    ctx.effect({ opId: opId2, label: { kind: "startup", generation: bound.generation, target: bound.target }, run: () => orca.readChatTurn(sessionId) });
  }

  /** 启动/新开/launch 的结果：拿到 ref（或 Chat 的 target）后再核对一次、采纳。 */
  async function doneAdopt(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "adopt" }>, value: unknown, rec?: OpRecord): Promise<void> {
    const created = rec?.created === true;
    const failSwitch = (): void => {
      // 受理时的 loading toast 已经回了（或被 channel 竞速丢弃）：失败走文字说明。
      if (state.switching !== null && state.switching.opId === opId) state.switching = null;
    };
    if (label.surface === "chat") {
      const launched = (typeof value === "object" && value !== null ? value : null) as { ok?: boolean; reason?: string; detail?: string; target?: { sessionId: string } } | null;
      if (!launched?.ok || !launched.target?.sessionId) {
        if (launched?.reason === "unsupported") {
          notice(ctx, state.chatId, "这个 agent 不支持 Chat，请选终端。");
        } else {
          notice(ctx, state.chatId, `没能把 ${label.agent ?? "agent"} 开成 Chat（${detailLine(launched?.detail ?? "agent launch 没有返回")}），请稍后再试。`);
        }
        failSwitch();
        return;
      }
      // Chat 开出来了：空 Chat 在发出第一条消息之前不进快照（T0），直接按返回的 sessionId 采纳。
      const sessionId = launched.target.sessionId;
      const target: Target = { kind: "chat", worktreeId: (rec?.target as { worktreeId: string } | undefined)?.worktreeId ?? "", sessionId };
      if (rec) rec.target = target;
      await settleAndAdopt(ctx, opId, target, null, rec, null);
      return;
    }
    // 终端：拿到 ref 后再核对一次快照（agent 行可能还没报到）。
    const ref = (typeof value === "object" && value !== null && "paneKey" in value ? value : null) as TerminalRef | null;
    if (!ref) {
      notice(ctx, state.chatId, label.agent === null ? "没能新开终端，请稍后再试。" : `没能启动 ${label.agent}，请稍后再试。`);
      failSwitch();
      return;
    }
    const target: Target = { kind: "terminal", worktreeId: ref.worktreeId, paneKey: ref.paneKey, handle: ref.handle };
    if (rec) {
      rec.target = target;
      opRecords.set(opId, rec);
    }
    if (!claimSlot(state, targetKey(target), "read", opId)) {
      notice(ctx, state.chatId, "未能启动或新开这个目标，保留原绑定。");
      failSwitch();
      return;
    }
    ctx.effect({
      opId,
      label: { kind: "switch", target },
      run: async () => {
        const summary = await orca.getTerminalFresh(ref).catch(() => null);
        if (summary?.handle) return { ok: true, terminal: summary };
        if (created) {
          // 新开的终端：agent 行要等它自己报到；核对不到不算失败，按“启动中”采纳。
          return {
            ok: true,
            terminal: { paneKey: ref.paneKey, handle: ref.handle, title: label.agent ?? "shell", agent: label.agent, state: null, stateStartedAt: null, sessionId: null, lastAssistantMessage: null, tool: null },
          };
        }
        return { ok: false, why: summary ? "terminal-starting" : "terminal-gone" };
      },
    });
  }

  /** Chat 采纳（launchChat 路径）：settleSwitchCheck + 落盘 + 就地改卡。 */
  async function settleAndAdopt(ctx: StepContext<EffectLabel>, opId: OpId, target: Target, view: ChatTurnView | null, rec: OpRecord | undefined, probeChat: ChatSummary | null): Promise<void> {
    const adoption = settleSwitchCheck(state, { opId, target, result: { ok: true, view: view ? { kind: "chat", chat: view } : null } });
    if (adoption.kind === "stale") {
      rec?.respond?.(toast("info", "正在切换，请稍候"));
      return;
    }
    if (adoption.kind === "failed") return;
    if (rec?.pickerRev !== undefined) syncBinding(target, { messageId: rec.cardMessageId ?? null, revision: rec.pickerRev + 1 });
    else syncBinding(target);
    reopenTarget(state, targetKey(target));
    const ok = await ctx.save();
    if (ok) markSaved(state); else markSaveRetry(state);
    dispatchRuleEffects(ctx, adoption.effects);
    const bound = state.bound!;
    if (rec?.cardMessageId && rec.epoch !== undefined && rec.epoch === sessionCardEpoch) {
      const chat: ChatSummary = probeChat ?? chatSummaryOf(target.kind === "chat" ? target.sessionId : "") ?? {
        sessionId: target.kind === "chat" ? target.sessionId : "",
        worktreeId: target.worktreeId, agent: rec.agent ?? null, title: rec.agent ?? "Chat",
        state: "done", stateStartedAt: null, lastAssistantMessage: null,
      };
      cardEffect(ctx, "current", () => feishu.updateCard(rec.cardMessageId!, cards.chatCurrent({ chat, workspace: workspaceOf(bound.target), availability: state.availability })));
    }
    rec?.respond?.(toast("success", "已切换"));
    // 空 Chat 不在快照里，读回合也无从读起（发出第一条消息后才会进快照）：采纳后不读。
  }

  /** shell 效果的结清：启动入表、轮询到结束就补发结果、kill 前的死活确认。 */
  async function doneShell(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "shell" }>, value: unknown, rec?: OpRecord): Promise<void> {
    if (label.phase === "start") {
      if (typeof value !== "object" || value === null) {
        notice(ctx, state.chatId, "命令未能启动。");
        return;
      }
      const job = value as ShellJob;
      logInfo("shell.started", { id: job.id, cwd: job.cwd, pid: job.pid });
      persisted.shellJobs.push(job);
      if (persisted.shellJobs.length > SHELL_JOB_LIMIT) {
        // 只丢已经结束的记录。丢掉还在跑的，就等于永远收不到它的结果，也丢掉了它的 pid。
        const over = persisted.shellJobs.length - SHELL_JOB_LIMIT;
        const doomed = new Set(persisted.shellJobs.filter((j) => j.endedAt !== null).slice(0, over).map((j) => j.id));
        persisted.shellJobs = persisted.shellJobs.filter((j) => !doomed.has(j.id));
      }
      await ctx.save().then((ok) => { if (ok) markSaved(state); else markSaveRetry(state); });
      notice(ctx, state.chatId, `已启动 #${job.id}\n${job.command}\n工作目录：${job.cwd}\n结束时把结果发到这里；/shell log ${job.id} 看当前输出。`);
      ensureShellPoller();
      // 立刻看一次：大部分命令一秒内就结束了，没必要等一个轮询周期才回结果。
      executor.post({ type: "shellPoll" });
      return;
    }
    if (label.phase === "poll") {
      shellPolling.delete(label.jobId);
      if (rec?.killConfirm) {
        // kill 前的死活确认：已经结束就不再开枪，没结束才发信号。
        const settled = typeof value === "object" && value !== null ? value as ShellJob : rec.job!;
        if (settled.endedAt !== null) {
          const index = persisted.shellJobs.findIndex((j) => j.id === settled.id);
          if (index >= 0) persisted.shellJobs[index] = settled;
          notice(ctx, state.chatId, `#${settled.id} 已经结束了。`);
          return;
        }
        const job = rec.job!;
        ctx.effect({ opId: ctx.nextOpId(), label: { kind: "shell", phase: "kill", jobId: job.id }, run: () => deps.shell.kill(job) });
        notice(ctx, state.chatId, `已向 #${job.id} 发送终止信号。`);
        return;
      }
      if (typeof value !== "object" || value === null || rec?.job === undefined) return;
      const next = value as ShellJob;
      const index = persisted.shellJobs.findIndex((j) => j.id === next.id);
      if (index < 0) return;
      // “已通知”以落盘记录为准（按 id 判重）：kill 的死活确认与定时轮询会重叠，
      // 两个结果都带回同一个已结束的任务时，只允许发一次结果卡。
      const prev = persisted.shellJobs[index];
      const alreadyNotified = prev?.notified === true || next.notified === true;
      const changed = next.endedAt !== rec.job.endedAt || next.exitCode !== rec.job.exitCode;
      persisted.shellJobs[index] = { ...next, notified: alreadyNotified };
      if (!changed) return;
      {
        const ok = await ctx.save();
        if (ok) markSaved(state); else markSaveRetry(state);
      }
      if (next.endedAt !== null && !alreadyNotified) {
        persisted.shellJobs[index] = { ...next, notified: true };
        {
          const ok = await ctx.save();
          if (ok) markSaved(state); else markSaveRetry(state);
        }
        const notifiedJob = persisted.shellJobs[index] ?? { ...next, notified: true };
        const opId2 = ctx.nextOpId();
        opRecords.set(opId2, { job: notifiedJob });
        ctx.effect({ opId: opId2, label: { kind: "shell", phase: "tail", jobId: next.id }, run: () => deps.shell.readTail(notifiedJob, SHELL_LOG_TAIL) });
      }
      if (!persisted.shellJobs.some((j) => j.endedAt === null)) stopShellPoller();
      return;
    }
    if (label.phase === "tail") {
      const job = rec?.job;
      if (!job) return;
      // 结果卡是效果，不在步骤里直接发（步骤只登记效果）。
      ctx.effect({ opId: ctx.nextOpId(), label: { kind: "card", purpose: "event" }, run: () => reportShellJob(job, typeof value === "string" ? value : "") });
      return;
    }
    // kill 之后投一次轮询，尽快把终态带回来。
    if (label.phase === "kill") {
      executor.post({ type: "shellPoll" });
      return;
    }
  }

  /** 发卡/写卡的回执：按 purpose 把 messageId 记到对应位置；失败按 purpose 处置。 */
  async function doneCard(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "card" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    const messageId = typeof outcome.value === "string" ? outcome.value : null;
    if (label.purpose === "reply") {
      // 回复卡写协调器：清在途、记时间；积压的新帧等 cardDue。
      if (writer.writing) {
        writer.writing = false;
        writer.lastWriteAt = now();
        if (writer.pending.size > 0) scheduleCardDue();
      }
    }
    if (!outcome.ok) {
      // 危险命令的确认卡没发出去：清掉暂存的命令（不能留着一个用户看不到的确认）。
      if (rec?.shellConfirm !== undefined) {
        if (persisted.shellPending?.id === rec.shellConfirm) {
          persisted.shellPending = null;
          const ok = await ctx.save();
          if (ok) markSaved(state); else markSaveRetry(state);
        }
        notice(ctx, state.chatId, "确认卡发送失败，命令未执行。");
        return;
      }
      // 真正的拒绝：建卡失败后这张回复卡不再写；收尾卡的正文并进提醒。
      if (rec?.turn && !rec.turn.messageId) rec.turn.creationFailed = true;
      if (rec?.finalize) {
        const { reminder, view, chatId } = rec.finalize;
        notice(ctx, chatId, view.text ? `${reminder}\n${view.text}` : reminder);
      } else {
        logErr(`card ${label.purpose}`, new Error("card write failed"));
      }
      return;
    }
    switch (label.purpose) {
      case "picker": {
        if (messageId === null) return;
        binding.pickerMessageId = messageId;
        persisted.binding = { ...binding };
        const ok = await ctx.save();
        if (ok) markSaved(state); else markSaveRetry(state);
        rememberNavigation(messageId, state.chatId);
        return;
      }
      case "pickerLevel": {
        binding.pickerWorkspaceId = rec?.workspaceId ?? null;
        persisted.binding = { ...binding };
        const ok = await ctx.save();
        if (ok) markSaved(state); else markSaveRetry(state);
        return;
      }
      case "navigation": {
        if (messageId === null) return;
        rememberNavigation(messageId, state.chatId);
        return;
      }
      case "history": {
        if (messageId === null || !rec?.history) return;
        if (history) navigationCards.delete(history.messageId);
        history = {
          position: rec.history.chat ? null : rec.history.position,
          chatPosition: rec.history.chat ? rec.history.chatPosition ?? null : null,
          messageId,
          chatId: state.chatId,
        };
        rememberNavigation(messageId, state.chatId);
        return;
      }
      case "reply": {
        const turn = rec?.turn;
        if (turn) {
          if (messageId !== null && !turn.messageId) turn.messageId = messageId;
          else if (messageId === null && !turn.messageId && !turn.creationFailed) {
            // 建卡超时（写卡链兜底放行）：不知道建没建成，下个节流间隔用最新内容重试。
            queuePending(turn, turn.view);
          }
        } else if (rec?.finalize) {
          const { reminder, chatId } = rec.finalize;
          notice(ctx, chatId, reminder);
        }
        return;
      }
      case "request": {
        const card = rec?.request;
        if (card && messageId !== null) {
          card.messageId = messageId;
          // 发卡期间这张卡被作废/处理了：刚发出去的卡立刻写成对应状态。
          if (card.state !== "open") {
            cardEffect(ctx, "request", () => feishu.updateCard(card.messageId!, renderRequestCard(card, cards)));
          }
        }
        return;
      }
      case "attention": {
        // 用发起时那张卡（可能已被过期、bound.attention 已清）：拿到 messageId 后补写。
        const attention = rec?.attention;
        if (attention && messageId !== null && attention.messageId === null) {
          attention.messageId = messageId;
          if (attention.expired) {
            cardEffect(ctx, "attention", () => feishu.updateCard(attention.messageId!, cards.attention({
              terminal: attention.terminal, screen: attention.screen, expired: true, seq: attention.seq,
            })));
          }
        }
        return;
      }
      default:
        return;
    }
  }

  /** 只读查询的结清：按 purpose 组装卡片或文字。 */
  async function doneQuery(ctx: StepContext<EffectLabel>, opId: OpId, label: Extract<EffectLabel, { kind: "query" }>, outcome: { ok: boolean; value?: unknown }, rec?: OpRecord): Promise<void> {
    if (!outcome.ok) {
      handleQueryFailure(ctx, label.purpose, rec);
      return;
    }
    const value = outcome.value;
    switch (label.purpose) {
      case "listTerminals": {
        if (!Array.isArray(value) || rec?.cardMessageId === undefined) return;
        // 这张卡已被更新的点击取代（epoch 变了）：旧结果不得覆盖新卡。
        if (rec.epoch === undefined || rec.epoch !== sessionCardEpoch) return;
        const workspaceId = rec.workspaceId!;
        const workspace = orca.listWorkspaces().find((w) => w.id === workspaceId) ?? null;
        if (!workspace || rec.generation !== state.generation) return;
        const terminals = value as TerminalSummary[];
        terminalRefs = new Map(terminals.flatMap((t) => (t.handle ? [[t.paneKey, { worktreeId: workspaceId, paneKey: t.paneKey, handle: t.handle }] as const] : [])));
        const card = cards.sessionPicker({
          workspace,
          terminals,
          chats: workspace.chats,
          pickerRevision: rec.pickerRev ?? binding.pickerRevision,
          currentPaneKey: state.bound?.target.kind === "terminal" ? state.bound.target.paneKey : binding.target?.kind === "terminal" ? binding.target.paneKey : null,
          currentChatSessionId: state.bound?.target.kind === "chat" ? state.bound.target.sessionId : binding.target?.kind === "chat" ? binding.target.sessionId : null,
          connected: true,
          truncated: orca.truncated(),
        });
        cardEffect(ctx, "pickerLevel", () => feishu.updateCard(rec.cardMessageId!, card), { workspaceId, epoch: rec.epoch });
        return;
      }
      case "installedAgents": {
        if (!Array.isArray(value) || rec?.cardMessageId === undefined) return;
        if (rec.epoch === undefined || rec.epoch !== sessionCardEpoch) return;
        const workspace = orca.listWorkspaces().find((w) => w.id === rec.workspaceId) ?? null;
        if (!workspace || rec.generation !== state.generation) return;
        const card = cards.agentPicker({ workspace, agents: value as Array<{ id: string; name: string }>, pickerRevision: rec.pickerRev ?? binding.pickerRevision });
        cardEffect(ctx, "current", () => feishu.updateCard(rec.cardMessageId!, card), { epoch: rec.epoch });
        return;
      }
      case "overview": {
        if (typeof value !== "object" || value === null) return;
        const bound = binding.target ?? null;
        cardEffect(ctx, "navigation", () => feishu.sendCard(state.chatId, cards.overview({
          workspaces: orca.listWorkspaces(),
          currentPaneKey: bound?.kind === "terminal" ? bound.paneKey : null,
          currentChatSessionId: bound?.kind === "chat" ? bound.sessionId : null,
          boundWorktreeId: bound?.worktreeId ?? null,
          boundChatId: state.chatId,
          chatAvailability: state.availability,
          status: value as import("./contracts.js").StatusSnapshot,
        })));
        return;
      }
      case "status": {
        const terminal = asTerminalSummary(value);
        if (!terminal) {
          notice(ctx, state.chatId, "当前终端不可用（不存在或已关闭），请重新选择终端。");
          return;
        }
        const bound = state.bound;
        if (!bound || bound.target.kind !== "terminal") return;
        // 只在代次与目标都未变时才写回句柄：迟到的 /status（期间切过）不得改当前绑定。
        const sameGen = rec?.generation === state.generation;
        if (sameGen && terminal.handle && terminal.handle !== bound.target.handle) {
          bound.target = { kind: "terminal", worktreeId: bound.target.worktreeId, paneKey: bound.target.paneKey, handle: terminal.handle };
          syncBinding(bound.target);
          const ok = await ctx.save();
          if (ok) markSaved(state); else markSaveRetry(state);
        }
        const workspace = orca.listWorkspaces().find((w) => w.id === (rec?.workspaceId ?? bound.target.worktreeId)) ?? null;
        cardEffect(ctx, "current", () => feishu.sendCard(state.chatId, cards.current({ terminal, workspace })));
        return;
      }
      case "history": {
        if (value === null || typeof value !== "object" || rec?.history === undefined) {
          notice(ctx, state.chatId, "历史读取或发送失败，位置未推进，请稍后重试。");
          return;
        }
        const page = value as import("./history.js").HistoryPage;
        const bound = state.bound;
        if (!bound || bound.target.kind !== "terminal" || rec.generation !== state.generation) return;
        const terminal = bound.view !== "unknown" && bound.view.kind === "terminal" ? bound.view.row : rowOf(bound.target.paneKey);
        if (!terminal) return;
        cardEffect(ctx, "history", () => feishu.sendCard(state.chatId, cards.history({
          terminal, workspace: workspaceOf(bound.target), messages: page.messages, hasOlder: page.hasOlder, screen: page.screen,
        })), { history: { chat: false, position: page.position, chatPosition: null } });
        return;
      }
      case "chatHistory": {
        if (value === null || typeof value !== "object" || rec?.history === undefined) {
          notice(ctx, state.chatId, "历史读取或发送失败，位置未推进，请稍后重试。");
          return;
        }
        const page = value as import("./history.js").ChatHistoryPage;
        const bound = state.bound;
        if (!bound || bound.target.kind !== "chat" || rec.generation !== state.generation) return;
        const chat = chatSummaryOf(bound.target.sessionId) ?? { sessionId: bound.target.sessionId, worktreeId: bound.target.worktreeId, agent: null, title: "Chat", state: "done", stateStartedAt: null, lastAssistantMessage: null };
        cardEffect(ctx, "history", () => feishu.sendCard(state.chatId, cards.chatHistory({
          chat, workspace: workspaceOf(bound.target), messages: page.messages, hasOlder: page.hasOlder, via: page.position.source,
        })), { history: { chat: true, position: null, chatPosition: page.position } });
        return;
      }
      case "workspaceCreate": {
        const result = (typeof value === "object" && value !== null ? value : null) as { ok?: boolean; worktreeId?: string; detail?: string } | null;
        if (result?.ok) {
          notice(ctx, state.chatId, `已创建 workspace「${rec?.text ?? ""}」。发 /sessions 刷新后就能选它。`);
          return;
        }
        const detail = result?.detail ?? "worktree create 没有返回";
        notice(ctx, state.chatId, detail.includes("Setup decision required")
          ? "这个项目要求先决定是否运行 setup，命令行建不了。请到 Orca 桌面端创建这个 workspace。"
          : `没能创建 workspace（${detailLine(detail)}）。`);
        return;
      }
      default:
        return;
    }
  }

  function handleQueryFailure(ctx: StepContext<EffectLabel>, purpose: string, rec?: OpRecord): void {
    logInfo("session.query.failed", { purpose, errorType: "effect" });
    if (purpose === "history" || purpose === "chatHistory") {
      notice(ctx, state.chatId, "历史读取或发送失败，位置未推进，请稍后重试。");
      return;
    }
    if (purpose === "overview") {
      notice(ctx, state.chatId, "状态读取失败，请稍后重试。");
      return;
    }
    if (purpose === "listTerminals") {
      notice(ctx, state.chatId, "终端列表读取失败，请稍后刷新。");
      return;
    }
    if (purpose === "installedAgents") {
      notice(ctx, state.chatId, "读不到已安装的 agent CLI，请稍后再试。");
      return;
    }
    if (purpose === "status") {
      notice(ctx, state.chatId, "Orca 未连接，无法读取当前终端状态。");
      return;
    }
    if (purpose === "workspaceCreate") {
      notice(ctx, state.chatId, "没能创建 workspace（worktree create 没有返回）。");
    }
  }

  // ---- 执行器与对外入口 ----

  async function runStep(event: SessionEvent | EffectDone<EffectLabel>, ctx: StepContext<EffectLabel>): Promise<void> {
    try {
      if (event.type === "effectDone") {
        await stepEffectDone(event, ctx);
      } else {
        switch (event.type) {
          case "text": await stepText(event, ctx); break;
          case "card": await stepCard(event, ctx); break;
          case "tick": await stepTick(event, ctx); break;
          case "tickFailed": onTickFailed(state); break;
          case "startup": await stepStartup(ctx); break;
          case "cardDue": stepCardDue(ctx); break;
          case "shellPoll": stepShellPoll(ctx); break;
        }
      }
    } catch (err) {
      // 执行器会隔离异常继续跑；这里再给用户一句反馈，不让消息凭空消失。
      logErr(`step ${event.type}`, err);
      if (event.type === "text") notice(ctx, event.chatId, "处理这条消息时出错，未发送，请稍后重试。");
      if (event.type === "card") event.respond?.(toast("error", "处理失败，请稍后重试"));
    }
    await stepTail(ctx);
  }

  const executor: Executor<SessionEvent, EffectLabel> = createExecutor<SessionEvent, EffectLabel>({
    step: runStep,
    save,
    log: (scope, err, detail) => { logError(scope, err, (detail ?? {}) as Record<string, string | number | boolean | null | undefined>); },
  });

  const controller: SessionController = {
    async handleText(msg: IncomingText): Promise<void> {
      try {
        executor.post({ type: "text", messageId: msg.messageId, chatId: msg.chatId, text: msg.text });
      } catch (err) {
        logErr(`handleText ${short(msg.messageId)}`, err, [msg.text]);
      }
    },

    handleCardAction(evt: IncomingCardAction): Promise<CardResponse> {
      if (closed) return Promise.resolve(toast("error", "服务已关闭"));
      return new Promise<CardResponse>((resolve) => {
        executor.post({ type: "card", messageId: evt.messageId, chatId: evt.chatId, action: evt.action, respond: resolve });
      });
    },

    postStartup(): void {
      executor.post({ type: "startup" });
    },

    postTick(tick: TickEvent): void {
      if (tick.ok) {
        executor.post({ type: "tick", seq: tick.seq, availability: tick.availability ?? "unreachable", changes: tick.changes ?? [] });
      } else {
        executor.post({ type: "tickFailed", seq: tick.seq });
      }
    },

    idle(): Promise<void> {
      return executor.idle();
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      stopShellPoller();
      if (writer.timer !== null) clearTimeout(writer.timer);
      // 卡片回调还挂着的：立刻回一句，不让它们悬空（channel 的竞速超时也会兜底）。
      for (const ops of state.ops.values()) {
        for (const p of ops.pendingKeys) p.reply(toast("error", "服务已关闭"));
        ops.pendingKeys = [];
      }
      for (const rec of opRecords.values()) {
        rec.pending?.reply(toast("error", "服务已关闭"));
        rec.respond?.(toast("error", "服务已关闭"));
      }
      opRecords.clear();
      await executor.close();
    },
  };

  // 上次进程留下的任务：可能已经跑完（补发结果），也可能还在跑（继续跟进）。
  ensureShellPoller();
  return controller;
}
