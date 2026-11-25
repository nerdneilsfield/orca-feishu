import { CHAT_UNAVAILABLE_TEXT, QUEUE_LIMIT_PER_TERMINAL, RECORD_LIMIT, SHELL_JOB_LIMIT } from "./contracts.js";
import type {
  BindingScope,
  CardAction,
  CardResponse,
  ChatAvailability,
  ChatResult,
  ChatSummary,
  ChatTurnView,
  DeliveryState,
  FeishuCard,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  OrcaPort,
  PersistedState,
  SendResult,
  SessionController,
  SessionDeps,
  StatusSnapshot,
  Target,
  TargetSummary,
  TerminalRef,
  TerminalSummary,
  ToastType,
  WorkspaceSummary,
} from "./contracts.js";
import type { PendingShellCommand, QueuedMessage, SendBehavior, ShellJob } from "./contracts.js";
import { targetKey } from "./contracts.js";
import { describeRisk } from "./shell.js";
import { createLiveReplies, isPromptState } from "./live-replies.js";
import { readChatHistoryPage, readHistory, type ChatHistoryPosition, type HistoryPosition } from "./history.js";
import { logError, logInfo } from "./log.js";

// channel 负责外部输入校验；这里负责绑定、去重、转发和卡片动作。
// SWITCHING 只存在于内存；持久化的永远是最后一次成功的 Binding。

let scopeGeneration = 0;

/** 写卡串行链的单次上限：超时后放行下一张卡，不让一次挂起的 API 阻断所有翻页。 */
const CARD_WRITE_TIMEOUT_MS = 10_000;
/** 告诉用户丢了哪些排队消息时，每条取前面多少字。 */
const DROPPED_HEAD = 30;
/** 发完 Esc 之后，最多等几个轮询周期看当前轮次有没有被打断。 */
const INTERRUPT_WAIT_POLLS = 3;

function short(id: string): string {
  return `…${id.slice(-6)}`;
}

function logErr(scope: string, err: unknown, sensitive: readonly string[] = []): void {
  logError("session.failed", err, { scope }, sensitive);
}

function scopeKey(scope: BindingScope): string {
  return targetKey(scope.target);
}

/** 绑定的 Chat 摘要（快照里没有时为 null）。 */
function chatSummaryOf(orca: OrcaPort, sessionId: string): ChatSummary | null {
  for (const w of orca.listWorkspaces()) {
    const found = w.chats.find((c) => c.sessionId === sessionId);
    if (found) return found;
  }
  return null;
}

/** 刚开出来的终端还没进快照时，用调用返回的句柄拼一个“启动中”的摘要。 */
function startingSummary(ref: TerminalRef, agent: string | null): TerminalSummary {
  return { paneKey: ref.paneKey, handle: ref.handle, title: agent ?? "shell", agent, state: null, stateStartedAt: null, sessionId: null, lastAssistantMessage: null, tool: null };
}

/** 快照里还没有这个 Chat 的行时（刚建还没发过消息、被隐藏）用的摘要：只知道它属于哪个 workspace。 */
function startingChat(target: Extract<Target, { kind: "chat" }>, agent: string | null, state: ChatSummary["state"] = "done"): ChatSummary {
  return { sessionId: target.sessionId, worktreeId: target.worktreeId, agent, title: agent ?? "Chat", state, stateStartedAt: null, lastAssistantMessage: null };
}

/** CLI 的错误详情压成一行、限长，用在给用户看的句子里。 */
function detailLine(detail: string): string {
  const line = detail.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function head(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > DROPPED_HEAD ? `${line.slice(0, DROPPED_HEAD)}…` : line;
}

function droppedText(dropped: readonly QueuedMessage[]): string {
  if (dropped.length === 0) return "";
  return `丢掉 ${dropped.length} 条排队消息：${dropped.map((q) => head(q.text)).join("｜")}`;
}

/** 一次发送给用户看的结论。 */
type Outcome = "accepted" | "unknown" | Exclude<SendResult, { ok: true }>["reason"];

const OUTCOME_TEXT: Record<Outcome, string> = {
  accepted: "Orca 已受理（非任务完成），进展将在回复卡显示。",
  unknown: "发送结果不确定，请到 Orca 核对，未自动重发",
  not_found: "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。",
  not_connected: "Orca 未连接，消息未发送",
  // Orca 先写文本、再在发 Enter 前检查提示，所以被拒时文本可能已经进了输入框。
  prompt_blocked: "agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。",
  rejected: "Orca 拒绝了这条消息，消息未发送。",
  // Chat 接口与这个运行时对不上：先回固定文案，再说清这条没有发出去（它不是被 Orca 拒绝的内容）。
  incompatible: `${CHAT_UNAVAILABLE_TEXT.incompatible}。这条消息未发送。`,
};

/** /close 进行中又往这个 Chat 发消息：不发也不排队（关闭成功后队列会一起丢掉）。 */
const CHAT_CLOSING_TEXT = "这个 Chat 正在关闭，消息未发送。";

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const { ownerOpenId, store: storeDep, orca, feishu, cards } = deps;
  const now = deps.now ?? Date.now;

  let state: PersistedState = await storeDep.load();
  let switching = false;
  let closed = false;
  let generation = ++scopeGeneration;
  /** startup() 的进度：Orca 还没有成功的快照时留在 pending，每次轮询再试。 */
  let startupState: "pending" | "running" | "done" = "pending";
  const navigationCards = new Map<string, { generation: number; chatId: string }>();
  /** position 是终端的翻页位置（只有画面时为 null）；chatPosition 是 Chat 的，终端为 null。 */
  let history: { position: HistoryPosition | null; chatPosition: ChatHistoryPosition | null; messageId: string; chatId: string } | null = null;
  let historyChain: Promise<void> = Promise.resolve();
  /** 第二层选择卡上每个终端的引用：点“切换”时不必再跑一次 terminal list。 */
  let terminalRefs: ReadonlyMap<string, TerminalRef> = new Map();
  /** 按键串行：同一张卡上连着按，键要按顺序到终端。 */
  let keyWrite: Promise<unknown> = Promise.resolve();
  /** 正在出队的终端：轮次结束和启动可能同时触发，不能把队首发两次。 */
  const flushing = new Set<string>();
  /**
   * 正在发送的终端：CLI 调用没返回、interrupt 还在等，都算忙。第二条消息进队列。
   * 同步占位（在任何 await 之前），两个几乎同时到达的 handler 才不会都直发。
   */
  const sending = new Set<string>();
  /**
   * 正在关闭的 Chat（/close 已受理、结果还没回）。T0：对已关闭的会话 send 会把它重新拉起，
   * 所以从开始关闭到结果返回，这个会话的直发、steer、interrupt、出队一律不发。
   * 键是 `chat:<sessionId>`（targetKey），不是当前绑定。
   */
  const closingChats = new Set<string>();
  /**
   * 按 Chat 会话串行化写操作（直发、出队、关闭）：同一个 sessionId 的 RPC 不并发，
   * 也不会在 closeChat 之后才落地。promise 链，键是 sessionId，与当前绑定无关。
   */
  const chatWrites = new Map<string, Promise<unknown>>();
  function serializeChatWrite<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prev = chatWrites.get(sessionId) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(() => undefined, () => undefined);
    chatWrites.set(sessionId, tail);
    void tail.finally(() => {
      if (chatWrites.get(sessionId) === tail) chatWrites.delete(sessionId);
    });
    return run;
  }
  /** 等下一个轮询周期的 Promise，close() 时全部结束，不能永远挂起。 */
  const pollWaiters = new Set<() => void>();
  /** 队首因为 not_connected 留在队里时，提示只发一次，避免每个轮询周期都发。 */
  const retryNotice = new Map<string, string>();

  function currentScope(): BindingScope | null {
    const binding = state.binding;
    const target = binding?.target;
    return !closed && !switching && binding && target
      ? { generation, target, chatId: binding.chatId }
      : null;
  }

  function isCurrentScope(scope: BindingScope): boolean {
    const binding = state.binding;
    return !closed && !switching && generation === scope.generation
      && binding !== null && binding.target !== null
      && targetKey(binding.target) === scopeKey(scope) && binding.chatId === scope.chatId;
  }

  /** 快照里某个 paneKey 的 agent 行；普通 shell 终端没有这一行。 */
  function rowOf(paneKey: string): TerminalSummary | null {
    for (const w of orca.listWorkspaces()) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  /**
   * 同一个 paneKey 可能换了新句柄（终端重开、句柄重新签发）：用快照里的最新句柄刷新绑定并落盘。
   * 返回刷新后应该用的 TerminalRef；绑定已经不在这个终端时原样返回 scope 的终端。
   */
  async function refreshHandle(scope: BindingScope, fresh: TerminalSummary | null): Promise<TerminalRef> {
    if (scope.target.kind !== "terminal") throw new Error("refreshHandle requires a terminal binding");
    const scopeRef = scope.target;
    const asRef = (t: { worktreeId: string; paneKey: string; handle: string }): TerminalRef => ({ worktreeId: t.worktreeId, paneKey: t.paneKey, handle: t.handle });
    const binding = state.binding;
    const target = binding?.target;
    if (!target || target.kind !== "terminal" || target.paneKey !== scopeRef.paneKey) return asRef(scopeRef);
    if (!fresh?.handle || fresh.handle === target.handle) return asRef(target);
    state.binding = { ...binding, target: { ...target, handle: fresh.handle } };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save handle refresh", err);
    }
    const updated = state.binding?.target;
    return updated && updated.kind === "terminal" ? asRef(updated) : { ...asRef(scopeRef), handle: fresh.handle };
  }

  /** 核对绑定终端并把句柄刷新到最新；getTerminalFresh 返回 null 表示终端不存在。Chat 绑定返回 null。 */
  async function verifyBound(scope: BindingScope): Promise<TerminalSummary | null> {
    if (scope.target.kind !== "terminal") return null;
    const target = scope.target;
    const fresh = await orca.getTerminalFresh({ worktreeId: target.worktreeId, paneKey: target.paneKey, handle: target.handle });
    if (fresh?.handle && fresh.handle !== target.handle) await refreshHandle(scope, fresh);
    return fresh;
  }

  const liveReplies = createLiveReplies({
    orca,
    feishu,
    cards,
    now,
    // 轮次收尾的 finally 里会走到这里：卡片或提醒出错也不会把队列卡住。
    onTurnSettled: (scope) => flushQueue(scopeKey(scope)),
    onAgentLeft: (scope) => { void dropQueue(scopeKey(scope), "终端的 agent 已退出"); },
    onChatGone: (scope) => { void loseBinding("这个 Chat 会话已不在", scope.target); },
  });
  // 上次绑定的终端要等飞书连上、startup() 核对过之后才开始跟进：
  // 太早绑定的话，回复卡会发到一个还没连上的飞书。

  function rememberNavigation(messageId: string, chatId: string): void {
    navigationCards.set(messageId, { generation, chatId });
    if (navigationCards.size > 32) navigationCards.delete(navigationCards.keys().next().value!);
  }

  // 写盘串行化：所有 save 经同一条 promise 链，避免并发交错。
  let saveChain: Promise<void> = Promise.resolve();
  // close() 等待后台任务；最终关闭期限由宿主负责。
  const pending = new Set<Promise<void>>();
  // 选择、刷新、翻页画的是同一张卡。点击时同步取号，写卡串行，
  // 旧请求的结果回来时号已经变了就丢弃，避免盖住更新的点击。
  let sessionCardEpoch = 0;
  let cardWrite: Promise<void> = Promise.resolve();

  function nextCardEpoch(): number {
    sessionCardEpoch += 1;
    return sessionCardEpoch;
  }

  function paintSessionCard(epoch: number, messageId: string, card: FeishuCard, expectedGeneration: number): Promise<void> {
    // 串行链必须能自愈：一次挂住的写卡不能把之后所有翻页/刷新都排到天荒地老。
    // 同时 RPC 只能在轮到自己时才发：提前调用 write() 会让两次点击并发写同一张卡，
    // epoch 只能拦住还没开始的写入，拦不住已经上路的请求。
    const op = cardWrite.then(() => {
      if (closed || expectedGeneration !== generation || epoch !== sessionCardEpoch) return;
      return Promise.race([
        (async () => {
          await feishu.updateCard(messageId, card);
          if (!closed && expectedGeneration === generation) rememberNavigation(messageId, state.binding!.chatId);
        })(),
        new Promise<void>(resolve => setTimeout(resolve, CARD_WRITE_TIMEOUT_MS)),
      ]);
    });
    cardWrite = op.catch(() => undefined);
    return op;
  }

  function enqueueSave(): Promise<void> {
    const op = saveChain.then(() => storeDep.save(state));
    saveChain = op.catch(() => undefined);
    return op;
  }

  function runBackground(work: Promise<void>, scope: string): void {
    const tracked = work.catch((err: unknown) => {
      logErr(scope, err);
    });
    pending.add(tracked);
    void tracked.finally(() => {
      pending.delete(tracked);
    });
  }

  async function safeSendText(chatId: string, text: string): Promise<void> {
    try {
      await feishu.sendText(chatId, text);
    } catch (err) {
      logErr(`sendText to ${short(chatId)}`, err, [text]);
    }
  }

  function toast(type: ToastType, content: string): CardResponse {
    return { toast: { type, content } };
  }

  // 发出新的选择卡：revision +1，记录新 pickerMessageId。本条触发文本不转发。
  async function sendPicker(chatId: string, page = 0): Promise<void> {
    if (switching) {
      await safeSendText(chatId, "切换中，请稍后选择终端。");
      return;
    }
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    const nextRev = (state.binding?.pickerRevision ?? 0) + 1;
    const connected = orca.isReady();
    const card = cards.workspacePicker({
      workspaces: connected ? orca.listWorkspaces() : [],
      page,
      pickerRevision: nextRev,
      currentWorktreeId: state.binding?.target?.worktreeId ?? null,
      connected,
      truncated: orca.truncated(),
    });
    let messageId: string;
    try {
      messageId = await feishu.sendCard(chatId, card);
    } catch (err) {
      logErr(`sendCard to ${short(chatId)}`, err);
      return;
    }
    if (closed || expectedGeneration !== generation || cardEpoch !== sessionCardEpoch) return;
    rememberNavigation(messageId, chatId);
    state.binding = {
      chatId: state.binding?.chatId ?? chatId,
      openId: ownerOpenId,
      target: state.binding?.target ?? null,
      bindingRevision: state.binding?.bindingRevision ?? 0,
      pickerMessageId: messageId,
      pickerRevision: nextRev,
      pickerWorkspaceId: null,
    };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save picker state", err);
    }
  }

  /**
   * 第二层：展开某个 workspace 下的终端。要点一次 CLI（terminal list），
   * 所以在后台跑，不在 3 秒的卡片回调里等它。
   */
  async function sendSessionPicker(chatId: string, workspaceId: string, messageId: string, rev: number): Promise<void> {
    let terminals: TerminalSummary[];
    const workspace = orca.isReady() ? orca.listWorkspaces().find((w) => w.id === workspaceId) ?? null : null;
    if (!workspace) {
      await safeSendText(chatId, orca.isReady() ? "这个 workspace 已不可用，请重新打开选择卡。" : "Orca 未连接，读不了终端列表，请稍后刷新。");
      return;
    }
    try {
      terminals = await orca.listTerminals(workspaceId);
    } catch (err) {
      logErr("listTerminals", err);
      await safeSendText(chatId, "终端列表读取失败，请稍后刷新。");
      return;
    }
    if (closed || rev !== state.binding?.pickerRevision) return;
    terminalRefs = new Map(terminals.flatMap((t) => (t.handle ? [[t.paneKey, { worktreeId: workspaceId, paneKey: t.paneKey, handle: t.handle }] as const] : [])));
    const bound = state.binding?.target ?? null;
    // 先画卡再记层级：层级落盘即代表这次绘制已经结束（成功或失败），
    // 否则「刷新留在原层」可能和用户眼前那张卡不一致。
    await paintSessionCard(
      nextCardEpoch(),
      messageId,
      cards.sessionPicker({
        workspace,
        terminals,
        chats: workspace.chats,
        pickerRevision: rev,
        currentPaneKey: bound?.kind === "terminal" ? bound.paneKey : null,
        currentChatSessionId: bound?.kind === "chat" ? bound.sessionId : null,
        connected: true,
        truncated: orca.truncated(),
      }),
      generation,
    );
    if (state.binding && state.binding.pickerMessageId === messageId) {
      state.binding = { ...state.binding, pickerWorkspaceId: workspaceId };
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save picker level", err);
      }
    }
  }

  async function sendNavigationCard(chatId: string, card: FeishuCard, expectedGeneration = generation): Promise<void> {
    if (closed || expectedGeneration !== generation) return;
    const messageId = await feishu.sendCard(chatId, card);
    if (!closed && expectedGeneration === generation) rememberNavigation(messageId, chatId);
  }

  async function sendStatus(chatId: string): Promise<void> {
    const scope = currentScope();
    if (!scope) {
      await safeSendText(chatId, switching ? "切换中，请稍后查询状态。" : "当前未绑定终端，请先选择终端。");
      return;
    }
    if (!orca.isReady()) {
      await safeSendText(chatId, "Orca 未连接，无法读取当前终端状态。");
      return;
    }
    try {
      if (scope.target.kind === "chat") {
        const chat = chatSummaryOf(orca, scope.target.sessionId);
        if (!isCurrentScope(scope)) return;
        if (!chat) {
          await safeSendText(chatId, "这个 Chat 会话不在快照里（可能刚建还没用过，或被隐藏）。");
          return;
        }
        await sendNavigationCard(chatId, cards.chatCurrent({ chat, workspace: workspaceOf(scope), availability: orca.chatAvailabilityCached() }), scope.generation);
        return;
      }
      const terminal = await verifyBound(scope);
      if (!isCurrentScope(scope)) return;
      if (!orca.isReady()) {
        await safeSendText(chatId, "Orca 未连接，无法读取当前终端状态。");
        return;
      }
      if (!terminal) {
        await safeSendText(chatId, "当前终端不可用（不存在或已关闭），请重新选择终端。");
        return;
      }
      await sendNavigationCard(chatId, cards.current({ terminal, workspace: workspaceOf(scope) }), scope.generation);
    } catch (err) {
      logErr("read status", err);
      if (isCurrentScope(scope)) await safeSendText(chatId, "状态读取失败，请稍后重试。");
    }
  }

  function workspaceOf(scope: BindingScope): WorkspaceSummary | null {
    return orca.listWorkspaces().find((w) => w.id === scope.target.worktreeId) ?? null;
  }

  function sendHistory(chatId: string, more: boolean, expected?: Extract<CardAction, { action: "history_page" }> & { messageId: string }): Promise<void> {
    const requestedGeneration = generation;
    const work = historyChain.then(async () => {
      if (closed || requestedGeneration !== generation) return;
      const scope = currentScope();
      if (!scope) {
        await safeSendText(chatId, switching ? "切换中，请稍后重新查询历史。" : "当前未绑定终端，请先选择终端。");
        return;
      }
      if (expected && (!history || history.messageId !== expected.messageId || history.chatId !== chatId)) {
        await safeSendText(chatId, "历史卡片已过期，请重新发送 /history。");
        return;
      }
      if (more && !history) {
        await safeSendText(chatId, "尚无历史位置，请先发送 /history。");
        return;
      }
      if (scope.target.kind === "chat") {
        const position = more ? history!.chatPosition : null;
        // 位置是 RPC 的 olderCursor：接口变得不可用后没有东西可以交给 CLI，位置不动，让用户重新 /history。
        if (position?.source === "rpc" && orca.chatAvailabilityCached() !== "available") {
          await safeSendText(chatId, "Chat 接口现在不可用，往前翻不了。请重新发送 /history，改用 CLI 读最近的历史。");
          return;
        }
        if (position && (position.source === "rpc" ? position.olderCursor === null : position.end === 0)) {
          await safeSendText(chatId, "没有更早的内容了。");
          return;
        }
      } else if (more && !history!.position) {
        await safeSendText(chatId, "这次 /history 显示的是终端画面，没有更早的内容。");
        return;
      }
      if (!orca.isReady()) {
        await safeSendText(chatId, "Orca 未连接，历史未读取。");
        return;
      }
      try {
        if (scope.target.kind === "chat") {
          // 接口可用时走 RPC 往前翻；不可用时 readChatHistoryPage 自己回退 CLI 的 agent read。
          const page = await readChatHistoryPage(orca, scope.target.sessionId, more ? history!.chatPosition : null);
          if (!isCurrentScope(scope)) return;
          const messageId = await feishu.sendCard(chatId, cards.chatHistory({
            chat: chatSummaryOf(orca, scope.target.sessionId) ?? startingChat(scope.target, null),
            workspace: workspaceOf(scope), messages: page.messages, hasOlder: page.hasOlder, via: page.position.source,
          }));
          if (!isCurrentScope(scope)) return;
          if (history) navigationCards.delete(history.messageId);
          history = { position: null, chatPosition: page.position, messageId, chatId };
          rememberNavigation(messageId, chatId);
          return;
        }
        const terminal = await verifyBound(scope);
        if (!isCurrentScope(scope)) return;
        if (!terminal) {
          await safeSendText(chatId, "当前终端不可用（不存在或已关闭），无法读取历史。");
          return;
        }
        // 读不到对话记录时 readHistory 自己退回终端画面，不算失败。
        const page = await readHistory(orca, terminal, more ? history!.position : null);
        if (!isCurrentScope(scope)) return;
        const messageId = await feishu.sendCard(chatId, cards.history({
          terminal, workspace: workspaceOf(scope), messages: page.messages, hasOlder: page.hasOlder, screen: page.screen,
        }));
        if (!isCurrentScope(scope)) return;
        if (history) navigationCards.delete(history.messageId);
        history = { position: page.position, chatPosition: null, messageId, chatId };
        rememberNavigation(messageId, chatId);
      } catch (err) {
        if (!isCurrentScope(scope)) return;
        // SDK/CLI 的错误对象可能带着对话正文：只记类型，不记原始消息。
        logInfo("session.history.failed", { errorType: err instanceof Error ? err.name : typeof err });
        await safeSendText(chatId, "历史读取或发送失败，位置未推进，请稍后重试。");
      }
    });
    historyChain = work.catch(() => undefined);
    return work;
  }

  /** 结果回传的正文上限。完整日志留在文件里，正文只给结论。 */
  const SHELL_LOG_TAIL = 3000;
  /** 轮询周期。只为了知道「结束了没有」，不需要更密；有任务在跑时才转。 */
  const SHELL_POLL_MS = deps.shellPollMs ?? 2000;
  let shellPoll: NodeJS.Timeout | null = null;
  let shellPolling = false;
  let shellSeq = 0;

  /**
   * 后台任务的默认工作目录：当前绑定终端所在 workspace 的目录。
   * 拿不到就退回进程目录，而不是猜一个可能不存在的路径。
   */
  function resolveShellCwd(): string {
    const target = state.binding?.target;
    if (!target || !orca.isReady()) return deps.defaultCwd;
    return orca.listWorkspaces().find((w) => w.id === target.worktreeId)?.directory ?? deps.defaultCwd;
  }

  /**
   * 只在有未结束的任务时轮询。命令跑在独立进程里，退出码写在文件里，
   * 所以本进程重启后照样能判定结果——这正是「重启 Orca」这类命令要的。
   */
  function ensureShellPoller(): void {
    if (closed || shellPoll || !state.shellJobs.some((j) => j.endedAt === null)) return;
    shellPoll = setInterval(() => { void pollShellJobs(); }, SHELL_POLL_MS);
    shellPoll.unref();
  }

  function stopShellPoller(): void {
    if (shellPoll) clearInterval(shellPoll);
    shellPoll = null;
  }

  async function pollShellJobs(): Promise<void> {
    if (closed || shellPolling) return;
    shellPolling = true;
    try {
      let changed = false;
      for (const job of [...state.shellJobs]) {
        if (job.endedAt !== null) continue;
        const next = await deps.shell.poll(job).catch((err: unknown) => {
          logErr("shell poll", err);
          return job;
        });
        if (next.endedAt === job.endedAt && next.exitCode === job.exitCode) continue;
        const index = state.shellJobs.findIndex((j) => j.id === job.id);
        if (index < 0) continue;
        state.shellJobs[index] = next;
        changed = true;
        if (next.endedAt !== null) await reportShellJob(next);
      }
      if (changed) await enqueueSave().catch((err) => logErr("save shell jobs", err));
      if (!state.shellJobs.some((j) => j.endedAt === null)) stopShellPoller();
    } finally {
      shellPolling = false;
    }
  }

  /** 结果用卡片：命令、目录、退出码、耗时和输出要一起看才有意义。 */
  async function sendShellResult(job: ShellJob): Promise<void> {
    const output = await deps.shell.readTail(job, SHELL_LOG_TAIL).catch(() => "");
    try {
      await feishu.sendCard(job.chatId, cards.shellResult({ job, output }));
    } catch (err) {
      logErr("shell result card", err);
      // 卡片发不出去也不能让结果消失：退回一条文字，至少把退出码说清楚。
      await safeSendText(job.chatId, `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`).catch(() => undefined);
    }
  }

  async function reportShellJob(job: ShellJob): Promise<void> {
    if (job.notified || closed) return;
    job.notified = true;
    await sendShellResult(job);
  }

  async function startShellJob(chatId: string, command: string, cwd: string): Promise<void> {
    const id = `${now().toString(36)}-${++shellSeq}`;
    let job: ShellJob;
    try {
      job = await deps.shell.start({ id, command, cwd, chatId });
    } catch (err) {
      logErr("shell start", err, [command]);
      await safeSendText(chatId, "命令未能启动。");
      return;
    }
    state.shellJobs.push(job);
    if (state.shellJobs.length > SHELL_JOB_LIMIT) {
      // 只丢已经结束的记录。丢掉还在跑的，就等于永远收不到它的结果，
      // 也丢掉了它的 pid，进程从此没人管。
      const over = state.shellJobs.length - SHELL_JOB_LIMIT;
      const doomed = new Set(
        state.shellJobs.filter((j) => j.endedAt !== null).slice(0, over).map((j) => j.id),
      );
      state.shellJobs = state.shellJobs.filter((j) => !doomed.has(j.id));
    }
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell job", err);
    }
    logInfo("shell.started", { id, cwd, pid: job.pid });
    await safeSendText(chatId, `已启动 #${job.id}\n${command}\n工作目录：${cwd}\n结束时把结果发到这里；/shell log ${job.id} 看当前输出。`);
    ensureShellPoller();
    // 立刻看一次：大部分命令一秒内就结束了，没必要等一个轮询周期才回结果。
    void pollShellJobs();
  }

  async function handleShellCommand(chatId: string, rest: string): Promise<void> {
    if (rest === "") {
      await listShellJobs(chatId);
      return;
    }
    const [word, ...tail] = rest.split(/\s+/);
    if ((word === "log" || word === "kill") && tail.length === 1) {
      const job = state.shellJobs.find((j) => j.id === tail[0]);
      if (!job) {
        await safeSendText(chatId, `没有 #${tail[0]} 这条记录。发 /shell 看最近的任务。`);
        return;
      }
      if (word === "log") {
        await sendShellResult(job);
        return;
      }
      // 先确认一次死活：pid 可能早就被系统复用，不该对着一个陌生的进程组开枪。
      const settled = await deps.shell.poll(job).catch(() => job);
      const index = state.shellJobs.findIndex((j) => j.id === job.id);
      if (index >= 0) state.shellJobs[index] = settled;
      if (settled.endedAt !== null) {
        await enqueueSave().catch((err) => logErr("save shell kill", err));
        await safeSendText(chatId, `#${job.id} 已经结束了。`);
        return;
      }
      await deps.shell.kill(job).catch((err: unknown) => logErr("shell kill", err));
      await safeSendText(chatId, `已向 #${job.id} 发送终止信号。`);
      void pollShellJobs();
      return;
    }
    const cwd = resolveShellCwd();
    const risk = describeRisk(rest);
    if (risk) {
      const pending: PendingShellCommand = { id: `${now().toString(36)}-p${++shellSeq}`, command: rest, cwd, chatId, risk, at: now() };
      state.shellPending = pending;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save shell pending", err);
      }
      try {
        await feishu.sendCard(chatId, cards.shellConfirm({ pending, connected: orca.isReady() }));
      } catch (err) {
        logErr("shell confirm card", err);
        await safeSendText(chatId, "确认卡发送失败，命令未执行。");
      }
      return;
    }
    await startShellJob(chatId, rest, cwd);
  }

  async function listShellJobs(chatId: string): Promise<void> {
    const recent = state.shellJobs.slice(-5).reverse();
    const usage = "用法：/shell <命令>｜/shell log <id>｜/shell kill <id>";
    if (recent.length === 0) {
      await safeSendText(chatId, `还没有 shell 任务。\n${usage}`);
      return;
    }
    const lines = recent.map((j) => {
      const status = j.endedAt === null ? "运行中" : j.exitCode === null ? "已结束（无退出码）" : `退出码 ${j.exitCode}`;
      return `#${j.id} ${status}｜${j.command.replace(/\s+/g, " ").slice(0, 60)}`;
    });
    await safeSendText(chatId, `最近 ${recent.length} 条：\n${lines.join("\n")}\n\n${usage}`);
  }

  async function handleShellConfirm(evt: IncomingCardAction, id: string, approve: boolean): Promise<CardResponse> {
    const pending = state.shellPending;
    if (!pending || pending.id !== id) return toast("info", "这条确认已失效");
    if (evt.chatId !== pending.chatId) return toast("error", "无操作权限");
    state.shellPending = null;
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell pending clear", err);
    }
    if (!approve) {
      await safeSendText(pending.chatId, "已取消，未执行。");
      return toast("success", "已取消");
    }
    runBackground(startShellJob(pending.chatId, pending.command, pending.cwd), "shell_confirm");
    return toast("loading", "正在执行…");
  }

  const BEHAVIOR_LABEL: Record<SendBehavior, string> = {
    queue: "排队（本轮结束后再发）",
    steer: "插入（直接发到正在跑的终端）",
    interrupt: "打断（先发 Esc，轮次停下后再发；没停下就排队）",
  };

  /** /behavior 切换忙时处置方式；/queue 查看或清空队列。都是本地命令，不产生 agent turn。 */
  async function handleQueueCommands(chatId: string, command: "/behavior" | "/queue", args: string[]): Promise<void> {
    if (command === "/behavior") {
      if (args.length === 0) {
        const lines = (Object.keys(BEHAVIOR_LABEL) as SendBehavior[])
          .map((k) => `${k === state.sendBehavior ? "**→**" : "　"} \`${k}\` ${BEHAVIOR_LABEL[k]}`)
          .join("\n");
        await safeSendText(chatId, `忙时新消息的处理方式：\n${lines}\n\n用 /behavior queue|steer|interrupt 切换。`);
        return;
      }
      const value = args[0];
      if (value !== "queue" && value !== "steer" && value !== "interrupt") {
        await safeSendText(chatId, "用法：/behavior queue|steer|interrupt");
        return;
      }
      state.sendBehavior = value;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save send behavior", err);
      }
      await safeSendText(chatId, `已切换为：${BEHAVIOR_LABEL[value]}`);
      return;
    }

    const key = state.binding?.target ? targetKey(state.binding.target) : null;
    if (!key) {
      await safeSendText(chatId, "当前未绑定终端，没有队列。");
      return;
    }
    if (args[0] === "clear") {
      const removed = state.queue[key]?.length ?? 0;
      delete state.queue[key];
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save queue clear", err);
      }
      await safeSendText(chatId, `已清空 ${removed} 条排队消息。`);
      return;
    }
    if (args.length > 0) {
      await safeSendText(chatId, "用法：/queue 或 /queue clear");
      return;
    }
    const queue = state.queue[key] ?? [];
    if (queue.length === 0) {
      await safeSendText(chatId, `队列为空。当前方式：${BEHAVIOR_LABEL[state.sendBehavior]}`);
      return;
    }
    const lines = queue
      .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 80)}`)
      .join("\n");
    await safeSendText(chatId, `排队中 ${queue.length} 条（本轮结束后逐条发送）：\n${lines}\n\n用 /queue clear 清空。`);
  }

  async function enqueueMessage(key: string, text: string): Promise<{ ok: true; depth: number; id: string } | { ok: false; reason: "full" }> {
    const list = state.queue[key] ?? (state.queue[key] = []);
    if (list.length >= QUEUE_LIMIT_PER_TERMINAL) return { ok: false, reason: "full" };
    const message: QueuedMessage = { id: `q-${now()}-${list.length}`, text, at: now() };
    list.push(message);
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save queue", err, [text]);
    }
    return { ok: true, depth: list.length, id: message.id };
  }

  /**
   * Chat 把消息放进队列并落盘之后复查：写盘期间会话可能开始关闭、或者绑定已经切走。
   * 命中就把这条从队列移除、记为 rejected，并如实回复——否则它会静默留在已关闭或旧会话的队列里。
   * 返回 true 表示已撤销（调用方直接结束）。
   */
  async function revertChatQueue(key: string, id: string, messageId: string, targetScope: BindingScope, chatId: string): Promise<boolean> {
    const closing = closingChats.has(key);
    if (!closing && isCurrentScope(targetScope)) return false;
    const queue = state.queue[key];
    if (queue) {
      const at = queue.findIndex((q) => q.id === id);
      if (at >= 0) queue.splice(at, 1);
      if (queue.length === 0) delete state.queue[key];
    }
    state.deliveries[messageId] = { state: "rejected", at: now() };
    await enqueueSave().catch((err) => logErr("save queue revert", err));
    logInfo("session.forward.queued.reverted", { messageId, key: short(key), closing });
    await safeSendText(chatId, closing ? "会话已关闭，这条消息未发送。" : "会话已切换，这条消息未发送。");
    return true;
  }

  /** 目标（终端或 Chat）的排队消息不会再发了：清掉，并告诉用户丢了哪些。 */
  async function dropQueue(key: string, reason: string): Promise<void> {
    const dropped = state.queue[key];
    if (!dropped || dropped.length === 0) return;
    delete state.queue[key];
    delete state.inFlight[key];
    retryNotice.delete(key);
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save queue drop", err);
    }
    const chatId = state.binding?.chatId;
    if (chatId) await safeSendText(chatId, `${reason}，${droppedText(dropped)}。`);
  }

  /**
   * 绑定的目标保不住了：清掉绑定和它的队列，回选择卡并说明原因。
   * expected 非空时只在当前绑定仍是这个目标时才动：关一个终端期间切到了别的，不能误伤那一个。
   */
  async function loseBinding(cause: string, expected?: Target): Promise<void> {
    const binding = state.binding;
    const target = binding?.target;
    if (!binding || !target) return;
    if (expected && targetKey(target) !== targetKey(expected)) return;
    const key = targetKey(target);
    const dropped = state.queue[key] ?? [];
    liveReplies.bind(null);
    generation = ++scopeGeneration;
    history = null;
    delete state.queue[key];
    delete state.inFlight[key];
    retryNotice.delete(key);
    state.binding = { ...binding, target: null, bindingRevision: binding.bindingRevision + 1 };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save lost binding", err);
    }
    const lost = droppedText(dropped);
    await safeSendText(binding.chatId, `${cause}，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。`);
    await sendPicker(binding.chatId);
  }

  function flushQueue(key: string): void {
    if (closed || flushing.has(key) || sending.has(key) || !orca.isReady()) return;
    flushing.add(key);
    runBackground(flushQueueOnce(key).finally(() => flushing.delete(key)), "queue_flush");
  }

  /**
   * 每个成功的轮询周期调用一次：绑定目标空闲（不忙、队列非空）时就推进一次。
   * 切走再切回、轮次收尾时核对失败、队首被拒之后，队列靠它自己继续走。
   * unknown 的那条已经移出队列，这里不会把没把握的消息重发。
   */
  function pumpQueue(): void {
    if (closed || !orca.isReady()) return;
    const scope = currentScope();
    if (!scope) return;
    const key = scopeKey(scope);
    const queue = state.queue[key];
    if (!queue || queue.length === 0) return;
    if (sending.has(key) || flushing.has(key)) return;
    if (liveReplies.isBusy(scope)) return;
    // 终端只有轮次确实结束了才推进：waiting/blocked 时排队的消息会被 Orca 拒掉。
    // Chat 的 working（含等待提示）已经由 isBusy 覆盖。
    if (scope.target.kind === "terminal" && rowOf(scope.target.paneKey)?.state !== "done") return;
    flushQueue(key);
  }

  /** 发送前把队首移出队列、记为在途并落盘。返回 false 表示队首已经不是那一条（被清空或换了），不要发。 */
  async function claimInFlight(key: string, expected: QueuedMessage): Promise<boolean> {
    const queue = state.queue[key];
    if (!queue || queue[0]?.id !== expected.id) return false;
    queue.shift();
    if (queue.length === 0) delete state.queue[key];
    retryNotice.delete(key);
    state.inFlight[key] = expected;
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save in-flight", err, [expected.text]);
    }
    return true;
  }

  /** 确定没送达：把在途记录放回队首，下次再试。 */
  function restoreInFlight(key: string, message: QueuedMessage): void {
    delete state.inFlight[key];
    const queue = state.queue[key] ?? (state.queue[key] = []);
    queue.unshift(message);
  }

  /** 留在队首等下次：提示只发一次，别让每个轮询周期都推一条。 */
  async function notifyQueueRetry(chatId: string, key: string, message: QueuedMessage, reason: string): Promise<void> {
    logInfo("session.queue.flush.retry", { key: short(key), reason });
    if (retryNotice.get(key) === message.id) return;
    retryNotice.set(key, message.id);
    await safeSendText(chatId, `排队的消息还没发出：${reason}。仍保留在队列中，稍后自动再试；/queue 可查看或清空。`);
  }

  /**
   * 把队列里的第一条发出去，一次只发一条：让每条排队的消息都被单独的轮次承接。
   * 发送前先把队首移出队列、记为在途并落盘——发送途中进程退出，重启后才不会把它再发一遍。
   * 发不出去的按结果处置：确定没送达的回到队首，其余移出队列并告诉用户。
   */
  async function flushQueueOnce(key: string): Promise<void> {
    const queue = state.queue[key];
    const target = state.binding?.target;
    if (!queue || queue.length === 0 || !target || targetKey(target) !== key) return;
    const chatId = state.binding?.chatId ?? "";
    const next = queue[0]!;
    const snapshot: BindingScope = { generation, target, chatId };
    // 终端：核对句柄与 agent 行；Chat：只看可用性。
    let fresh: TerminalSummary | null = null;
    let verified = true;
    if (target.kind === "terminal") {
      try {
        fresh = await verifyBound(snapshot);
      } catch (err) {
        logErr("verify before flush", err);
        verified = false;
      }
    }
    const scope = currentScope();
    // 等核对的时候绑定可能换了、队列被清空或被换了队首。
    if (!scope || scopeKey(scope) !== key) return;
    if (state.queue[key]?.[0]?.id !== next.id) return;
    if (sending.has(key) || liveReplies.isBusy(scope)) return;

    if (!orca.isReady()) {
      // 消息还没发出去，留在队首。
      await notifyQueueRetry(chatId, key, next, "Orca 暂时不可用");
      return;
    }
    if (target.kind === "chat") {
      const availability = orca.chatAvailabilityCached();
      if (availability !== "available") {
        await notifyQueueRetry(chatId, key, next, CHAT_UNAVAILABLE_TEXT[availability]);
        return;
      }
    } else {
      if (!verified) {
        await notifyQueueRetry(chatId, key, next, "Orca 暂时不可用");
        return;
      }
      if (!fresh) {
        // 绑定保不住：loseBinding 会连队列一起清掉，并告诉用户。
        await loseBinding("绑定的终端已不存在", target);
        return;
      }
      if (fresh.state === null) {
        // 终端只剩普通 shell：agent 已经退出。排队消息是给 agent 的，不能当命令写进 shell。
        await notifyQueueRetry(chatId, key, next, "这个终端已经没有 agent 了，请重新选择");
        return;
      }
    }

    // 占住发送位：出队和直发共用它，出队进行中来的新消息进队列，不和出队同时发出。
    sending.add(key);
    try {
      if (!(await claimInFlight(key, next))) return;
      const live = currentScope();
      // 取队首到写盘之间绑定可能切走再切回（代次变了）：那已经是另一个绑定了，不能把它当成原来那个发。
      if (!live || scopeKey(live) !== key || live.generation !== snapshot.generation) {
        restoreInFlight(key, next);
        await enqueueSave().catch((err) => logErr("save queue restore", err));
        return;
      }
      let result: SendResult;
      let deferred = false;
      try {
        if (live.target.kind === "terminal") {
          // 登记在发送之前：发送返回前会先轮询一次，回来再登记就晚了。
          liveReplies.markSent(live);
          const ref = await refreshHandle(live, fresh);
          result = await orca.send(ref, next.text);
        } else {
          // 与直发、关闭共用同一把按会话的锁：closeChat 之后不再往这个会话发。
          const sessionId = live.target.sessionId;
          const write = await serializeChatWrite<{ kind: "sent"; result: SendResult } | { kind: "deferred" }>(sessionId, async () => {
            const cur = currentScope();
            // 真正发之前再复查：代次还是出队开始时那个、不在关闭中、会话也没变忙（含状态未知）。
            // 写盘期间用户切走再切回、或者这一轮又开始忙了，都不能把队首并进正在跑的回合。
            if (closingChats.has(key) || !cur || scopeKey(cur) !== key
              || cur.generation !== snapshot.generation
              || cur.target.kind !== "chat" || cur.target.sessionId !== sessionId
              || liveReplies.isBusy(cur)) {
              return { kind: "deferred" };
            }
            // 登记在发送之前：发送返回前会先轮询一次，回来再登记就晚了。
            liveReplies.markSent(cur);
            try {
              return { kind: "sent", result: await orca.sendChat(sessionId, next.text) };
            } catch (err) {
              logErr("queue flush send", err, [next.text]);
              return { kind: "sent", result: { ok: false, reason: "unknown" } };
            }
          });
          if (write.kind === "deferred") {
            deferred = true;
            result = { ok: false, reason: "unknown" };
          } else result = write.result;
        }
      } catch (err) {
        logErr("queue flush send", err, [next.text]);
        result = { ok: false, reason: "unknown" };
      }
      delete state.inFlight[key];
      if (deferred) {
        // 会话在关闭中，或者绑定已经切走：队首放回去，下一轮空闲再发（关闭成功时会连队列一起丢掉）。
        restoreInFlight(key, next);
        await enqueueSave().catch((err) => logErr("save queue restore", err));
        return;
      }
      // ok、unknown 都留着 markSent：unknown 可能已经送达，等快照或兜底收尾；其余确定没开新轮次，撤销。
      if (!result.ok && result.reason !== "unknown") liveReplies.unmarkSent(live);

      if (result.ok) {
        logInfo("session.queue.flushed", { key: short(key), remaining: state.queue[key]?.length ?? 0 });
        await enqueueSave().catch((err) => logErr("save queue after flush", err));
        return;
      }
      if (result.reason === "not_connected" || result.reason === "incompatible") {
        restoreInFlight(key, next);
        await enqueueSave().catch((err) => logErr("save queue restore", err));
        // 连不上和接口不兼容都留着等恢复，不当作“Orca 拒绝了它”丢掉。
        await notifyQueueRetry(chatId, key, next, result.reason === "incompatible" ? CHAT_UNAVAILABLE_TEXT.incompatible : "Orca 暂时不可用");
        return;
      }
      await enqueueSave().catch((err) => logErr("save queue after flush", err));
      retryNotice.delete(key);
      if (result.reason === "prompt_blocked") {
        // 文本可能已经进了输入框：不能放回队首重发，也不能当成正常发出。
        logInfo("session.queue.flush.dropped", { key: short(key), reason: result.reason });
        await safeSendText(chatId, OUTCOME_TEXT.prompt_blocked);
        return;
      }
      logInfo("session.queue.flush.dropped", { key: short(key), reason: result.reason });
      // rejected、not_found、unknown 都移出队列。unknown 不能证明没送达，绝不能留在队首重发。
      if (live.target.kind === "chat" && result.reason === "not_found") {
        // 写操作 gone：这个 Chat 会话已经不在了。
        await safeSendText(chatId, `排队消息「${head(next.text)}」没有发出：这个 Chat 会话已不在。`);
        await loseBinding("这个 Chat 会话已不在", live.target);
        return;
      }
      await safeSendText(chatId, result.reason === "unknown"
        ? `排队消息「${head(next.text)}」不确定是否送达，请看${live.target.kind === "chat" ? " Orca" : "终端"}。`
        : `排队消息「${head(next.text)}」没有发出（${result.reason === "not_found" ? "目标已不存在" : "Orca 拒绝了它"}）。`);
    } finally {
      sending.delete(key);
    }
  }

  /** 状态页：只读，不改绑定。Orca、宿主机、终端三层一起看。 */
  async function sendOverview(chatId: string): Promise<void> {
    const expectedGeneration = generation;
    let status: StatusSnapshot;
    try {
      status = await orca.readStatus();
    } catch (err) {
      logErr("overview", err);
      await safeSendText(chatId, "状态读取失败，请稍后重试。");
      return;
    }
    if (closed || expectedGeneration !== generation) return;
    const bound = state.binding?.target ?? null;
    await sendNavigationCard(
      chatId,
      cards.overview({
        workspaces: orca.listWorkspaces(),
        currentPaneKey: bound?.kind === "terminal" ? bound.paneKey : null,
        currentChatSessionId: bound?.kind === "chat" ? bound.sessionId : null,
        boundWorktreeId: bound?.worktreeId ?? null,
        boundChatId: state.binding?.chatId ?? null,
        chatAvailability: orca.chatAvailabilityCached(),
        status,
      }),
      expectedGeneration,
    );
  }

  async function navigate(chatId: string, destination: "sessions" | "status" | "overview" | "history" | "help" | "commands"): Promise<void> {
    switch (destination) {
      case "sessions": return sendPicker(chatId);
      case "overview": return sendOverview(chatId);
      case "status": return sendStatus(chatId);
      case "history": return sendHistory(chatId, false);
      case "help":
      case "commands": return sendNavigationCard(chatId, cards.help({ commands: destination === "commands" }));
    }
  }

  /** 内存里的去重表也要封顶：只在落盘时裁剪会让长时间运行越走越慢。 */
  function trimInMemory(): void {
    const deliveries = Object.keys(state.deliveries);
    if (deliveries.length > RECORD_LIMIT) {
      for (const key of deliveries.slice(0, deliveries.length - RECORD_LIMIT)) delete state.deliveries[key];
    }
    if (state.notified.length > RECORD_LIMIT) state.notified.splice(0, state.notified.length - RECORD_LIMIT);
  }

  /** 记下投递结果，返回给用户看的结论。 */
  function recordDelivery(messageId: string, result: SendResult): Outcome {
    const delivery: DeliveryState = result.ok ? "accepted" : result.reason === "unknown" ? "unknown" : "rejected";
    state.deliveries[messageId] = { state: delivery, at: now() };
    trimInMemory();
    return result.ok ? "accepted" : result.reason;
  }

  /** 等到下一个轮询周期；close() 时立刻结束，不能永远挂起。 */
  function nextPoll(): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        pollWaiters.delete(finish);
        off();
        resolve();
      };
      const off = orca.onPoll(finish);
      pollWaiters.add(finish);
    });
  }

  /** Esc 之后核对的结果：打断了、还在跑、agent 已经不在了（终端消失，或只剩 shell）。 */
  type InterruptOutcome = { kind: "interrupted" } | { kind: "working" } | { kind: "gone"; vanished: boolean };

  /**
   * Esc 能不能打断当前轮次取决于 CLI。发完 Esc 之后每个轮询周期核对一次，最多等 3 个周期：
   * 状态离开 working 才算生效。核对不出结果也算没生效；终端消失、或者只剩普通 shell（agent 退出）
   * 都不能算打断成功：前者要解绑，后者再发就会把 poll prompt 当成 shell 命令执行。
   */
  async function waitInterrupt(target: TerminalRef): Promise<InterruptOutcome> {
    for (let i = 0; i < INTERRUPT_WAIT_POLLS; i++) {
      let fresh: TerminalSummary | null = null;
      let ok = true;
      try {
        fresh = await orca.getTerminalFresh(target);
      } catch (err) {
        logErr("verify interrupt", err);
        ok = false;
      }
      if (ok) {
        if (fresh === null) return { kind: "gone", vanished: true };
        if (fresh.state === null) return { kind: "gone", vanished: false };
        if (fresh.state !== "working") return { kind: "interrupted" };
      }
      if (i < INTERRUPT_WAIT_POLLS - 1) await nextPoll();
    }
    return { kind: "working" };
  }

  /** Chat 的 interrupt 没有打成功时为什么没发：会话不在了要解绑；接口不兼容要把消息留着等恢复。 */
  type ChatInterrupt = "interrupted" | "working" | "gone" | "incompatible";

  /**
   * Chat 的忙时 interrupt：turnId 是受理这条消息时记下的当前回合。写队列里执行时先复查当前回合
   * 还是不是它——前一条消息可能已经为这个会话开了新回合，那时不能取消别的回合。
   * 取消它并等这个 turnId 进入终态（最多 3 个成功周期）。
   * 只有 A 确实结束了、并且没有别的回合在跑（working 为假，或 latestTurn 仍是 A 且已结束）才算打断成功；
   * 取消之后已经开始另一个回合 B 的，说明会话并没有空下来，按“打断没有生效”处理，不能把消息发进 B。
   */
  async function waitChatInterrupt(scope: BindingScope, sessionId: string, turnId: string | null): Promise<ChatInterrupt> {
    if (!isCurrentScope(scope)) return "working";
    // 受理时没有可取消的回合，或当前回合已经不是受理时记下的那个：不取消任何回合，按“打断没有生效”处理。
    if (turnId === null || liveReplies.chatTurnId(scope) !== turnId) return "working";

    let cancelled: Awaited<ReturnType<OrcaPort["cancelChat"]>>;
    try {
      cancelled = await orca.cancelChat(sessionId, turnId);
    } catch (err) {
      logErr("interrupt chat", err);
      return "working";
    }
    logInfo("session.interrupt.chat.cancelled", { turnId: short(turnId), cancelled: cancelled.ok ? cancelled.cancelled ?? null : null });
    if (!cancelled.ok) {
      if (cancelled.reason === "gone") return "gone";
      if (cancelled.reason === "incompatible") return "incompatible";
      return "working";
    }
    if (cancelled.cancelled === false) return "working";
    for (let i = 0; i < INTERRUPT_WAIT_POLLS; i++) {
      let view: ChatTurnView | null = null;
      let ok = true;
      try {
        view = await orca.readChatTurn(sessionId);
      } catch (err) {
        logErr("verify chat interrupt", err);
        ok = false;
      }
      if (ok) {
        if (view === null) return "gone";
        const latest = view.turn;
        const running = latest?.state === "running";
        // working 为真、或者 A 还在跑：两轮之间 working 还没落下（latestTurn 仍是已结束的 A），
        // 不能当成“已经停下可以发送”——那会把消息发进马上要开始的下一轮。继续等。
        if (!running && !view.working) {
          // 没有回合在跑、working 也为假：会话确实空下来了（A 已结束，也没有别的回合）。
          return "interrupted";
        }
        if (!running && view.working) {
          // 两轮之间：latestTurn 仍是已结束的 A，working 却为真（下一轮正在开始）。
          // 不能当成已停下可以发送。
          return "working";
        }
        if (running && latest.turnId !== turnId) {
          // 另一个回合已经在跑。
          return "working";
        }
      }
      if (i < INTERRUPT_WAIT_POLLS - 1) await nextPoll();
    }
    return "working";
  }

  async function handleText(msg: IncomingText): Promise<void> {
    try {
      await routeText(msg);
    } catch (err) {
      // 没有这一层，handler 抛错就等于消息凭空消失：用户看不到任何回应。
      logErr(`handleText ${short(msg.messageId)}`, err, [msg.text]);
      await safeSendText(msg.chatId, "处理这条消息时出错，未发送，请稍后重试。");
    }
  }

  async function routeText(msg: IncomingText): Promise<void> {
    if (closed) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "closed" });
      return;
    }
    // 去重放在入口：未绑定/切换中/命令这些不转发的消息也要记一笔，
    // 否则重投后已绑定，它们会被当成普通提示词转给终端（A01/A10）。
    if (state.deliveries[msg.messageId]) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "duplicate", deliveryState: state.deliveries[msg.messageId]?.state });
      return;
    }
    const consume = async (): Promise<void> => {
      state.deliveries[msg.messageId] = { state: "rejected", at: now() };
      try {
        logInfo("session.consume.started", { messageId: msg.messageId });
        await enqueueSave();
        logInfo("session.consume.succeeded", { messageId: msg.messageId });
      } catch (err) {
        logErr("save consumed", err);
      }
    };
    const cmd = msg.text.trim();
    const [first, ...args] = cmd.split(/\s+/);
    if (first === "/help" || first === "/history") {
      logInfo("session.routed", { messageId: msg.messageId, action: first === "/help" ? "help" : "history" });
      await consume();
      if (first === "/help") {
        if (args.length) await safeSendText(msg.chatId, "用法：/help");
        else await navigate(msg.chatId, "help");
      } else if (!args.length || (args.length === 1 && args[0] === "more")) {
        await sendHistory(msg.chatId, args.length === 1);
      } else await safeSendText(msg.chatId, "用法：/history 或 /history more");
      return;
    }
    if (first === "/behavior" || first === "/queue") {
      await consume();
      await handleQueueCommands(msg.chatId, first, args);
      return;
    }
    if (first === "/shell") {
      await consume();
      // 命令原样取用：`/shell` 之后到行尾都是命令，不按空格切词，
      // 否则引号、管道、重定向都会被切碎。
      await handleShellCommand(msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (cmd === "/sessions" || cmd === "/status" || cmd === "/overview") {
      const action = cmd === "/sessions" ? "picker" : cmd === "/overview" ? "overview" : "status";
      logInfo("session.routed", { messageId: msg.messageId, action });
      await consume();
      await navigate(msg.chatId, action === "picker" ? "sessions" : action === "overview" ? "overview" : "status");
      return;
    }
    if (first === "/new") {
      await consume();
      await handleNewWorkspace(msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (first === "/close") {
      // 关的是 Chat 时，从这一刻起它就进入“正在关闭”：后面的消息不能再发给它（同步置位，早于下面任何 await）。
      // 要关的目标在受理时就定下来：consume() 期间用户可能已经切走，handleClose 不能再去读当前绑定。
      const closingTarget = cmd === "/close" ? state.binding?.target ?? null : null;
      const closingKey = closingTarget?.kind === "chat" ? targetKey(closingTarget) : null;
      if (closingKey !== null && closingChats.has(closingKey)) {
        // 上一个 /close 还在等结果。
        await consume();
        await safeSendText(msg.chatId, "这个 Chat 正在关闭，请稍候。");
        return;
      }
      if (closingKey !== null) closingChats.add(closingKey);
      try {
        await consume();
        if (cmd !== "/close") await safeSendText(msg.chatId, "用法：/close");
        else await handleClose(msg.chatId, closingTarget);
      } finally {
        if (closingKey !== null) closingChats.delete(closingKey);
      }
      return;
    }
    if (switching) {
      logInfo("session.routed", { messageId: msg.messageId, action: "switching" });
      await consume();
      await safeSendText(msg.chatId, "切换中：此消息未发送，请切换后重发。");
      return;
    }
    const target = state.binding?.target;
    if (!target) {
      logInfo("session.routed", { messageId: msg.messageId, action: "picker", reason: "unbound" });
      await consume();
      await sendPicker(msg.chatId);
      return;
    }
    // 同一原子快照的目标：此后不再重新读取绑定。
    const targetScope = currentScope();
    if (!targetScope) return;
    const targetChatId = msg.chatId;
    const body = msg.text;
    const key = scopeKey(targetScope);
    if (targetScope.target.kind === "chat" && closingChats.has(key)) {
      // 正在关闭的 Chat：直发、steer、interrupt 都不走，也不排队（关闭成功后队列会一起丢掉）。
      await consume();
      await safeSendText(targetChatId, CHAT_CLOSING_TEXT);
      return;
    }
    // 同步占位（在第一个 await 之前）：两个几乎同时到达的 handler 不会都直发；
    // 抢不到发送位就当成忙，第二条进队列。
    const claimedSend = !sending.has(key);
    if (claimedSend) sending.add(key);
    try {
      logInfo("session.routed", { messageId: msg.messageId, action: "forward", key: short(key), orcaReady: orca.isReady() });
      state.deliveries[msg.messageId] = { state: "claimed", at: now() };
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save claim", err);
      }
      const reject = async (): Promise<void> => {
        state.deliveries[msg.messageId] = { state: "rejected", at: now() };
        await enqueueSave().catch((err) => logErr("save rejected", err));
      };
      if (!orca.isReady()) {
        await reject();
        await safeSendText(targetChatId, OUTCOME_TEXT.not_connected);
        return;
      }

      const target = targetScope.target;
      if (target.kind === "chat") {
        // Chat：可用性是硬前提；忙时的处置：queue 进本进程队列，steer 直接发（Orca 会注入当前回合），
        // interrupt 先取消当前回合并等它进入终态，再发。
        const availability = orca.chatAvailabilityCached();
        if (availability !== "available") {
          await reject();
          await safeSendText(targetChatId, `${CHAT_UNAVAILABLE_TEXT[availability]}。`);
          return;
        }
        const sessionId = target.sessionId;
        // 忙闲还未知（绑定后第一次读取之前）：按忙处理，queue/steer/interrupt 都进队列，不打断、不直发。
        const unknown = liveReplies.chatStateUnknown(targetScope);
        const behavior = state.sendBehavior;
        const busy = liveReplies.isBusy(targetScope) || !claimedSend;
        // 另一条消息还在发送（包括它自己的 interrupt 等待）时，这条只按忙处理：不再并发第二次打断。
        const interrupting = !unknown && busy && behavior === "interrupt" && claimedSend;
        // 受理时就把要取消的回合记下来：写队列里再解析会取到别的回合（前一条消息已经开了新回合）。
        const interruptTurnId = interrupting ? liveReplies.chatTurnId(targetScope) : null;
        const queueInstead = unknown || (busy && (behavior === "queue" || (behavior === "interrupt" && !claimedSend)));
        if (queueInstead) {
          const queued = await enqueueMessage(key, body);
          if (!queued.ok) {
            await reject();
            await safeSendText(targetChatId, `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。`);
            return;
          }
          state.deliveries[msg.messageId] = { state: "accepted", at: now() };
          await enqueueSave().catch((err) => logErr("save queued delivery", err));
          // 写盘期间会话可能开始关闭、或者绑定切走了：这条不能静默留在队列里。
          if (await revertChatQueue(key, queued.id, msg.messageId, targetScope, targetChatId)) return;
          logInfo("session.forward.queued", { messageId: msg.messageId, key: short(key), depth: queued.depth });
          if (isCurrentScope(targetScope)) {
            await safeSendText(targetChatId, unknown
              ? "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。"
              : interrupting
                ? "打断没有生效，已排队，本轮结束后发送。"
                : `已排队（第 ${queued.depth} 条），本轮结束后发送。发 /queue 可查看。`);
          }
          return;
        }
        // 直发（steer，或 interrupt 已成功打断）：与出队、关闭共用同一把按会话的锁，
        // 并且在所有 await 之后复查：这个会话不在关闭中、绑定仍是它。
        type ChatWriteResult =
          | { kind: "sent"; result: SendResult }
          | { kind: "closing" } | { kind: "stale" } | { kind: "gone" }
          | { kind: "notInterrupted"; note: string | null };
        const write = await serializeChatWrite<ChatWriteResult>(sessionId, async () => {
          if (closingChats.has(key)) return { kind: "closing" };
          if (!isCurrentScope(targetScope)) return { kind: "stale" };
          let sent: SendResult | null = null;
          if (interrupting) {
            const interrupted = await waitChatInterrupt(targetScope, sessionId, interruptTurnId);
            if (closingChats.has(key)) return { kind: "closing" };
            if (!isCurrentScope(targetScope)) return { kind: "stale" };
            if (interrupted === "gone") return { kind: "gone" };
            if (interrupted !== "interrupted") {
              // 打断没生效（含接口不兼容）：消息留着，本轮结束后或运行时恢复后再发。
              return { kind: "notInterrupted", note: interrupted === "incompatible"
                ? `打断没有生效，已排队：${CHAT_UNAVAILABLE_TEXT.incompatible}。接口恢复且本轮结束后发送。`
                : null };
            }
          }
          liveReplies.markSent(targetScope);
          try {
            sent = await orca.sendChat(sessionId, body);
          } catch (err) {
            logErr(`sendChat to ${short(key)}`, err, [body]);
            sent = { ok: false, reason: "unknown" };
          }
          return { kind: "sent", result: sent };
        });
        if (write.kind === "closing") {
          await reject();
          await safeSendText(targetChatId, CHAT_CLOSING_TEXT);
          return;
        }
        if (write.kind === "stale") {
          await reject();
          if (!closed) await safeSendText(targetChatId, "切换中：此消息未发送，请切换后重发。");
          return;
        }
        if (write.kind === "gone") {
          // 会话已经不在：不把消息排进去，按绑定丢失处理。
          await reject();
          await safeSendText(targetChatId, "这个 Chat 会话已不在，消息未发送。");
          await loseBinding("这个 Chat 会话已不在", target);
          return;
        }
        if (write.kind === "notInterrupted") {
          const queued = await enqueueMessage(key, body);
          if (!queued.ok) {
            await reject();
            await safeSendText(targetChatId, `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。`);
            return;
          }
          state.deliveries[msg.messageId] = { state: "accepted", at: now() };
          await enqueueSave().catch((err) => logErr("save queued delivery", err));
          // 同样复查：落盘期间会话开始关闭或绑定切走，不能静默留在队列里。
          if (await revertChatQueue(key, queued.id, msg.messageId, targetScope, targetChatId)) return;
          logInfo("session.forward.queued", { messageId: msg.messageId, key: short(key), depth: queued.depth });
          if (isCurrentScope(targetScope)) {
            await safeSendText(targetChatId, write.note ?? "打断没有生效，已排队，本轮结束后发送。");
          }
          return;
        }
        const result = write.result;
        // ok、unknown 都留着 markSent：unknown 可能已经送达，等快照或兜底收尾；其余确定没开新轮次，撤销。
        if (!result.ok && result.reason !== "unknown") liveReplies.unmarkSent(targetScope);
        const outcome = recordDelivery(msg.messageId, result);
        logInfo("session.forward.result", { messageId: msg.messageId, key: short(key), outcome });
        await enqueueSave().catch((err) => logErr("save delivery", err));
        if (!isCurrentScope(targetScope)) return;
        if (!result.ok && result.reason === "not_found") {
          // 写操作 gone：这个会话已经不在，按绑定丢失处理。
          await safeSendText(targetChatId, "这个 Chat 会话已不在，消息未发送。");
          await loseBinding("这个 Chat 会话已不在", target);
          return;
        }
        await safeSendText(targetChatId, OUTCOME_TEXT[outcome]);
        return;
      }

      // 发送前核对终端还在不在：orcad 重启后句柄会失效，agent 退出后终端只剩 shell。
      let fresh: TerminalSummary | null = null;
      let verified = true;
      try {
        fresh = await verifyBound(targetScope);
      } catch (err) {
        logErr("verify terminal", err);
        verified = false;
      }
      if (!isCurrentScope(targetScope)) {
        await reject();
        if (!closed) await safeSendText(targetChatId, "切换中：此消息未发送，请切换后重发。");
        return;
      }
      if (!orca.isReady()) {
        await reject();
        await safeSendText(targetChatId, OUTCOME_TEXT.not_connected);
        return;
      }
      if (!verified) {
        await reject();
        await safeSendText(targetChatId, "核对终端状态失败，消息未发送，请稍后重试。");
        return;
      }
      if (!fresh) {
        await reject();
        await loseBinding("绑定的终端已不存在", target);
        return;
      }
      // 同一个 paneKey 可能换了新句柄：用最新那个发，别拿旧句柄去撞 not_found。
      const sendRef = await refreshHandle(targetScope, fresh);
      // 终端忙的时候，按用户选的行为处理：排队；直接发（steer）；或先发 Esc 再发（interrupt）。
      // 忙闲以本进程看到的快照和发送为准：那也是“轮次结束”能对上的依据。上一条还在发送中也算忙。
      const busy = liveReplies.isBusy(targetScope) || !claimedSend;
      const behavior = state.sendBehavior;
      // 另一条消息还在发送（包括它自己的 interrupt 等待）时，这条不再并发第二次打断，按忙进队列。
      const interrupting = busy && behavior === "interrupt" && claimedSend;
      let result: SendResult | null = null;
      let queueInstead = busy && (behavior === "queue" || (behavior === "interrupt" && !claimedSend));
      if (interrupting) {
        // 不用 CLI 的 --interrupt：它先写文本、回车，最后才写 Ctrl-C，会把新消息一起打断，
        // 还绕过 agent_prompt_blocked 检查。Esc 没送到也无妨：下面的核对通不过就不会发。
        let esc: SendResult;
        try {
          esc = await orca.sendKey(sendRef, "esc");
        } catch (err) {
          logErr(`interrupt ${short(key)}`, err);
          esc = { ok: false, reason: "unknown" };
        }
        if (!esc.ok) logInfo("session.interrupt.esc.failed", { key: short(key), reason: esc.reason });
        const outcome = await waitInterrupt(sendRef);
        if (!isCurrentScope(targetScope)) {
          await reject();
          if (!closed) await safeSendText(targetChatId, "切换中：此消息未发送，请切换后重发。");
          return;
        }
        if (outcome.kind === "gone") {
          // 终端不见了、或者 agent 已经退出：都不能当作打断成功，再发就会写进别的上下文。
          await reject();
          if (outcome.vanished) await loseBinding("绑定的终端已不存在", target);
          else await safeSendText(targetChatId, "agent 已退出，消息未发送。");
          return;
        }
        if (outcome.kind === "interrupted") {
          liveReplies.markSent(targetScope);
          try {
            result = await orca.send(sendRef, body);
          } catch (err) {
            logErr(`send to ${short(key)}`, err, [body]);
            result = { ok: false, reason: "unknown" };
          }
        } else {
          // 打断没生效：这时候把消息发进去只会被当成对当前轮次的追加，改成本轮结束后再发。
          queueInstead = true;
        }
      }
      if (queueInstead) {
        const queued = await enqueueMessage(key, body);
        if (!queued.ok) {
          await reject();
          await safeSendText(targetChatId, `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。`);
          return;
        }
        state.deliveries[msg.messageId] = { state: "accepted", at: now() };
        await enqueueSave().catch((err) => logErr("save queued delivery", err));
        logInfo("session.forward.queued", { messageId: msg.messageId, key: short(key), depth: queued.depth });
        if (isCurrentScope(targetScope)) {
          await safeSendText(targetChatId, interrupting
            ? "打断没有生效，已排队，本轮结束后发送。"
            : `已排队（第 ${queued.depth} 条），本轮结束后发送。发 /queue 可查看。`);
        }
        return;
      }
      if (result === null) {
        liveReplies.markSent(targetScope);
        try {
          result = await orca.send(sendRef, body);
        } catch (err) {
          logErr(`send to ${short(key)}`, err, [body]);
          result = { ok: false, reason: "unknown" };
        }
      }
      // ok、unknown 都留着 markSent：unknown 可能已经送达，等快照或兜底收尾；其余确定没开新轮次，撤销。
      if (!result.ok && result.reason !== "unknown") liveReplies.unmarkSent(targetScope);
      const outcome = recordDelivery(msg.messageId, result);
      logInfo("session.forward.result", { messageId: msg.messageId, key: short(key), outcome });
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save delivery", err);
      }
      if (!isCurrentScope(targetScope)) return;
      await safeSendText(targetChatId, OUTCOME_TEXT[outcome]);
    } finally {
      if (claimedSend) sending.delete(key);
    }
  }

  /** 这张卡是不是当前有效的选择卡：旧卡上的按钮一律拒绝。chatId 必须是绑定的那个聊天。 */
  function isCurrentPicker(messageId: string, revision: number, chatId: string): boolean {
    const binding = state.binding;
    return !switching && binding !== null && binding.pickerMessageId === messageId && binding.pickerRevision === revision && binding.chatId === chatId;
  }

  /** 开始一次切换。核对期间 live-replies 继续跟着原来的终端：切换失败时不用重新绑定，也就不会重开回复卡。 */
  function beginSwitch(): number {
    switching = true;
    generation = ++scopeGeneration;
    history = null;
    return generation;
  }

  /**
   * 可观测翻转必须是原子的：绑定与 switching 在同一同步块内一起变，
   * 落盘只影响崩溃恢复，不影响当前内存路由。
   * pickerMessageId 非空表示是从选择卡切过去的：这张卡就地改成“当前目标”，卡上其余按钮随 revision 作废。
   */
  function adoptTarget(chatId: string, target: Target, pickerMessageId: string | null, initialChat: ChatTurnView | null = null): void {
    const binding = state.binding;
    state.binding = {
      chatId: binding?.chatId ?? chatId,
      openId: ownerOpenId,
      target,
      bindingRevision: (binding?.bindingRevision ?? 0) + 1,
      pickerMessageId: pickerMessageId ?? binding?.pickerMessageId ?? null,
      pickerRevision: pickerMessageId ? (binding?.pickerRevision ?? 0) + 1 : binding?.pickerRevision ?? 0,
      pickerWorkspaceId: binding?.pickerWorkspaceId ?? null,
    };
    switching = false;
    // 切换时读到的完整视图（如果有）交给 live-replies 当基线，忙闲不再是未知。
    liveReplies.bind(currentScope(), initialChat ? { view: initialChat } : undefined);
  }

  function adoptTerminal(chatId: string, target: TerminalRef, summary: TerminalSummary, pickerMessageId: string | null): void {
    adoptTarget(chatId, { kind: "terminal", worktreeId: target.worktreeId, paneKey: summary.paneKey, handle: summary.handle ?? target.handle }, pickerMessageId);
  }

  /** 绑定已经翻转：落盘，然后把点的那张卡改成“当前目标”。卡片失败不回滚，只发文字确认。 */
  async function settleSwitch(cardMessageId: string, expectedGeneration: number, buildCard: (scope: BindingScope) => FeishuCard): Promise<void> {
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save binding", err);
    }
    if (closed || generation !== expectedGeneration) return;
    rememberNavigation(cardMessageId, state.binding?.chatId ?? "");
    const bound = currentScope();
    if (!bound) return;
    try {
      await paintSessionCard(nextCardEpoch(), cardMessageId, buildCard(bound), expectedGeneration);
    } catch (err) {
      logErr(`updateCard ${short(cardMessageId)}`, err);
      await safeSendText(state.binding?.chatId ?? "", "已切换到新目标，但卡片更新失败，下次打开选择卡即可看到最新状态。");
    }
  }

  /** 新开或启动的终端回来了：取一下摘要就切过去，并把选择卡改成“当前终端”。 */
  async function adoptCreatedTerminal(ref: TerminalRef, agent: string | null, pickerMessageId: string, expectedGeneration: number): Promise<void> {
    let summary: TerminalSummary | null = null;
    try {
      summary = await orca.getTerminalFresh(ref);
    } catch (err) {
      logErr("verify new terminal", err);
    }
    if (closed || generation !== expectedGeneration) return;
    // agent 行要等它自己报到才进快照；在那之前 terminal list 里它看着像普通终端。
    if (!summary) summary = startingSummary(ref, agent);
    // terminal list 里它的标题可能还没定下来（适配层记成 "shell"）：先拿 agent 的名字当标题。
    else if (agent && summary.agent === null) summary = { ...summary, agent, title: summary.title === "shell" ? agent : summary.title };
    adoptTerminal(state.binding?.chatId ?? "", ref, summary, pickerMessageId);
    await settleSwitch(pickerMessageId, expectedGeneration, (scope) => cards.current({ terminal: summary, workspace: workspaceOf(scope) }));
  }

  /**
   * 新开出来的 Chat 回来了：直接按返回的 sessionId 绑定，选择卡改成“当前 Chat”。
   * 空 Chat 在发出第一条消息之前不进快照（T0），所以这里不核对快照；之后的轮询也不会把它当成消失。
   */
  async function adoptLaunchedChat(target: Extract<Target, { kind: "chat" }>, agent: string, pickerMessageId: string, expectedGeneration: number): Promise<void> {
    const summary = chatSummaryOf(orca, target.sessionId) ?? startingChat(target, agent);
    adoptTarget(state.binding?.chatId ?? "", target, pickerMessageId);
    await settleSwitch(pickerMessageId, expectedGeneration, (scope) => cards.chatCurrent({
      chat: summary, workspace: workspaceOf(scope), availability: orca.chatAvailabilityCached(),
    }));
  }

  async function handleSelect(evt: IncomingCardAction, action: Extract<CardAction, { action: "select_terminal" }>): Promise<CardResponse> {
    const binding = state.binding;
    if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision || binding.chatId !== evt.chatId) {
      return toast("warning", "卡片已过期，请重新打开");
    }
    // 幂等：重复点击当前终端没有任何副作用。句柄换过了（终端重开）就继续走，去刷新句柄。
    const knownHandle = rowOf(action.paneKey)?.handle ?? terminalRefs.get(action.paneKey)?.handle ?? null;
    if (
      binding.target?.kind === "terminal" &&
      binding.target.paneKey === action.paneKey &&
      binding.target.worktreeId === action.worktreeId &&
      (knownHandle === null || knownHandle === binding.target.handle)
    ) {
      return toast("info", "已是当前终端，无需切换");
    }
    if (switching) return toast("loading", "正在切换，请稍候");
    if (closed) return toast("error", "服务已关闭");
    if (!orca.isReady()) return toast("error", "Orca 未连接，无法核对终端");
    // 核对期间 live-replies 继续跟着原来的终端：切换失败时不用重新绑定，也就不会重开一张回复卡。
    switching = true;
    generation = ++scopeGeneration;
    history = null;
    const expectedGeneration = generation;
    const prevChatId = binding.chatId;
    runBackground(
      (async () => {
        let summary: TerminalSummary | null = null;
        try {
          // 第二层卡上见过的终端不必再列一次；句柄可能已经变了，所以一律用 getTerminalFresh 核对。
          const cached = terminalRefs.get(action.paneKey);
          let ref = cached && cached.worktreeId === action.worktreeId ? cached : null;
          if (!ref) {
            const listed = (await orca.listTerminals(action.worktreeId)).find((t) => t.paneKey === action.paneKey);
            if (listed?.handle) ref = { worktreeId: action.worktreeId, paneKey: listed.paneKey, handle: listed.handle };
          }
          if (ref) summary = await orca.getTerminalFresh(ref);
        } catch (err) {
          logErr(`verify ${short(action.paneKey)}`, err);
        }
        if (closed || generation !== expectedGeneration) return;
        const connected = orca.isReady();
        if (!summary?.handle) {
          switching = false;
          await safeSendText(prevChatId, !connected
            ? "未切换：Orca 未连接，保留原绑定。"
            : summary ? "未切换：目标终端还在启动，请稍后再试，保留原绑定。" : "未切换：目标终端不存在，保留原绑定。");
          return;
        }
        adoptTerminal(prevChatId, { worktreeId: action.worktreeId, paneKey: summary.paneKey, handle: summary.handle }, summary, evt.messageId);
        await settleSwitch(evt.messageId, expectedGeneration, (scope) => cards.current({ terminal: summary, workspace: workspaceOf(scope) }));
      })(),
      "select_terminal",
    );
    return toast("loading", "正在切换终端…");
  }

  /**
   * 这个 Chat 还在不在：快照里有这一行就够了；不在快照里也不当成消失（刚建还没用过、隐藏都会这样），
   * 可用时再读一次回合核对。读到了回合就把完整视图一并返回，交给 live-replies 当绑定基线。
   */
  async function chatStillThere(target: Extract<Target, { kind: "chat" }>): Promise<{ summary: ChatSummary; view: ChatTurnView | null } | null> {
    const summary = chatSummaryOf(orca, target.sessionId);
    if (summary || orca.chatAvailabilityCached() !== "available") return summary ? { summary, view: null } : null;
    try {
      const view = await orca.readChatTurn(target.sessionId);
      return view === null ? null : { summary: startingChat(target, null, view.working ? "working" : "done"), view };
    } catch (err) {
      logErr(`verify chat ${short(target.sessionId)}`, err);
      return null;
    }
  }

  /** 核对一个 Chat 还在就把绑定切过去，并把点的那张卡改成“当前 Chat”。核对要走 RPC，放在后台跑。 */
  async function switchToChat(chatId: string, worktreeId: string, sessionId: string, cardMessageId: string, expectedGeneration: number): Promise<void> {
    const target: Target = { kind: "chat", worktreeId, sessionId };
    const found = await chatStillThere(target);
    if (closed || generation !== expectedGeneration) return;
    if (!found) {
      switching = false;
      await safeSendText(chatId, !orca.isReady()
        ? "未切换：Orca 未连接，保留原绑定。"
        : orca.chatAvailabilityCached() === "available"
          ? "未切换：找不到这个 Chat 会话，保留原绑定。"
          : "未切换：Chat 接口不可用，核对不了这个会话，保留原绑定。");
      return;
    }
    adoptTarget(chatId, target, cardMessageId, found.view);
    await settleSwitch(cardMessageId, expectedGeneration, (scope) => cards.chatCurrent({
      chat: found.summary, workspace: workspaceOf(scope), availability: orca.chatAvailabilityCached(),
    }));
  }

  /** 第二层选择卡上选中一个 Chat：核对它还在，就切过去。 */
  async function handleSelectChat(evt: IncomingCardAction, action: Extract<CardAction, { action: "select_chat" }>): Promise<CardResponse> {
    const binding = state.binding;
    if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision || binding.chatId !== evt.chatId) {
      return toast("warning", "卡片已过期，请重新打开");
    }
    if (binding.target?.kind === "chat" && binding.target.sessionId === action.sessionId && binding.target.worktreeId === action.worktreeId) {
      return toast("info", "已是当前会话，无需切换");
    }
    if (switching) return toast("loading", "正在切换，请稍候");
    if (closed) return toast("error", "服务已关闭");
    if (!orca.isReady()) return toast("error", "Orca 未连接，无法核对会话");
    // 核对期间 live-replies 继续跟着原来的目标：切换失败时不用重新绑定，也就不会重开回复卡。
    const expectedGeneration = beginSwitch();
    runBackground(switchToChat(binding.chatId, action.worktreeId, action.sessionId, evt.messageId, expectedGeneration), "select_chat");
    return toast("loading", "正在切换会话…");
  }

  /**
   * 未绑定 Chat 短卡上的“切到这个会话”：会话还在就切过去，这张卡改成“当前 Chat”。
   * 与“切到这个终端”一致：只能由绑定所在的那个聊天点，核对在后台，回调立刻回“正在切换”。
   */
  async function handleSwitchChat(evt: IncomingCardAction, action: Extract<CardAction, { action: "switch_chat" }>): Promise<CardResponse> {
    if (closed) return toast("error", "服务已关闭");
    if (switching) return toast("loading", "正在切换，请稍候");
    if (state.binding === null || state.binding.chatId !== evt.chatId) return toast("error", "无操作权限");
    if (!orca.isReady()) return toast("error", "Orca 未连接，无法核对会话");
    const bound = state.binding.target;
    if (bound?.kind === "chat" && bound.sessionId === action.sessionId && bound.worktreeId === action.worktreeId) {
      return toast("info", "已是当前会话，无需切换");
    }
    const expectedGeneration = beginSwitch();
    runBackground(switchToChat(state.binding.chatId, action.worktreeId, action.sessionId, evt.messageId, expectedGeneration), "switch_chat");
    return toast("loading", "正在切换会话…");
  }

  /** 第二层选择卡上的“新开终端”：开一个普通终端并自动切过去。 */
  async function handleNewTerminal(evt: IncomingCardAction, action: Extract<CardAction, { action: "new_terminal" }>): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    if (!isCurrentPicker(evt.messageId, action.pickerRevision, evt.chatId)) return toast("warning", "卡片已过期，请重新打开");
    if (!orca.isReady()) return toast("error", "Orca 未连接，开不了终端");
    const chatId = state.binding!.chatId;
    const expectedGeneration = beginSwitch();
    runBackground(
      (async () => {
        let ref: TerminalRef | null = null;
        try {
          ref = await orca.createTerminal(action.worktreeId);
        } catch (err) {
          logErr("createTerminal", err);
        }
        if (closed || generation !== expectedGeneration) return;
        if (!ref) {
          switching = false;
          await safeSendText(chatId, "没能新开终端，请稍后再试。");
          return;
        }
        await adoptCreatedTerminal(ref, null, evt.messageId, expectedGeneration);
      })(),
      "new_terminal",
    );
    return toast("loading", "正在新开终端…");
  }

  /** 第二层选择卡上的“启动 agent”：先把这张卡换成 agent CLI 的列表。 */
  async function handleLaunchAgent(evt: IncomingCardAction, action: Extract<CardAction, { action: "launch_agent" }>): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    if (!isCurrentPicker(evt.messageId, action.pickerRevision, evt.chatId)) return toast("warning", "卡片已过期，请重新打开");
    if (!orca.isReady()) return toast("error", "Orca 未连接，启动不了 agent");
    const chatId = state.binding!.chatId;
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    runBackground(
      (async () => {
        let agents: Array<{ id: string; name: string }>;
        try {
          agents = await orca.listInstalledAgents();
        } catch (err) {
          logErr("listInstalledAgents", err);
          await safeSendText(chatId, "读不到已安装的 agent CLI，请稍后再试。");
          return;
        }
        const workspace = orca.listWorkspaces().find((w) => w.id === action.worktreeId);
        if (closed || generation !== expectedGeneration) return;
        if (!workspace) {
          await safeSendText(chatId, "这个 workspace 已不可用，请重新打开选择卡。");
          return;
        }
        try {
          await paintSessionCard(cardEpoch, evt.messageId, cards.agentPicker({ workspace, agents, pickerRevision: action.pickerRevision }), expectedGeneration);
        } catch (err) {
          logErr(`updateCard ${short(evt.messageId)}`, err);
          await safeSendText(chatId, "没能打开 agent 列表：卡片更新失败");
        }
      })(),
      "launch_agent",
    );
    return toast("loading", "正在读取已安装的 agent…");
  }

  /** 在 agent CLI 列表上点了一个：先问用哪种形态，这张卡换成“终端 / Chat”。这时还没有启动任何东西。 */
  async function handlePickAgentKind(evt: IncomingCardAction, action: Extract<CardAction, { action: "pick_agent_kind" }>): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    if (!isCurrentPicker(evt.messageId, action.pickerRevision, evt.chatId)) return toast("warning", "卡片已过期，请重新打开");
    if (!orca.isReady()) return toast("error", "Orca 未连接，启动不了 agent");
    const chatId = state.binding!.chatId;
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    runBackground(
      (async () => {
        const workspace = orca.listWorkspaces().find((w) => w.id === action.worktreeId);
        if (closed || generation !== expectedGeneration) return;
        if (!workspace) {
          await safeSendText(chatId, "这个 workspace 已不可用，请重新打开选择卡。");
          return;
        }
        try {
          await paintSessionCard(cardEpoch, evt.messageId, cards.surfacePicker({ workspace, agent: action.agent, pickerRevision: action.pickerRevision }), expectedGeneration);
        } catch (err) {
          logErr(`updateCard ${short(evt.messageId)}`, err);
          await safeSendText(chatId, "没能打开形态选择：卡片更新失败");
        }
      })(),
      "pick_agent_kind",
    );
    return toast("loading", "正在打开…");
  }

  /**
   * 形态卡上点了“终端”或“Chat”：启动它并自动切过去。
   * Chat 开不出来（agent 不支持）时只提示选终端，不自动改开终端；形态卡留着，可以接着点“终端”。
   */
  async function handlePickSurface(evt: IncomingCardAction, action: Extract<CardAction, { action: "pick_surface" }>): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    if (!isCurrentPicker(evt.messageId, action.pickerRevision, evt.chatId)) return toast("warning", "卡片已过期，请重新打开");
    if (!orca.isReady()) return toast("error", "Orca 未连接，启动不了 agent");
    const chatId = state.binding!.chatId;
    const expectedGeneration = beginSwitch();
    runBackground(
      (async () => {
        if (action.surface === "chat") {
          let launched: Awaited<ReturnType<OrcaPort["launchChat"]>>;
          try {
            launched = await orca.launchChat(action.worktreeId, action.agent);
          } catch (err) {
            logErr("launchChat", err);
            launched = { ok: false, reason: "failed", detail: "agent launch 没有返回" };
          }
          if (closed || generation !== expectedGeneration) return;
          if (!launched.ok) {
            switching = false;
            await safeSendText(chatId, launched.reason === "unsupported"
              ? "这个 agent 不支持 Chat，请选终端。"
              : `没能把 ${action.agent} 开成 Chat（${detailLine(launched.detail)}），请稍后再试。`);
            return;
          }
          await adoptLaunchedChat(launched.target, action.agent, evt.messageId, expectedGeneration);
          return;
        }
        let ref: TerminalRef | null = null;
        try {
          ref = await orca.launchAgent(action.worktreeId, action.agent);
        } catch (err) {
          logErr("launchAgent", err);
        }
        if (closed || generation !== expectedGeneration) return;
        if (!ref) {
          switching = false;
          await safeSendText(chatId, `没能启动 ${action.agent}，请稍后再试。`);
          return;
        }
        await adoptCreatedTerminal(ref, action.agent, evt.messageId, expectedGeneration);
      })(),
      "pick_surface",
    );
    return toast("loading", `正在启动 ${action.agent}…`);
  }

  /**
   * 未绑定终端短卡上的“切到这个终端”：终端还在就切过去，这张卡改成“当前终端”。
   * 核对要走一次 CLI，可能比 3 秒的卡片回调还慢，所以放后台；回调立刻回“正在切换”，
   * 结果让这张卡自己更新，或者发一条文字说明。
   */
  async function handleSwitchTerminal(evt: IncomingCardAction, action: Extract<CardAction, { action: "switch_terminal" }>): Promise<CardResponse> {
    if (closed) return toast("error", "服务已关闭");
    if (switching) return toast("loading", "正在切换，请稍候");
    // 只能由绑定所在的那个聊天点：转发出去的短卡在群聊里被点，不能把绑定写进群聊。
    if (state.binding === null || state.binding.chatId !== evt.chatId) return toast("error", "无操作权限");
    if (!orca.isReady()) return toast("error", "Orca 未连接，无法核对终端");
    const bound = state.binding.target;
    // 已是当前终端（句柄也没换）才直接回绝；句柄换了要继续走，用新句柄刷新绑定。
    if (bound?.kind === "terminal" && bound.paneKey === action.paneKey && bound.worktreeId === action.worktreeId && (rowOf(action.paneKey)?.handle ?? bound.handle) === bound.handle) {
      return toast("info", "已是当前终端，无需切换");
    }
    const chatId = state.binding.chatId;
    const expectedGeneration = beginSwitch();
    runBackground(
      (async () => {
        let summary: TerminalSummary | null = null;
        try {
          summary = await orca.getTerminalFresh({ worktreeId: action.worktreeId, paneKey: action.paneKey, handle: "" });
        } catch (err) {
          logErr(`verify ${short(action.paneKey)}`, err);
        }
        if (closed || generation !== expectedGeneration) return;
        if (!summary?.handle) {
          switching = false;
          await safeSendText(chatId, orca.isReady() ? "未切换：这个终端已经不在了。" : "未切换：Orca 未连接，保留原绑定。");
          return;
        }
        adoptTerminal(chatId, { worktreeId: action.worktreeId, paneKey: summary.paneKey, handle: summary.handle }, summary, null);
        await settleSwitch(evt.messageId, expectedGeneration, (scope) => cards.current({ terminal: summary, workspace: workspaceOf(scope) }));
      })(),
      "switch_terminal",
    );
    return toast("loading", "正在切换终端…");
  }

  /**
   * /close：关闭当前绑定的终端或 Chat。关的是用户自己选的，不做二次确认。
   * bound 是受理 /close 时定下的目标：consume() 期间可能已经切走，不能再读当前绑定。
   */
  async function handleClose(chatId: string, bound: Target | null = state.binding?.target ?? null): Promise<void> {
    const target = bound;
    if (!target) {
      await safeSendText(chatId, "当前未绑定终端，没有可关闭的终端。");
      return;
    }
    if (target.kind === "chat") {
      await handleCloseChat(chatId, target);
      return;
    }
    const ref: TerminalRef = { worktreeId: target.worktreeId, paneKey: target.paneKey, handle: target.handle };
    if (switching) {
      await safeSendText(chatId, "切换中，请稍后再关闭。");
      return;
    }
    if (!orca.isReady()) {
      await safeSendText(chatId, "Orca 未连接，关不了终端。");
      return;
    }
    let result: Awaited<ReturnType<OrcaPort["closeTerminal"]>>;
    try {
      result = await orca.closeTerminal(ref.handle);
    } catch (err) {
      logErr("closeTerminal", err);
      result = { ok: false, reason: "failed", detail: "terminal close 没有返回" };
    }
    if (result.ok) {
      await closeBoundOrReport(chatId, target, "已关闭当前终端");
      return;
    }
    if (result.reason === "not_found") {
      await closeBoundOrReport(chatId, target, "要关闭的终端已经不存在");
      return;
    }
    await safeSendText(chatId, result.reason === "still_running"
      ? `关闭请求已经发出，但 Orca 报告进程仍在运行（${detailLine(result.detail)}）。绑定保留，可以稍后再发 /close。`
      : `没能关闭这个终端（${detailLine(result.detail)}）。绑定保留。`);
  }

  /**
   * /close 对 Chat：走 RPC。
   * T0：对已关闭的会话再 send 会把它重新拉起来，所以关闭成功后先解绑（连同队列），之后不会再往它发任何东西。
   */
  async function handleCloseChat(chatId: string, target: Extract<Target, { kind: "chat" }>): Promise<void> {
    if (switching) {
      await safeSendText(chatId, "切换中，请稍后再关闭。");
      return;
    }
    const availability = orca.chatAvailabilityCached();
    if (availability !== "available") {
      await safeSendText(chatId, `没能关闭这个 Chat：${CHAT_UNAVAILABLE_TEXT[availability]}。绑定保留。`);
      return;
    }
    const key = targetKey(target);
    // 有消息正在发送时不关：它可能落在关闭之后，把会话重新拉起来。关闭期间也占住发送位，队列不会出队。
    // 发往它的直发、steer、interrupt 由 closingChats 拦下（见 routeText）。
    if (sending.has(key)) {
      await safeSendText(chatId, "这个 Chat 还有一条消息没发完，请稍后再发 /close。");
      return;
    }
    sending.add(key);
    try {
      let result: ChatResult;
      try {
        // 与直发、出队共用按会话的锁：不会和其它写操作/concurrent close 交错。
        result = await serializeChatWrite(target.sessionId, () => orca.closeChat(target.sessionId));
      } catch (err) {
        logErr("closeChat", err);
        result = { ok: false, reason: "unknown", detail: "closeChat 没有返回" };
      }
      if (result.ok) {
        await closeBoundOrReport(chatId, target, "已关闭当前 Chat");
        return;
      }
      // 会话本来就不在了：和终端的 not_found 一样，按已关闭处理。
      if (result.reason === "gone") {
        await closeBoundOrReport(chatId, target, "要关闭的 Chat 已经不存在");
        return;
      }
      if (result.reason === "incompatible" || result.reason === "not_connected") {
        await safeSendText(chatId, `没能关闭这个 Chat：${CHAT_UNAVAILABLE_TEXT[result.reason === "incompatible" ? "incompatible" : "unreachable"]}。绑定保留。`);
        return;
      }
      await safeSendText(chatId, `没能关闭这个 Chat（${detailLine(result.detail ?? result.reason)}）。绑定保留。`);
    } finally {
      sending.delete(key);
    }
  }

  /**
   * 关掉的那个目标就是当前绑定时走正常的解绑；关闭期间已经切到别的目标时只处理那个目标的队列、
   * 报一句结果，不动现在这个绑定。
   */
  async function closeBoundOrReport(chatId: string, target: Target, cause: string): Promise<void> {
    const bound = state.binding?.target;
    if (bound && targetKey(bound) === targetKey(target)) {
      await loseBinding(cause, target);
      return;
    }
    await dropQueue(targetKey(target), target.kind === "terminal" ? "终端已关闭" : "Chat 已关闭");
    await safeSendText(chatId, `${cause}；当前已绑定别的目标，没有改动它。`);
  }

  /** /new <名字>：在当前绑定终端所在 workspace 的项目下新建 workspace。 */
  async function handleNewWorkspace(chatId: string, name: string): Promise<void> {
    const usage = "用法：/new <名字>（在当前绑定终端所在的项目下新建 workspace）";
    const target = state.binding?.target;
    if (!target) {
      await safeSendText(chatId, `当前未绑定终端，不知道在哪个项目下新建。${usage}`);
      return;
    }
    if (!name) {
      await safeSendText(chatId, usage);
      return;
    }
    if (!orca.isReady()) {
      await safeSendText(chatId, "Orca 未连接，建不了 workspace。");
      return;
    }
    const repoId = orca.listWorkspaces().find((w) => w.id === target.worktreeId)?.repoId;
    if (!repoId) {
      await safeSendText(chatId, "找不到当前绑定终端所在的 workspace，没能新建。");
      return;
    }
    let result: Awaited<ReturnType<OrcaPort["createWorkspace"]>>;
    try {
      result = await orca.createWorkspace(repoId, name);
    } catch (err) {
      logErr("createWorkspace", err);
      result = { ok: false, detail: "worktree create 没有返回" };
    }
    if (result.ok) {
      await safeSendText(chatId, `已创建 workspace「${name}」。发 /sessions 刷新后就能选它。`);
      return;
    }
    await safeSendText(chatId, result.detail.includes("Setup decision required")
      ? "这个项目要求先决定是否运行 setup，命令行建不了。请到 Orca 桌面端创建这个 workspace。"
      : `没能创建 workspace（${detailLine(result.detail)}）。`);
  }

  async function handlePickerRefresh(evt: IncomingCardAction, rev: number, page: number): Promise<CardResponse> {
    if (switching) return toast("loading", "正在切换，请稍候");
    const binding = state.binding;
    if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== rev) {
      return toast("warning", "卡片已过期，请重新打开");
    }
    // 列表查询和卡片更新都是网络调用。卡片回调必须在 3 秒内返回，
    // 所以这里只做同步校验，耗时工作放后台。
    const chatId = binding.chatId;
    const pickerRevision = binding.pickerRevision;
    const currentPaneKey = binding.target?.kind === "terminal" ? binding.target.paneKey : null;
    const currentChatSessionId = binding.target?.kind === "chat" ? binding.target.sessionId : null;
    const expectedGeneration = generation;
    const cardEpoch = nextCardEpoch();
    runBackground(
      (async () => {
        const connected = orca.isReady();
        // 刷新留在用户当前那一层：在终端列表里点刷新不该被弹回 workspace 列表。
        const openWorkspaceId = state.binding?.pickerWorkspaceId ?? null;
        let open: { workspace: WorkspaceSummary; terminals: TerminalSummary[] } | null = null;
        if (connected && openWorkspaceId) {
          const workspace = orca.listWorkspaces().find((w) => w.id === openWorkspaceId);
          if (workspace) {
            try {
              open = { workspace, terminals: await orca.listTerminals(openWorkspaceId) };
            } catch (err) {
              logErr("listTerminals", err);
            }
          }
        }
        if (closed || generation !== expectedGeneration) return;
        try {
          if (open) {
            const openWorktreeId = open.workspace.id;
            terminalRefs = new Map(open.terminals.flatMap((t) => (t.handle ? [[t.paneKey, { worktreeId: openWorktreeId, paneKey: t.paneKey, handle: t.handle }] as const] : [])));
            await paintSessionCard(cardEpoch, evt.messageId, cards.sessionPicker({
              workspace: open.workspace, terminals: open.terminals, chats: open.workspace.chats,
              pickerRevision, currentPaneKey, currentChatSessionId, connected, truncated: orca.truncated(),
            }), expectedGeneration);
          } else {
            await paintSessionCard(cardEpoch, evt.messageId, cards.workspacePicker({
              workspaces: connected ? orca.listWorkspaces() : [],
              page,
              pickerRevision,
              currentWorktreeId: state.binding?.target?.worktreeId ?? null,
              connected,
              truncated: orca.truncated(),
            }), expectedGeneration);
          }
        } catch (err) {
          logErr(`updateCard ${short(evt.messageId)}`, err);
          await safeSendText(chatId, "刷新失败：卡片更新失败");
        }
      })(),
      "refresh_picker",
    );
    return toast("loading", "正在刷新…");
  }

  /** 需要处理卡上的按键。发键之前重新核对终端，旧卡上的按键不能落到新的提示或 shell 里。 */
  async function sendKey(evt: IncomingCardAction, action: Extract<CardAction, { action: "send_key" }>): Promise<CardResponse> {
    const binding = state.binding;
    if (binding?.target?.kind !== "terminal" || binding.target.paneKey !== action.paneKey || evt.chatId !== binding.chatId) {
      return toast("info", "这个终端已不是当前绑定，未发送");
    }
    if (closed || switching) return toast("warning", "正在切换终端，请稍后再按");
    if (!orca.isReady()) return toast("error", OUTCOME_TEXT.not_connected);
    const paneKey = action.paneKey;
    // 串行：连着按两次，第二个键要等第一个键发出去再核对，顺序也不能乱。
    const response = keyWrite.then(async (): Promise<CardResponse> => {
      // 排队等待期间绑定可能已经切走、进程可能已经关闭：真正写键之前再确认一次。
      const current = state.binding;
      if (closed || switching) return toast("warning", "正在切换终端，请稍后再按");
      if (current?.target?.kind !== "terminal" || current.target.paneKey !== paneKey || current.chatId !== evt.chatId) {
        return toast("info", "这个终端已不是当前绑定，未发送");
      }
      const scope: BindingScope = { generation, target: current.target, chatId: current.chatId };
      let fresh: TerminalSummary | null;
      try {
        fresh = await verifyBound(scope);
      } catch (err) {
        logErr("verify before key", err);
        return toast("error", "终端状态核对失败，按键未发送，请再按一次");
      }
      if (!orca.isReady()) return toast("error", "Orca 未连接，按键未发送");
      // 核对之后绑定可能已经切走、进程可能已经关闭：写键之前再确认一次（连续按键的第二下最可能撞上）。
      const latest = state.binding;
      if (closed || switching) return toast("warning", "正在切换终端，请稍后再按");
      if (latest?.target?.kind !== "terminal" || latest.target.paneKey !== paneKey || latest.chatId !== evt.chatId) {
        return toast("info", "这个终端已不是当前绑定，未发送");
      }
      if (!fresh || !isPromptState(fresh.state) || fresh.stateStartedAt !== action.stateStartedAt) {
        return toast("warning", "提示已变化，请看最新的卡");
      }
      // 同一个 paneKey 换了新句柄时用最新的那个。
      let result: SendResult;
      try {
        const { worktreeId, paneKey: latestPane, handle } = latest.target;
        result = await orca.sendKey({ worktreeId, paneKey: latestPane, handle }, action.key);
      } catch (err) {
        logErr("sendKey", err);
        result = { ok: false, reason: "unknown" };
      }
      if (result.ok) return toast("success", "已发送");
      if (result.reason === "unknown") return toast("warning", "按键结果不确定，请看终端");
      if (result.reason === "not_found") return toast("error", "终端已不存在，按键未发送");
      if (result.reason === "not_connected") return toast("error", "Orca 未连接，按键未发送");
      return toast("warning", "Orca 拒绝了这次按键");
    });
    keyWrite = response.then(() => undefined, () => undefined);
    return response;
  }

  async function handleCardAction(evt: IncomingCardAction): Promise<CardResponse> {
    if (closed) return toast("error", "服务已关闭");
    const action = evt.action;
    switch (action.action) {
      case "navigate": {
        const card = navigationCards.get(evt.messageId);
        if (!card || card.generation !== generation || card.chatId !== evt.chatId || switching) return toast("warning", "卡片已过期，请重新打开 /help");
        runBackground(navigate(evt.chatId, action.destination), "navigate");
        return toast("loading", "正在打开…");
      }
      case "history_page":
        runBackground(sendHistory(evt.chatId, !action.latest, { ...action, messageId: evt.messageId }), "history_page");
        return toast("loading", "正在读取历史…");
      case "select_workspace": {
        const binding = state.binding;
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision || binding.chatId !== evt.chatId) {
          return toast("warning", "卡片已过期，请重新打开");
        }
        runBackground(sendSessionPicker(evt.chatId, action.workspaceId, evt.messageId, action.pickerRevision), "select_workspace");
        return toast("loading", "正在打开…");
      }
      case "back_workspaces": {
        const binding = state.binding;
        if (!binding || binding.pickerMessageId !== evt.messageId || binding.pickerRevision !== action.pickerRevision || binding.chatId !== evt.chatId) {
          return toast("warning", "卡片已过期，请重新打开");
        }
        runBackground(sendPicker(evt.chatId), "back_workspaces");
        return toast("loading", "正在返回…");
      }
      case "select_terminal":
        return handleSelect(evt, action);
      case "select_chat":
        return handleSelectChat(evt, action);
      case "switch_chat":
        return handleSwitchChat(evt, action);
      case "new_terminal":
        return handleNewTerminal(evt, action);
      case "launch_agent":
        return handleLaunchAgent(evt, action);
      case "pick_agent_kind":
        return handlePickAgentKind(evt, action);
      case "pick_surface":
        return handlePickSurface(evt, action);
      case "switch_terminal":
        return handleSwitchTerminal(evt, action);
      case "chat_option": {
        const scope = currentScope();
        if (!scope || scope.target.kind !== "chat" || scope.chatId !== evt.chatId) return toast("info", "这个会话已不是当前绑定");
        return liveReplies.respondChatRequest(scope, action.t);
      }
      case "chat_cancel": {
        const scope = currentScope();
        if (!scope || scope.target.kind !== "chat" || scope.chatId !== evt.chatId) return toast("info", "这个会话已不是当前绑定");
        return liveReplies.respondChatCancel(scope, action.t);
      }
      case "send_key": {
        // 一收到点击就给这张卡的按钮换 value：SDK 按 value 去重，不换的话同一个键只能按一次。
        const scope = currentScope();
        if (scope?.target.kind === "terminal" && scope.target.paneKey === action.paneKey) liveReplies.rotateKeys(scope);
        const response = await sendKey(evt, action);
        if (response.toast.type === "success") {
          // 发完键重读画面，把卡片更新成新的 seq 和新画面；这要读一次终端、写一次飞书，
          // 可能超过 3 秒，channel 的 2.5 秒竞速到点就先回 loading，写卡在后台完成。
          const after = currentScope();
          if (after?.target.kind === "terminal" && after.target.paneKey === action.paneKey) await liveReplies.refreshAttention(after);
        }
        return response;
      }
      case "shell_confirm":
        return handleShellConfirm(evt, action.id, true);
      case "shell_cancel":
        return handleShellConfirm(evt, action.id, false);
      case "refresh_agents":
        return handlePickerRefresh(evt, action.pickerRevision, 0);
      case "page_agents":
        return handlePickerRefresh(evt, action.pickerRevision, action.page);
    }
  }

  async function markNotified(key: string): Promise<boolean> {
    if (closed) return false;
    if (state.notified.some((n) => n.key === key)) return false;
    state.notified.push({ key, at: now() });
    trimInMemory();
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save notified", err);
    }
    return true;
  }

  /** 上次退出时可能已经发出的消息：不重发，告诉用户去终端核对，然后丢弃记录。 */
  async function reportLeftoverInFlight(): Promise<void> {
    const leftover = Object.entries(state.inFlight);
    if (leftover.length === 0) return;
    state.inFlight = {};
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save in-flight clear", err);
    }
    const chatId = state.binding?.chatId;
    if (!chatId) return;
    for (const [, msg] of leftover) {
      await safeSendText(chatId, `上次退出时「${head(msg.text)}」可能已经发出，没有重发，请到对应的终端或 Orca 里核对。`);
    }
  }

  async function startup(): Promise<void> {
    if (startupState !== "pending" || closed || !orca.isReady()) return;
    startupState = "running";
    const binding = state.binding;
    const startGeneration = generation;
    // 绑定的是 Chat 时，在任何 await 之前先按“忙闲未知”绑定：核对读到视图之前，
    // 手发消息和出队都按未知进队列，不会被当成空闲发进一个可能正在跑的回合。
    if (binding?.target?.kind === "chat") liveReplies.bind(currentScope());
    /** 启动核对读到的 Chat 回合视图：交给 live-replies 当绑定基线；没读到（接口不可用）时为 null。 */
    let chatInitial: ChatTurnView | null = null;
    try {
      if (binding?.target) {
        const target = binding.target;
        const scope: BindingScope = { generation, target, chatId: binding.chatId };
        if (target.kind === "chat") {
          // Chat：先探一次接口。可用就按 RPC 核对，记录不在才解绑（行消失不算，隐藏和刚建都会这样）；
          // 不可用就保留绑定，告诉用户现在只读。
          let availability: ChatAvailability;
          try {
            availability = await orca.chatAvailability();
          } catch (err) {
            logErr("probe chat binding", err);
            startupState = "pending";
            return;
          }
          if (closed) return;
          if (availability !== "available") {
            await safeSendText(binding.chatId, `上次绑定的 Chat 现在只读：${CHAT_UNAVAILABLE_TEXT[availability]}。仍可以选中它、看 /history；发消息、审批、取消、关闭现在都用不了。`);
          } else {
            let view: ChatTurnView | null = null;
            let verified = true;
            try {
              view = await orca.readChatTurn(target.sessionId);
            } catch (err) {
              logErr("verify chat binding", err);
              verified = false;
            }
            if (closed) return;
            if (!verified) {
              startupState = "pending";
              return;
            }
            if (view === null) await loseBinding("上次绑定的 Chat 会话已不在", target);
            else chatInitial = view;
          }
        } else {
          let fresh: TerminalSummary | null = null;
          let verified = true;
          try {
            fresh = await verifyBound(scope);
          } catch (err) {
            logErr("verify binding", err);
            verified = false;
          }
          if (closed) return;
          if (!orca.isReady()) {
            // 这一次轮询没成，核对结果不算数：下一次轮询再试。
            startupState = "pending";
            return;
          }
          if (!verified) {
            // 核对不出结果：不能当成终端还在（也不能当成不在），下一次轮询再试。
            startupState = "pending";
            return;
          }
          if (!fresh) await loseBinding("上次绑定的终端已不在（Orca 可能重启过）", target);
        }
      }
      await reportLeftoverInFlight();
    } catch (err) {
      logErr("startup", err);
      startupState = "pending";
      return;
    }
    startupState = "done";
    // 核对期间用户可能切到了别的目标：迟到的结果不能装到新绑定上（代次变了就丢弃，
    // live-replies 已经由那次切换绑到了新目标）。
    if (generation !== startGeneration) return;
    const scope = currentScope();
    if (!scope) return;
    liveReplies.bind(scope, chatInitial ? { view: chatInitial } : undefined);
    // 上次进程留下的队列：只在绑定目标确认空闲时推进一次；忙的、忙闲还未知的（接口不可用）
    // 都等轮次收尾或之后每个成功轮询的 pumpQueue。
    if (!liveReplies.isBusy(scope)) {
      flushQueue(scopeKey(scope));
    }
  }

  async function close(): Promise<void> {
    closed = true;
    stopShellPoller();
    liveReplies.close();
    generation = ++scopeGeneration;
    history = null;
    navigationCards.clear();
    // 还在等下一个轮询周期的核对（例如 interrupt 之后）：立刻结束，不能永远挂起。
    for (const finish of [...pollWaiters]) finish();
    await saveChain;
    await Promise.allSettled([...pending]);
    await saveChain;
  }

  const controller: SessionController = {
    liveReplies,
    startup,
    handleText,
    handleCardAction,
    pumpQueue,
    currentScope,
    boundTargetKey: () => state.binding?.target ? targetKey(state.binding.target) : null,
    boundChatId: () => state.binding?.chatId ?? null,
    markNotified,
    close,
  };
  // 上次进程留下的任务：可能已经跑完（补发结果），也可能还在跑（继续跟进）。
  ensureShellPoller();
  return controller;
}
