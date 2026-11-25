import { randomBytes } from "node:crypto";
import type {
  AgentState,
  BindingScope,
  CardBuilders,
  CardResponse,
  ChatItem,
  ChatRequest,
  ChatResult,
  ChatSummary,
  ChatTurnView,
  FeishuCard,
  FeishuPort,
  LiveReplies,
  OrcaPort,
  ReplyView,
  StatusChange,
  TargetSummary,
  TerminalSummary,
  ToastType,
} from "./contracts.js";
import { CHAT_UNAVAILABLE_TEXT, isTerminalSummary, PHASE, targetKey } from "./contracts.js";
import { excerpt } from "./history.js";
import { idHint, logError, logInfo } from "./log.js";

/** waiting 与 blocked 都表示 CLI 在等人操作。 */
export function isPromptState(state: AgentState | null | undefined): boolean {
  return state === "waiting" || state === "blocked";
}

function isActive(state: AgentState | null | undefined): boolean {
  return state === "working" || isPromptState(state);
}

/**
 * 轮次结束：state 变成 done，或 done 的 stateStartedAt 变了，并且二选一：
 * 是本进程发起的（hadSent；2 秒内完成的短轮次，快照只看得到 done→done），
 * 或者上一状态还在轮次里。桌面端让 Codex 执行 /clear 只会刷新 done 的时间，不算轮次结束。
 */
export function turnEnded(previous: TargetSummary | null, next: TargetSummary | null, hadSent: boolean): boolean {
  if (next?.state !== "done") return false;
  const changed = previous?.state !== "done" || previous.stateStartedAt !== next.stateStartedAt;
  return changed && (hadSent || isActive(previous?.state));
}

/** 回复卡共用的写入状态：终端和 Chat 各有一份，同一时刻只有一个绑定。 */
interface CardTurn {
  sealed: boolean;
  messageId: string | null;
  view: ReplyView;
  write: Promise<void>;
  writing: boolean;
  pending: { version: number; view: ReplyView } | null;
  creationFailed: boolean;
}

/** 当前轮次的回复卡。封口之后不再更新，留到下一轮开始才换掉。 */
interface Turn extends CardTurn {
  /** 轮次开始的时间，来自快照的 stateStartedAt。 */
  startedAt: number;
}

/** done 之后还在等 lastAssistantMessage 回填。 */
interface FinalWait {
  /** done 那一刻快照里的值。 */
  seen: string | null;
  remaining: number;
  resolve: (text: string | null) => void;
}

interface Attention {
  terminal: TerminalSummary;
  screen: string[];
  seq: number;
  /** 建卡在途时为 null。 */
  messageId: string | null;
  expired: boolean;
}

/** Chat 的当前回合：turnId 是 Orca 给的。 */
interface ChatTurn extends CardTurn {
  turnId: string;
  startedAt: number;
}

interface ChatBranch {
  sessionId: string;
  worktreeId: string;
  turn: ChatTurn | null;
  /** 本进程发出、还没被观察到的发送的时间；null 表示没有。 */
  sentAt: number | null;
  /**
   * 发送前那一轮的 turnId 基线（当时还没回合时为 null）。
   * undefined：发送早于绑定后的第一次读取，基线还不知道，由那次读取补上，不能当成“没有回合”。
   */
  sentBaseline: string | null | undefined;
  /** 发送后仍没观察到 working、turnId 也没变的周期数。 */
  unobserved: number;
  /** 已经收尾过的 turnId：每个只收尾一次。 */
  ended: Set<string>;
  /** 最近一次读到的回合视图（一轮结束时用它找上一轮的正文）；null 表示绑定后还没读过。 */
  lastView: ChatTurnView | null;
  /** 绑定后第一次读到时正在跑的那一轮：它没变就不算新回合，结束了才算状态变化。 */
  baselineTurnId: string | null;
  working: boolean;
  actionable: string[];
  /**
   * 绑定后还没读到过回合视图（没有初始视图、第一次 pollChat 也还没回来）：忙闲未知。
   * 未知按忙处理：不能把队列或手发消息放进一个可能正在跑的回合。
   */
  pendingBaseline: boolean;
  /** 状态未知期间，连续读回合失败的次数（成功一次就归零）。 */
  readFailures: number;
  /** 本次“一直读不到”的故障已经提示过一次了；恢复（读到一次）之后才能再提示。 */
  readFailureNotified: boolean;
  /** 上一轮 pollChat 还没结束（读回合、读请求、发卡都算）。 */
  reading: boolean;
}

/** 一张审批/提问卡。按钮的 token 只在这个进程里有意义。 */
interface ChatOption { token: string; label: string; optionId: string; questionId: string | null }
interface ChatRequestCard {
  /** 这张卡属于哪个会话：点击时以它为准，并且必须仍是当前绑定的会话。 */
  sessionId: string;
  itemId: string;
  revision: number;
  /** unreadable：本程序显示不了的请求，只提示去 Orca 处理。 */
  kind: "approval" | "question" | "unreadable";
  /** 建卡在途时为 null。 */
  messageId: string | null;
  state: "open" | "settled" | "expired";
  /** 已处理或已作废的说明，写进卡片；建卡途中被作废的，建完照它补写。 */
  note: string | null;
  title: string;
  toolName: string;
  description: string;
  detail: string;
  question: string;
  options: ChatOption[];
  /** 多问题 / 多选 / 自由文本：只显示内容，提示去 Orca 回答。 */
  hint: string | null;
}

/**
 * 只跟进当前绑定的目标（终端或 Chat）。Orca 没有事件流：忙闲、轮次开始与结束、
 * 最终正文的规则都在这里，session 和 notifications 只问它。
 */
export function createLiveReplies(deps: {
  orca: OrcaPort;
  feishu: FeishuPort;
  cards: CardBuilders;
  /** 轮次收尾之后调用，不论卡片和提醒成没成功。session 在这里推进队列。 */
  onTurnSettled(scope: BindingScope): void;
  /** 绑定终端的 agent 行消失。session 在这里清掉它的队列并告诉用户。 */
  onAgentLeft(scope: BindingScope): void;
  /** 绑定的 Chat 会话不在了（recordMissing）。session 在这里解绑。 */
  onChatGone(scope: BindingScope): void;
  now?: () => number;
}): LiveReplies {
  const { orca, feishu, cards } = deps;
  const now = deps.now ?? Date.now;
  /** done 之后 lastAssistantMessage 最多再等几个轮询周期。 */
  const FINAL_WAIT_POLLS = 3;
  /** 已发出之后，快照一直没观察到这次发送：过这么多周期就按本轮结束收尾。 */
  const UNOBSERVED_POLLS = 5;
  /** 状态未知时接连这么多个成功轮询周期都读不到回合：给用户发一次提示，别再让队列静默滞留。 */
  const READ_FAILURE_NOTICE_POLLS = 3;
  const SCREEN_LINES = 20;
  const FINAL_TEXT_LIMIT = 12_000;
  /** 两次写卡之间的最小间隔。 */
  const WRITE_INTERVAL_MS = 1_000;
  /** 写卡/发文字的兜底上限：飞书 API 卡住时不能把收尾永远挂在那里。 */
  const WRITE_TIMEOUT_MS = 15_000;
  class WriteTimeout extends Error {}
  const TIMED_OUT = new WriteTimeout("card write timed out");
  /** 真的拒绝照原样抛出；只有真的卡住才变成 WriteTimeout。 */
  const bounded = <T>(p: Promise<T>, ms = WRITE_TIMEOUT_MS): Promise<T | WriteTimeout> =>
    new Promise<T | WriteTimeout>((resolve, reject) => {
      const timer = setTimeout(() => resolve(TIMED_OUT), ms);
      p.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error); },
      );
    });

  let scope: BindingScope | null = null;
  let version = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastWrite = -Infinity;

  // ---- 终端状态 ----
  /** 绑定终端在最近一份快照里的行；行消失后为 null。普通 shell 终端没有行。 */
  let row: TerminalSummary | null = null;
  /** 本进程发出、快照还没观察到的那次发送的时间；null 表示没有。 */
  let sentAt: number | null = null;
  /** 发送那一刻已经见过的最后一条正文：收尾时用它判断快照里的正文是不是新的。 */
  let sentSeen: string | null = null;
  /** 发送之后，快照仍是 done 且时间没更新的轮询周期数。 */
  let unobserved = 0;
  /** 最近一次见到的非空 lastAssistantMessage。 */
  let lastMessage: string | null = null;
  let turn: Turn | null = null;
  let attention: Attention | null = null;
  let finalWait: FinalWait | null = null;
  let reading = false;
  let attentionWrite: Promise<void> = Promise.resolve();

  // ---- Chat 状态 ----
  let chat: ChatBranch | null = null;
  /** 绑定的 Chat 的审批/提问卡，键为 itemId；只在内存里。 */
  const chatRequests = new Map<string, ChatRequestCard>();
  /** 当前回合“取消”按钮的 token；回合收尾时清掉。 */
  let chatCancelToken: string | null = null;

  const valid = (v: number): boolean => !closed && v === version;
  const activeTurn = (): CardTurn | null => turn ?? chat?.turn ?? null;

  function cancelTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function phaseOf(next: TerminalSummary): string {
    if (isPromptState(next.state)) return PHASE.WAITING;
    return next.tool ? PHASE.TOOL : PHASE.WORKING;
  }

  function currentRow(paneKey: string): TerminalSummary | null {
    for (const w of orca.listWorkspaces()) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  function chatRow(sessionId: string): ChatSummary | null {
    for (const w of orca.listWorkspaces()) {
      const found = w.chats.find((c) => c.sessionId === sessionId);
      if (found) return found;
    }
    return null;
  }

  function sameTool(a: TerminalSummary["tool"], b: TerminalSummary["tool"] | undefined): boolean {
    if (!a || !b) return a === b;
    return a.name === b.name && a.input === b.input;
  }

  function sameScreen(a: string[], b: string[] | null): boolean {
    return b !== null && a.length === b.length && a.every((line, i) => line === b[i]);
  }

  // ---- 回复卡的写入 ----

  function paint(t: CardTurn): void {
    if (t.creationFailed || t.sealed) return;
    t.pending = { version, view: t.view };
    drainWrite(t);
  }

  function drainWrite(t: CardTurn): void {
    if (t.writing || !t.pending) return;
    if (!valid(t.pending.version) || t.sealed || t.creationFailed) { t.pending = null; return; }
    if (now() < lastWrite + WRITE_INTERVAL_MS) { schedule(); return; }
    const pending = t.pending;
    const chatId = scope!.chatId;
    t.pending = null;
    t.writing = true;
    // 写卡必须封顶：飞书 API 卡住时 writing 不复位，回复卡从此停止更新。
    t.write = bounded((async () => {
      lastWrite = now();
      const card = cards.reply(pending.view);
      if (t.messageId) {
        // 排队期间本轮可能已封口：再更新会把最终内容覆盖回“处理中”。
        if (t.sealed) return;
        await feishu.updateCard(t.messageId, card);
      } else {
        const created = await feishu.sendCard(chatId, card);
        if (!t.messageId) t.messageId = created;
      }
    })()).then((r) => { if (r instanceof WriteTimeout) throw r; }).catch((err: unknown) => {
      // 超时不等于永久失败：下一帧可以再试一次建卡；真正的拒绝才算创建失败。
      if (!t.messageId && !(err instanceof WriteTimeout)) {
        t.creationFailed = true;
        logError("live.card.failed", err);
      }
    }).finally(() => {
      t.writing = false;
      // 一次慢写入期间只留最新的一帧。
      drainWrite(t);
    });
  }

  function schedule(): void {
    cancelTimer();
    const t = activeTurn();
    if (closed || !t?.pending || t.writing || t.sealed || t.creationFailed) return;
    const due = lastWrite + WRITE_INTERVAL_MS;
    const dispatch = (): void => {
      timer = null;
      const current = activeTurn();
      if (current) drainWrite(current);
    };
    if (due <= now()) dispatch();
    else timer = setTimeout(dispatch, due - now());
  }

  // ---- 终端轮次 ----

  function startTurn(next: TerminalSummary): void {
    const startedAt = next.stateStartedAt ?? now();
    const t: Turn = {
      sealed: false, messageId: null, startedAt, write: Promise.resolve(), writing: false, pending: null, creationFailed: false,
      view: { title: next.title, phase: phaseOf(next), updatedAt: now(), startedAt, text: "", incomplete: false, tool: next.tool, screen: null },
    };
    turn = t;
    paint(t);
    void refreshScreen();
  }

  /** 读一次画面，内容变了才重画。只在 working 时读：对话记录在这个阶段不可靠，画面才是本轮的。 */
  async function refreshScreen(): Promise<void> {
    const s = scope;
    const t = turn;
    if (closed || !s || s.target.kind !== "terminal" || !t || t.sealed || reading || row?.state !== "working" || !orca.isReady()) return;
    const v = version;
    reading = true;
    try {
      const screen = await orca.readScreen(s.target.handle, SCREEN_LINES);
      if (!valid(v) || turn !== t || t.sealed || sameScreen(screen, t.view.screen)) return;
      t.view = { ...t.view, screen, updatedAt: now() };
      paint(t);
    } catch (err) {
      logError("live.screen.failed", err, { paneKey: idHint(s.target.paneKey) });
    } finally {
      reading = false;
    }
  }

  function settleFinalWait(text: string | null): void {
    const wait = finalWait;
    if (!wait) return;
    finalWait = null;
    wait.resolve(text);
  }

  interface FinalBody { text: string; incomplete: boolean }

  /** 没有正文可用（例如被 Esc 打断的轮次）：改用画面尾部，并标为不完整。 */
  async function screenFallback(handle: string): Promise<FinalBody> {
    const screen = orca.isReady()
      ? await orca.readScreen(handle, SCREEN_LINES).catch((err: unknown) => { logError("live.screen.failed", err); return [] as string[]; })
      : [];
    return { text: screen.join("\n"), incomplete: true };
  }

  /**
   * 最终正文取快照里的 lastAssistantMessage。它在轮次进行中也可能有值，
   * done 的时候非空、并且不是刚才见过的，就是它；否则可能还没回填，等它变化。
   */
  async function finalText(endRow: TerminalSummary, inTurn: string | null, handle: string): Promise<FinalBody> {
    const atDone = endRow.lastAssistantMessage;
    if (atDone && atDone !== inTurn) return { text: atDone, incomplete: false };
    const wait: FinalWait = { seen: atDone, remaining: FINAL_WAIT_POLLS, resolve: () => {} };
    const changed = await new Promise<string | null>((resolve) => {
      wait.resolve = resolve;
      finalWait = wait;
    });
    const value = changed ?? wait.seen;
    if (value) return { text: value, incomplete: false };
    return screenFallback(handle);
  }

  /** 写最终卡；写不成就把正文并进提醒。reminder 为 null 表示不另发提醒（/clear）。调用方负责 onTurnSettled。 */
  async function writeFinalCard(s: BindingScope, t: CardTurn | null, view: ReplyView, reminder: string | null): Promise<void> {
    const v = version;
    let finalized = false;
    try {
      // 上一次进展写卡可能永远不返回；不能让收尾通知跟着一起消失。
      if (t) await bounded(t.write);
      if (!valid(v)) return;
      const card = cards.reply(view);
      if (t?.creationFailed) throw new Error("progress card failed");
      if (t?.messageId) {
        const sent = await bounded(feishu.updateCard(t.messageId, card));
        if (sent instanceof WriteTimeout) throw new Error("update timed out");
      } else {
        const sent = await bounded(feishu.sendCard(s.chatId, card));
        if (sent instanceof WriteTimeout) throw new Error("create timed out");
        if (t) t.messageId = sent;
      }
      finalized = true;
    } catch { /* 只有卡片操作失败，才把正文并进提醒。 */ }
    if (!valid(v) || reminder === null) return;
    try {
      await bounded(feishu.sendText(s.chatId, finalized ? reminder : `${reminder}${view.text ? `\n${view.text}` : ""}`));
    } catch { /* 至多试一次，包括这条短提醒。 */ }
  }

  async function finalize(endRow: TerminalSummary, t: Turn | null, body: () => Promise<FinalBody>): Promise<void> {
    const s = scope!;
    const v = version;
    const reminder = `${endRow.title} · ${PHASE.DONE}`;
    try {
      const { text, incomplete } = await body();
      if (!valid(v)) return;
      const view: ReplyView = {
        title: endRow.title, phase: PHASE.DONE, updatedAt: now(),
        startedAt: t?.startedAt ?? endRow.stateStartedAt,
        text: excerpt(text, FINAL_TEXT_LIMIT), incomplete, tool: null, screen: null,
      };
      await writeFinalCard(s, t, view, reminder);
    } catch (err) {
      logError("live.finalize.failed", err, { paneKey: idHint(endRow.paneKey) });
    } finally {
      deps.onTurnSettled(s);
    }
  }

  /** 封住当前轮次的回复卡；没有在进行的卡时返回 null。 */
  function sealTurn(): Turn | null {
    const t = turn && !turn.sealed ? turn : null;
    if (t) {
      t.sealed = true;
      t.pending = null;
    }
    return t;
  }

  function endTurn(endRow: TerminalSummary, inTurn: string | null): void {
    const t = sealTurn();
    const handle = scope!.target.kind === "terminal" ? scope!.target.handle : "";
    logInfo("live.turn.ended", { paneKey: idHint(endRow.paneKey), hadCard: t !== null });
    void finalize(endRow, t, () => finalText(endRow, inTurn, handle));
  }

  /**
   * 已发出、但快照一直没观察到这次发送：行还是 done，时间也没更新。
   * 紧跟在上一轮后面发出的短轮次会这样：Claude 答了，orcad 的行却既没经过 working 也没换时间。
   * 不收尾的话 sentAt 永远不清，终端一直被当成忙。按本轮结束处理。
   */
  function settleUnobserved(): void {
    if (sentAt === null) {
      unobserved = 0;
      return;
    }
    const s = scope;
    if (!s || s.target.kind !== "terminal") return;
    const latest = currentRow(s.target.paneKey);
    // 看到了 working，或者时间已经更新：这次发送已经被观察到，变化事件马上就到。
    if (!latest || latest.state !== "done" || (latest.stateStartedAt ?? 0) > sentAt) {
      unobserved = 0;
      return;
    }
    unobserved += 1;
    if (unobserved < UNOBSERVED_POLLS) return;
    logInfo("live.turn.unobserved", { paneKey: idHint(s.target.paneKey) });
    sentAt = null;
    unobserved = 0;
    // 正文取快照里的值；和发送前一样，说明这次发送没被处理，按为空处理。
    const seen = sentSeen;
    const answered = latest.lastAssistantMessage && latest.lastAssistantMessage !== seen ? latest.lastAssistantMessage : null;
    const handle = s.target.handle;
    const t = sealTurn();
    void finalize(latest, t, async () => (answered ? { text: answered, incomplete: false } : screenFallback(handle)));
  }

  /** agent 行消失：agent 退出或 PTY 关闭，不会先变成 done。 */
  function agentLeft(): void {
    const s = scope!;
    // 还在等回填的收尾先按已有的内容落定：画面已经是别的了。
    settleFinalWait(null);
    const t = turn && !turn.sealed ? turn : null;
    if (t) {
      const v = version;
      t.sealed = true;
      t.pending = null;
      void (async () => {
        await bounded(t.write);
        if (!valid(v)) return;
        const view: ReplyView = { ...t.view, phase: PHASE.ENDED, reason: "agent 已退出", text: "", tool: null, screen: null, updatedAt: now() };
        try {
          if (t.messageId && !t.creationFailed) await bounded(feishu.updateCard(t.messageId, cards.reply(view)));
          else await bounded(feishu.sendText(s.chatId, `${t.view.title} · agent 已退出`));
        } catch (err) {
          logError("live.agent_left.failed", err, { paneKey: idHint(s.target.kind === "terminal" ? s.target.paneKey : "") });
        }
      })();
    }
    deps.onAgentLeft(s);
  }

  // ---- Chat 轮次 ----

  function chatTitle(branch: ChatBranch): string {
    return chatRow(branch.sessionId)?.title ?? "Chat";
  }

  function chatAssistantText(view: ChatTurnView | null): string {
    if (!view) return "";
    let text = "";
    for (const item of view.items) if (item.kind === "assistant") text = item.text;
    return text;
  }

  function chatTools(view: ChatTurnView): Array<{ name: string; status: string | null }> {
    const out: Array<{ name: string; status: string | null }> = [];
    for (const item of view.items) if (item.kind === "tool") out.push({ name: item.name, status: item.status });
    return out.slice(-5);
  }

  function chatPhase(view: ChatTurnView): string {
    return view.actionablePromptIds.length > 0 ? PHASE.WAITING : PHASE.WORKING;
  }

  function chatReplyView(branch: ChatBranch, view: ChatTurnView, startedAt: number, phase: string): ReplyView {
    return {
      title: chatTitle(branch),
      phase,
      updatedAt: now(),
      startedAt,
      text: excerpt(chatAssistantText(view), FINAL_TEXT_LIMIT),
      incomplete: false,
      tool: null,
      tools: chatTools(view),
      screen: null,
      ...(chatCancelToken ? { cancelToken: chatCancelToken } : {}),
    };
  }

  function startChatTurn(branch: ChatBranch, view: ChatTurnView): void {
    const startedAt = chatRow(branch.sessionId)?.stateStartedAt ?? now();
    chatCancelToken = newToken();
    const t: ChatTurn = {
      turnId: view.turn!.turnId, startedAt, sealed: false, messageId: null, write: Promise.resolve(),
      writing: false, pending: null, creationFailed: false,
      view: chatReplyView(branch, view, startedAt, chatPhase(view)),
    };
    branch.turn = t;
    paint(t);
  }

  /** 回合为什么结束：给提醒和回复卡的结论。outcome 只在回合结束后有；没有它时 interrupted 仍按已取消（T3 的规则）。 */
  function chatEndPhase(turn: ChatTurnView["turn"] | undefined): string {
    if (turn?.outcome === "failure") return PHASE.FAILED;
    if (turn?.outcome === "cancellation" || (turn && turn.outcome === undefined && turn.state === "interrupted")) return PHASE.CANCELLED;
    return PHASE.DONE;
  }

  /** 一轮结束：封住卡、写最终正文、发完成提醒，最后推进队列。 */
  function finishChatTurn(branch: ChatBranch, t: ChatTurn | null, view: ChatTurnView | null): void {
    const s = scope!;
    const phase = chatEndPhase(view?.turn);
    const reminder = `${chatTitle(branch)} · ${phase}`;
    const text = chatAssistantText(view);
    const view2: ReplyView = {
      title: chatTitle(branch),
      phase,
      updatedAt: now(),
      startedAt: t?.startedAt ?? null,
      text: excerpt(text, FINAL_TEXT_LIMIT) || "已结束，正文请看 /history。",
      incomplete: text === "",
      tool: null,
      tools: [],
      screen: null,
    };
    chatCancelToken = null;
    if (t) {
      t.sealed = true;
      t.pending = null;
    }
    void (async () => {
      try {
        await writeFinalCard(s, t, view2, reminder);
      } catch (err) {
        logError("live.chat.finalize.failed", err, { sessionId: idHint(branch.sessionId) });
      } finally {
        deps.onTurnSettled(s);
      }
    })();
  }

  // ---- Chat 审批与提问 ----

  function newToken(): string { return randomBytes(8).toString("hex"); }
  function toast(type: ToastType, content: string): CardResponse { return { toast: { type, content } }; }

  /** Chat 接口不可用时写操作的固定回复；可用时返回 null。 */
  function chatUnavailable(): CardResponse | null {
    const state = orca.chatAvailabilityCached();
    return state === "available" ? null : toast("error", `${CHAT_UNAVAILABLE_TEXT[state]}。`);
  }

  /** 这个 scope 还是当前绑定的那个 Chat。 */
  function isCurrentChat(s: BindingScope): boolean {
    return !closed && scope !== null && scope.target.kind === "chat" && s.target.kind === "chat"
      && s.chatId === scope.chatId && targetKey(s.target) === targetKey(scope.target);
  }

  /** 一个待处理请求 → 一张卡的记录（含每个选项的短 token）。 */
  function requestCardOf(request: ChatRequest, title: string, sessionId: string): ChatRequestCard {
    const base = {
      sessionId, itemId: request.itemId, revision: request.kind === "unreadable" ? 0 : request.revision,
      messageId: null, state: "open" as const, note: null as string | null,
      title, toolName: "", description: "", detail: "", question: "", options: [] as ChatOption[], hint: null as string | null,
    };
    if (request.kind === "unreadable") return { ...base, kind: "unreadable" };
    if (request.kind === "approval") {
      return {
        ...base, kind: "approval", toolName: request.toolName, description: request.description, detail: request.detail,
        options: request.options.map((o) => ({ token: newToken(), label: o.label, optionId: o.id, questionId: null })),
      };
    }
    const q = request.questions[0];
    // 只有一个问题、单选、并且有选项才给按钮；没有选项的是自由文本提问，只能到 Orca 里回答。
    const single = request.questions.length === 1 && q!.multiSelect === false && q!.options.length > 0;
    return {
      ...base, kind: "question",
      question: single && q ? q.question : request.questions.map((item) => item.question).join("\n"),
      options: single && q ? q.options.map((o) => ({ token: newToken(), label: o.label, optionId: o.id, questionId: q.id })) : [],
      hint: single ? null : "这个问题不是单个单选（多问题、多选或可自由文本），请到 Orca 里回答。",
    };
  }

  /** 卡片当前的样式：开着的带按钮，已处理或已作废的只剩说明。 */
  function renderRequestCard(card: ChatRequestCard): FeishuCard {
    const buttons = card.state === "open" ? card.options.map((o) => ({ label: o.label, token: o.token })) : [];
    if (card.kind === "unreadable") return cards.chatUnreadable({ title: card.title, note: card.note });
    return card.kind === "approval"
      ? cards.chatApproval({ title: card.title, toolName: card.toolName, description: card.description, detail: card.detail, buttons, note: card.note })
      : cards.chatQuestion({ title: card.title, question: card.question, buttons, note: card.note, hint: card.hint });
  }

  /**
   * 为一个请求发卡。发卡期间绑定切走了，或者这张卡已经被作废、处理：
   * 刚发出去的卡立刻写成过期，它的 token 不留在当前的映射里。
   */
  async function sendRequestCard(branch: ChatBranch, request: ChatRequest): Promise<void> {
    const s = scope;
    const v = version;
    if (!s || chat !== branch || !valid(v)) return;
    const card = requestCardOf(request, chatTitle(branch), branch.sessionId);
    chatRequests.set(card.itemId, card);
    let messageId: string | WriteTimeout;
    try {
      // 封顶：这一步在 pollChat 里等着，飞书卡住时不能让之后的读取都被挡住。
      messageId = await bounded(feishu.sendCard(s.chatId, renderRequestCard(card)));
    } catch (err) {
      if (chatRequests.get(card.itemId) === card) chatRequests.delete(card.itemId);
      logError("live.chat.request.failed", err, { itemId: idHint(card.itemId) });
      return;
    }
    if (messageId instanceof WriteTimeout) {
      // 不知道卡建没建成：删掉记录（token 随之作废），下一个周期重新发。
      if (chatRequests.get(card.itemId) === card) chatRequests.delete(card.itemId);
      logError("live.chat.request.failed", messageId, { itemId: idHint(card.itemId) });
      return;
    }
    card.messageId = messageId;
    if (!valid(v) || chat !== branch || chatRequests.get(card.itemId) !== card) {
      // 绑定切走了（这张卡在切换时已被作废并清出表）：它的 token 不登记，刚发出去的卡立刻作废。
      card.state = "expired";
      card.note ??= "会话已切换。";
      await writeRequestCard(card);
      return;
    }
    if (card.state !== "open") await writeRequestCard(card);
  }

  async function writeRequestCard(card: ChatRequestCard): Promise<void> {
    if (card.messageId === null) return;
    try {
      await bounded(feishu.updateCard(card.messageId, renderRequestCard(card)));
    } catch (err) {
      logError("live.chat.request.update.failed", err, { messageId: card.messageId });
    }
  }

  /** 置为过期并写回（去按钮 + 说明）；只有还开着的卡才动。 */
  function expireRequestCard(card: ChatRequestCard, note: string): void {
    if (card.state !== "open") return;
    card.state = "expired";
    card.note = note;
    void writeRequestCard(card);
  }

  function expireChatRequests(note: string): void {
    for (const card of chatRequests.values()) expireRequestCard(card, note);
  }

  /**
   * 读一次完整待处理列表，和处理过的卡对齐：新 item 发卡、revision 变了换卡、
   * open 的 item 不在列表里了置为“已在别处处理”。列表里出现过、但本进程点过的卡不重发。
   */
  async function reconcileChatRequests(branch: ChatBranch, v: number): Promise<void> {
    let requests: ChatRequest[];
    try {
      requests = await orca.pendingChatRequests(branch.sessionId);
    } catch (err) {
      logError("live.chat.requests.failed", err, { sessionId: idHint(branch.sessionId) });
      return;
    }
    if (!valid(v) || chat !== branch) return;
    const current = new Map(requests.map((r) => [r.itemId, r]));
    for (const card of [...chatRequests.values()]) {
      if (card.state !== "open") continue;
      const request = current.get(card.itemId);
      if (!request) expireRequestCard(card, "这个请求已经在别处处理了。");
      else if (request.kind !== "unreadable" && request.revision !== card.revision) expireRequestCard(card, "请求已更新，请看最新的卡。");
    }
    for (const request of requests) {
      // 读完列表、发完一张卡之后绑定可能已经切走：旧会话的循环不能再往当前映射里写。
      if (!valid(v) || chat !== branch) return;
      const existing = chatRequests.get(request.itemId);
      // 看不懂的请求同一个 itemId 只提醒一次，不随 revision 换卡。
      if (existing && (request.kind === "unreadable" || existing.kind === "unreadable")) continue;
      // 发过、且（已处理，或者还是同一个 revision）的不再发。
      if (existing && request.kind !== "unreadable" && (existing.state === "settled" || existing.revision === request.revision)) continue;
      await sendRequestCard(branch, request);
    }
  }

  async function respondChatRequest(s: BindingScope, token: string): Promise<CardResponse> {
    const branch = chat;
    if (closed || !branch || !isCurrentChat(s)) return toast("info", "这个会话已不是当前绑定");
    const unavailable = chatUnavailable();
    if (unavailable) return unavailable;
    let found: { card: ChatRequestCard; option: ChatOption } | null = null;
    for (const card of chatRequests.values()) {
      // 这张卡属于哪个会话以登记为准：不是当前绑定的会话，它就已经作废。
      if (card.sessionId !== branch.sessionId) continue;
      const option = card.options.find((o) => o.token === token);
      if (option) { found = { card, option }; break; }
    }
    if (!found || found.card.state !== "open") return toast("warning", "卡片已过期，请看最新的卡");
    const { card, option } = found;
    let result: ChatResult;
    try {
      result = card.kind === "approval"
        ? await orca.respondApproval(card.sessionId, card.itemId, card.revision, option.optionId)
        : await orca.respondQuestion(card.sessionId, card.itemId, card.revision, option.questionId ?? "", option.optionId);
    } catch (err) {
      logError("live.chat.request.respond.failed", err, { itemId: idHint(card.itemId) });
      return toast("error", "发送失败，请稍后重试");
    }
    if (!isCurrentChat(s) || chat !== branch) return toast("info", "这个会话已不是当前绑定");
    if (result.ok) {
      const note = card.kind === "approval" ? (/deny/i.test(option.optionId) ? "已拒绝" : "已允许") : `已回答：${option.label}`;
      card.state = "settled";
      card.note = note;
      await writeRequestCard(card);
      return toast("success", note);
    }
    if (result.reason === "resolved") {
      card.state = "settled";
      card.note = "这个请求已经处理过了。";
      await writeRequestCard(card);
      return toast("info", "这个请求已经处理过了");
    }
    if (result.reason === "stale") return toast("warning", "请求已更新，请看最新的卡");
    if (result.reason === "gone") { deps.onChatGone(s); return toast("error", "这个 Chat 会话已不在"); }
    if (result.reason === "incompatible" || result.reason === "not_connected") return toast("error", `${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。`);
    return toast("error", "处理失败，请稍后重试");
  }

  async function respondChatCancel(s: BindingScope, token: string): Promise<CardResponse> {
    const branch = chat;
    if (closed || !branch || !isCurrentChat(s)) return toast("info", "这个会话已不是当前绑定");
    const t = branch.turn;
    if (!t || t.sealed || chatCancelToken !== token) return toast("info", "这一轮已经结束了");
    const unavailable = chatUnavailable();
    if (unavailable) return unavailable;
    let result: ChatResult & { cancelled?: boolean };
    try {
      result = await orca.cancelChat(branch.sessionId, t.turnId);
    } catch (err) {
      logError("live.chat.cancel.failed", err, { sessionId: idHint(branch.sessionId) });
      return toast("error", "取消失败，请稍后重试");
    }
    if (!isCurrentChat(s) || chat !== branch) return toast("info", "这个会话已不是当前绑定");
    if (!result.ok) {
      if (result.reason === "incompatible" || result.reason === "not_connected") return toast("error", `${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。`);
      return toast("error", "取消失败，请稍后重试");
    }
    if (result.cancelled === false) return toast("info", "这一轮已经结束了");
    return toast("success", "已取消这一轮");
  }

  /** 读回合一直失败（会话状态未知）时给用户的一次提示。错误码取适配层错误信息 `code: message` 的前半段。 */
  async function notifyChatReadFailure(chatId: string, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    const code = message.split(":")[0]?.trim() || "unknown";
    try {
      await feishu.sendText(chatId, `读取会话状态失败（${code}），排队的消息暂不发送，请到 Orca 查看`);
    } catch (sendErr) {
      logError("live.chat.read.notice.failed", sendErr, { chatId });
    }
  }

  /** 每个成功轮询周期读一次绑定的 Chat；回合开始/结束、忙闲、可用性判定都在这里。 */
  async function pollChat(): Promise<void> {
    const branch = chat;
    const s = scope;
    if (!branch || !s || s.target.kind !== "chat") return;
    // 不可用时不做任何判定（读不到不等于会话不在），绑定保留。
    if (orca.chatAvailabilityCached() !== "available") return;
    // 上一轮还没结束（读回合、读请求、发卡都算）就跳过这一次：晚回来的旧结果不会盖住新的一帧，
    // 也不会把还在的请求当成“已在别处处理”。与终端读画面的 reading 锁一致。
    if (branch.reading) return;
    branch.reading = true;
    const v = version;
    try {
      let view: ChatTurnView | null;
      try {
        view = await orca.readChatTurn(branch.sessionId);
      } catch (err) {
        logError("live.chat.read.failed", err, { sessionId: idHint(branch.sessionId) });
        branch.readFailures += 1;
        // 状态一直未知、又接连读不到回合：队列会一直卡着。提示一次，别再让它静默滞留。
        // 阻止出队由 isBusy（pendingBaseline）继续负责，消息不丢。
        if (branch.pendingBaseline && branch.readFailures >= READ_FAILURE_NOTICE_POLLS && !branch.readFailureNotified
          && !closed && chat === branch && s.target.kind === "chat") {
          branch.readFailureNotified = true;
          await notifyChatReadFailure(s.chatId, err);
        }
        return;
      }
      // 读到一次：故障结束，计数与“已提示”都归零。
      branch.readFailures = 0;
      branch.readFailureNotified = false;
      if (!valid(v) || chat !== branch) return;
      if (view === null) {
        // recordMissing：会话已经不在，交给 session 解绑。
        logInfo("live.chat.gone", { sessionId: idHint(branch.sessionId) });
        expireChatRequests("Chat 会话已不在。");
        deps.onChatGone(s);
        return;
      }
      const previousView = branch.lastView;
      const turnId = view.turn?.turnId ?? null;
      const running = view.turn?.state === "running";
      // 这条消息发出之后才看到的“在处理”（working 或回合在跑）：就是这条消息的回合。
      const afterSend = branch.sentAt !== null && (view.working || running);
      branch.working = view.working;
      branch.actionable = view.actionablePromptIds;
      // 读到视图了：忙闲不再未知（下面的基线判断在本同步块内完成）。
      branch.pendingBaseline = false;

      // 已发出、未观察到：看到 working，或 turnId 与发送前的基线不同，就算观察到了。
      if (branch.sentAt !== null) {
        if (branch.sentBaseline === undefined) {
          // 基线还不知道（发送早于绑定后的第一次读取）：这一次读到的就是基线。
          if (afterSend) branch.sentAt = null;
          branch.sentBaseline = turnId;
          branch.unobserved = 0;
        } else if (view.working || turnId !== branch.sentBaseline) {
          branch.sentAt = null;
          branch.unobserved = 0;
        } else if (++branch.unobserved >= UNOBSERVED_POLLS) {
          logInfo("live.chat.unobserved", { sessionId: idHint(branch.sessionId) });
          branch.sentAt = null;
          branch.unobserved = 0;
        }
      }

      branch.lastView = view;
      const first = previousView === null;
      // 第一次读取里已经结束的回合是绑定前的事：不再收尾、不提醒。
      if (first && turnId !== null && !running) branch.ended.add(turnId);
      if (first && !afterSend) {
        // 绑定后的第一次读取只作基线：当时正在跑的那一轮不变就不算新回合，结束了才算状态变化。
        branch.baselineTurnId = running ? turnId : null;
      } else {
        if (branch.turn) {
          const tracked = branch.turn;
          if (turnId === tracked.turnId) {
            if (view.turn && view.turn.state !== "running") {
              branch.ended.add(tracked.turnId);
              finishChatTurn(branch, tracked, view);
              branch.turn = null;
            } else {
              // 同一回合：刷新助手文本与工具。
              tracked.view = chatReplyView(branch, view, tracked.startedAt, chatPhase(view));
              paint(tracked);
            }
          } else if (turnId === null && !view.working) {
            // /clear：封口为“会话已清空”，不发完成提醒，不推进队列。
            tracked.sealed = true;
            tracked.pending = null;
            branch.turn = null;
            chatCancelToken = null;
            void writeFinalCard(s, tracked, {
              title: chatTitle(branch), phase: PHASE.ENDED, reason: "会话已清空", updatedAt: now(), startedAt: tracked.startedAt,
              text: "", incomplete: false, tool: null, tools: [], screen: null,
            }, null);
          } else {
            // 两次轮询之间旧回合已经结束：用上一帧的 items 找它的正文。
            branch.ended.add(tracked.turnId);
            finishChatTurn(branch, tracked, previousView);
            branch.turn = null;
          }
        }
        if (!branch.turn && view.turn && !branch.ended.has(view.turn.turnId)) {
          if (view.turn.state === "running") {
            // 绑定时就在跑的那一轮没开过卡：还在跑不开，等它结束。
            if (view.turn.turnId !== branch.baselineTurnId) startChatTurn(branch, view);
          } else {
            // 两次轮询之间整轮跑完了：直接出一张已完成卡 + 提醒。
            branch.ended.add(view.turn.turnId);
            finishChatTurn(branch, null, view);
          }
        }
      }

      // 审批与提问：有提示、或者还有开着的卡时才读一次完整列表。
      if (view.actionablePromptIds.length > 0 || [...chatRequests.values()].some((card) => card.state === "open")) {
        await reconcileChatRequests(branch, v);
      }
    } finally {
      branch.reading = false;
    }
  }

  // ---- 需要处理卡 ----

  function writeAttention(write: Attention): Promise<void> {
    // 串行，并且画的是执行时的状态：换号和过期撞在一起时，最后落到飞书的是过期的那张。
    const run = attentionWrite.then(async () => {
      if (closed || write.messageId === null) return;
      try {
        const sent = await bounded(feishu.updateCard(write.messageId, cards.attention({
          terminal: write.terminal, screen: write.screen, expired: write.expired, seq: write.seq,
        })));
        if (sent instanceof WriteTimeout) logError("live.attention.update.timed_out", sent, { messageId: write.messageId });
      } catch (err) {
        logError("live.attention.update.failed", err, { messageId: write.messageId });
      }
    });
    attentionWrite = run.catch(() => undefined);
    return run;
  }

  function expireAttention(): void {
    const card = attention;
    if (!card || card.expired) return;
    card.expired = true;
    if (card.messageId) writeAttention(card);
  }

  function sendAttention(next: TerminalSummary): void {
    const s = scope!;
    if (s.target.kind !== "terminal") return;
    const handle = s.target.handle;
    const v = version;
    const card: Attention = { terminal: next, screen: [], seq: 0, messageId: null, expired: false };
    attention = card;
    void (async () => {
      card.screen = await orca.readScreen(handle, SCREEN_LINES).catch((err: unknown) => {
        logError("live.screen.failed", err, { paneKey: idHint(next.paneKey) });
        return [] as string[];
      });
      // 等画面的时候提示已经变了：不再发一张出来就过期的卡。
      if (!valid(v) || attention !== card || card.expired) return;
      card.messageId = await feishu.sendCard(s.chatId, cards.attention({
        terminal: card.terminal, screen: card.screen, expired: false, seq: card.seq,
      }));
      // 建卡在途时提示变了：卡已经发出去，补一次过期。
      if (card.expired) writeAttention(card);
    })().catch((err) => logError("live.attention.failed", err, { paneKey: idHint(next.paneKey) }));
  }

  // ---- 对外 ----

  /**
   * 用一个已经读到的回合视图建立绑定基线：已结束的回合计入 ended、正在跑的只当基线、忙闲照它设。
   * 绑定时的初始视图和 pollChat 的第一次读取是同一件事。
   */
  function seedChatBaseline(branch: ChatBranch, view: ChatTurnView): void {
    const turnId = view.turn?.turnId ?? null;
    const running = view.turn?.state === "running";
    branch.lastView = view;
    branch.working = view.working;
    branch.actionable = view.actionablePromptIds;
    if (turnId !== null && !running) branch.ended.add(turnId);
    branch.baselineTurnId = running ? turnId : null;
    branch.pendingBaseline = false;
  }

  function bind(next: BindingScope | null, initial?: { view: ChatTurnView }): void {
    expireAttention();
    ++version;
    cancelTimer();
    settleFinalWait(null);
    attention = null;
    scope = next;
    row = null;
    sentAt = null;
    sentSeen = null;
    unobserved = 0;
    lastMessage = null;
    turn = null;
    reading = false;
    chat = null;
    if (chatRequests.size > 0) {
      expireChatRequests("会话已切换。");
      chatRequests.clear();
    }
    chatCancelToken = null;
    if (!next) return;
    if (next.target.kind === "chat") {
      const branch: ChatBranch = {
        sessionId: next.target.sessionId, worktreeId: next.target.worktreeId, turn: null,
        sentAt: null, sentBaseline: null, unobserved: 0, ended: new Set(), lastView: null, baselineTurnId: null,
        working: false, actionable: [], pendingBaseline: initial === undefined, readFailures: 0, readFailureNotified: false, reading: false,
      };
      // 绑定前已经读到过视图（启动核对，或切换时读过）：把它当基线，不再是“未知”。
      if (initial) seedChatBaseline(branch, initial.view);
      chat = branch;
      return;
    }
    row = currentRow(next.target.paneKey);
    if (!row) return;
    lastMessage = row.lastAssistantMessage;
    if (!isActive(row.state)) return;
    // 绑定到一个轮次还没结束的终端：从现在开始跟进，结束时才提醒得到。
    startTurn(row);
    if (isPromptState(row.state)) sendAttention(row);
  }

  return {
    bind,

    isBusy(s) {
      if (closed || !s || !scope || targetKey(scope.target) !== targetKey(s.target)) return false;
      if (s.target.kind === "chat") {
        return chat !== null && (chat.pendingBaseline || chat.working || chat.actionable.length > 0 || chat.sentAt !== null);
      }
      // row 只在终端有 agent 行时非空：普通 shell 终端永远不忙。
      return row !== null && (row.state === "working" || sentAt !== null);
    },

    chatStateUnknown(s) {
      if (closed || !s || !scope || targetKey(scope.target) !== targetKey(s.target)) return false;
      return s.target.kind === "chat" && chat !== null && chat.pendingBaseline;
    },

    markSent(s) {
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target)) return;
      if (s.target.kind === "chat") {
        if (!chat) return;
        chat.sentAt = now();
        // 发送前那一轮：还没读过（基线未知）就是 undefined，不能当成“没有回合”。
        chat.sentBaseline = chat.lastView === null ? undefined : chat.lastView.turn?.turnId ?? null;
        chat.unobserved = 0;
        return;
      }
      if (!row) return;
      sentAt = now();
      sentSeen = lastMessage;
      unobserved = 0;
    },

    unmarkSent(s) {
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target)) return;
      if (s.target.kind === "chat") {
        if (!chat) return;
        chat.sentAt = null;
        chat.unobserved = 0;
        return;
      }
      sentAt = null;
      unobserved = 0;
    },

    apply(change) {
      const s = scope;
      if (closed || !s || change.key !== targetKey(s.target)) return;
      // 绑定的 Chat 不看快照行：行消失既可能是隐藏，也可能是刚建还没用（T0）。
      if (s.target.kind === "chat") return;
      const previous = row;
      const next = isTerminalSummary(change.next) ? change.next : null;
      // 判断轮次结束要用发送之前的 sentAt。
      const hadSent = sentAt !== null;
      const inTurn = lastMessage;
      row = next;
      if (next?.lastAssistantMessage) lastMessage = next.lastAssistantMessage;
      // 快照看到了这次发送（working，或者新的 stateStartedAt），它就不再算“已发出、未观察到”。
      if (!next || next.state === "working" || (next.stateStartedAt ?? 0) > (sentAt ?? Infinity)) sentAt = null;

      // 需要处理卡：state 或 stateStartedAt 一变，旧卡上的按键就不能再用了。
      if (attention && (next?.state !== attention.terminal.state || next?.stateStartedAt !== attention.terminal.stateStartedAt)) expireAttention();

      if (turnEnded(previous, next, hadSent)) {
        // 上一轮还在等回填：先按已有的内容收尾，不让它把这一轮的正文算进去。
        settleFinalWait(null);
        // 这一轮结束了：sentAt 不能留着，否则 isBusy 一直是真，队列推不动，
        // 5 个周期后又会对同一轮再发一次“已完成”。
        sentAt = null;
        unobserved = 0;
        endTurn(next!, inTurn);
        return;
      }
      if (!next) {
        agentLeft();
        return;
      }
      if (finalWait && next.state === "done" && next.lastAssistantMessage) settleFinalWait(next.lastAssistantMessage);

      if (isPromptState(next.state) && !(attention && !attention.expired)) sendAttention(next);

      // 轮次开始：state 变成 working（上一状态是 done，或者行刚出现）。
      // 从 waiting/blocked 回到 working 是同一轮次的继续，不开新卡；
      // working 期间工具或正文变了也不是新一轮。
      if (next.state === "working" && (previous === null || previous.state === "done")) startTurn(next);
      else if (turn && !turn.sealed) {
        turn.view = { ...turn.view, phase: phaseOf(next), tool: next.tool, updatedAt: now() };
        paint(turn);
      }
    },

    async poll() {
      if (closed) return;
      if (scope?.target.kind === "chat") {
        await pollChat();
        return;
      }
      if (finalWait && --finalWait.remaining <= 0) settleFinalWait(null);
      settleUnobserved();
      const t = turn;
      const s = scope;
      if (!s || s.target.kind !== "terminal" || !t || t.sealed || row?.state !== "working") return;
      // 工具变了不产生事件（适配层只比较 state、stateStartedAt、lastAssistantMessage）：每个周期自己对一下快照。
      // 只拿工具，不动 row：row 留给 apply()，否则下一条变化事件的“上一状态”就不对了。
      const latest = currentRow(s.target.paneKey);
      // 快照里这一轮已经不在 working 了：这个周期的变化事件马上就到，不用再读一次画面。
      if (!latest || latest.state !== "working") return;
      if (!sameTool(latest.tool, t.view.tool)) {
        t.view = { ...t.view, phase: phaseOf(latest), tool: latest.tool, updatedAt: now() };
        paint(t);
      }
      await refreshScreen();
    },

    rotateKeys(s) {
      const card = attention;
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target) || !card || card.expired || card.messageId === null) return;
      card.seq += 1;
      writeAttention(card);
    },

    /** 按下键之后重读画面，用新的 seq 和新画面更新卡片；写卡完成后才返回。 */
    async refreshAttention(s) {
      const card = attention;
      const bound = scope?.target ?? null;
      if (closed || !bound || bound.kind !== "terminal" || targetKey(bound) !== targetKey(s.target) || !card || card.expired || card.messageId === null) return;
      const v = version;
      let screen: string[];
      try {
        screen = await orca.readScreen(bound.handle, SCREEN_LINES);
      } catch (err) {
        logError("live.screen.failed", err, { paneKey: idHint(bound.paneKey) });
        return;
      }
      if (!valid(v) || attention !== card || card.expired) return;
      card.screen = screen;
      card.seq += 1;
      await writeAttention(card);
    },

    chatTurnId(s) {
      if (closed || !s || s.target.kind !== "chat" || !chat || !isCurrentChat(s)) return null;
      if (chat.turn && !chat.turn.sealed) return chat.turn.turnId;
      // 绑定时就在跑、按规则没开回复卡的那一轮也是当前回合：忙时 interrupt 要有可取消的对象。
      const latest = chat.lastView?.turn;
      return latest && latest.turnId === chat.baselineTurnId && latest.state === "running" ? latest.turnId : null;
    },

    respondChatRequest,

    respondChatCancel,

    close() {
      closed = true;
      bind(null);
    },
  };
}
