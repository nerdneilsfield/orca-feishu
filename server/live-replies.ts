import type {
  AgentState,
  BindingScope,
  CardBuilders,
  ChatItem,
  ChatSummary,
  ChatTurnView,
  FeishuPort,
  LiveReplies,
  OrcaPort,
  ReplyView,
  StatusChange,
  TargetSummary,
  TerminalSummary,
} from "./contracts.js";
import { isTerminalSummary, PHASE, targetKey } from "./contracts.js";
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
  /** 发送前那一轮的 turnId 基线（当时还没回合时为 null）。 */
  sentBaseline: string | null;
  /** 发送后 still 没观察到 working、turnId 也没变的周期数。 */
  unobserved: number;
  /** 已经收尾过的 turnId：每个只收尾一次。 */
  ended: Set<string>;
  /** 最近一次读到的回合视图（一轮结束时用它找上一轮的正文）。 */
  lastView: ChatTurnView | null;
  working: boolean;
  actionable: string[];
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
    };
  }

  function startChatTurn(branch: ChatBranch, view: ChatTurnView): void {
    const startedAt = chatRow(branch.sessionId)?.stateStartedAt ?? now();
    const t: ChatTurn = {
      turnId: view.turn!.turnId, startedAt, sealed: false, messageId: null, write: Promise.resolve(),
      writing: false, pending: null, creationFailed: false,
      view: chatReplyView(branch, view, startedAt, chatPhase(view)),
    };
    branch.turn = t;
    paint(t);
  }

  /** 一轮结束：封住卡、写最终正文、发完成提醒，最后推进队列。 */
  function finishChatTurn(branch: ChatBranch, t: ChatTurn | null, view: ChatTurnView | null): void {
    const s = scope!;
    const reminder = `${chatTitle(branch)} · ${PHASE.DONE}`;
    const text = chatAssistantText(view);
    const view2: ReplyView = {
      title: chatTitle(branch),
      phase: PHASE.DONE,
      updatedAt: now(),
      startedAt: t?.startedAt ?? null,
      text: excerpt(text, FINAL_TEXT_LIMIT) || "已结束，正文请看 /history。",
      incomplete: text === "",
      tool: null,
      tools: [],
      screen: null,
    };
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

  /** 每个成功轮询周期读一次绑定的 Chat；回合开始/结束、忙闲、可用性判定都在这里。 */
  async function pollChat(): Promise<void> {
    const branch = chat;
    const s = scope;
    if (!branch || !s || s.target.kind !== "chat") return;
    // 不可用时不做任何判定（T4 处理降级文案）。
    if (orca.chatAvailabilityCached() !== "available") return;
    const v = version;
    let view: ChatTurnView | null;
    try {
      view = await orca.readChatTurn(branch.sessionId);
    } catch (err) {
      logError("live.chat.read.failed", err, { sessionId: idHint(branch.sessionId) });
      return;
    }
    if (!valid(v) || chat !== branch) return;
    if (view === null) {
      // recordMissing：会话已经不在，交给 session 解绑。
      logInfo("live.chat.gone", { sessionId: idHint(branch.sessionId) });
      deps.onChatGone(s);
      return;
    }
    const previousView = branch.lastView;
    branch.lastView = view;
    branch.working = view.working;
    branch.actionable = view.actionablePromptIds;

    // 已发出、未观察到：看到 working 或 turnId 与基线不同就算观察到了。
    if (branch.sentAt !== null) {
      const turnId = view.turn?.turnId ?? null;
      if (view.working || turnId !== branch.sentBaseline) {
        branch.sentAt = null;
        branch.unobserved = 0;
      } else if (++branch.unobserved >= UNOBSERVED_POLLS) {
        logInfo("live.chat.unobserved", { sessionId: idHint(branch.sessionId) });
        branch.sentAt = null;
        branch.unobserved = 0;
      }
    }

    const turnId = view.turn?.turnId ?? null;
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
      if (view.turn.state === "running") startChatTurn(branch, view);
      // 两次轮询之间整轮跑完了：直接出一张已完成卡 + 提醒。
      else {
        branch.ended.add(view.turn.turnId);
        finishChatTurn(branch, null, view);
      }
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

  function bind(next: BindingScope | null): void {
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
    if (!next) return;
    if (next.target.kind === "chat") {
      chat = {
        sessionId: next.target.sessionId, worktreeId: next.target.worktreeId, turn: null,
        sentAt: null, sentBaseline: null, unobserved: 0, ended: new Set(), lastView: null, working: false, actionable: [],
      };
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
        return chat !== null && (chat.working || chat.actionable.length > 0 || chat.sentAt !== null);
      }
      // row 只在终端有 agent 行时非空：普通 shell 终端永远不忙。
      return row !== null && (row.state === "working" || sentAt !== null);
    },

    markSent(s) {
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target)) return;
      if (s.target.kind === "chat") {
        if (!chat) return;
        chat.sentAt = now();
        chat.sentBaseline = chat.lastView?.turn?.turnId ?? null;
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

    close() {
      closed = true;
      bind(null);
    },
  };
}
