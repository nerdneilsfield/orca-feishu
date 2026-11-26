import type {
  AgentState,
  CardBuilders,
  ChatRequest,
  ChatTurnView,
  FeishuCard,
  ReplyView,
  TargetSummary,
  TerminalSummary,
} from "./contracts.js";
import { PHASE } from "./contracts.js";
import { excerpt } from "./history.js";
import type { AttentionCard, RequestCard, TurnCard } from "./state.js";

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

// ───────── 回复卡内容 ─────────

/** 回复卡与最终正文的长度上限。 */
export const FINAL_TEXT_LIMIT = 12_000;
/** 读一次终端画面取多少行。 */
export const SCREEN_LINES = 20;
/** 两次写回复卡之间的最小间隔（节流）。 */
export const WRITE_INTERVAL_MS = 1_000;

function phaseOf(row: TerminalSummary): string {
  if (isPromptState(row.state)) return PHASE.WAITING;
  return row.tool ? PHASE.TOOL : PHASE.WORKING;
}

/** 终端轮次开始时的回复卡内容。 */
export function terminalTurnView(row: TerminalSummary, startedAt: number, now: number): ReplyView {
  return {
    title: row.title,
    phase: phaseOf(row),
    updatedAt: now,
    startedAt,
    text: "",
    incomplete: false,
    tool: row.tool,
    screen: null,
  };
}

/** 终端轮次进行中的内容刷新（同一轮：阶段与工具变了，正文来自画面）。 */
export function terminalProgressView(turn: TurnCard, row: TerminalSummary, screen: string[] | null, now: number): ReplyView {
  return { ...turn.view, phase: phaseOf(row), tool: row.tool, screen, updatedAt: now };
}

/** 终端轮次结束后的最终卡。 */
export function terminalFinalView(row: TerminalSummary, turn: TurnCard | null, text: string, incomplete: boolean, now: number): ReplyView {
  return {
    title: row.title,
    phase: PHASE.DONE,
    updatedAt: now,
    startedAt: turn?.startedAt ?? row.stateStartedAt,
    text: excerpt(text, FINAL_TEXT_LIMIT),
    incomplete,
    tool: null,
    screen: null,
  };
}

/** agent 行消失：这一轮不会再有结果，已有的内容封口为“已结束”。 */
export function terminalEndedView(turn: TurnCard, now: number): ReplyView {
  return { ...turn.view, phase: PHASE.ENDED, reason: "agent 已退出", text: "", tool: null, screen: null, updatedAt: now };
}

/** 旧回合的卡在切换/解绑时置为过期。 */
export function expiredReplyView(view: ReplyView, reason: string, now: number): ReplyView {
  return { ...view, phase: PHASE.ENDED, reason, text: "", tool: null, tools: [], screen: null, updatedAt: now };
}

/** Chat 回复卡进行中的内容：本回合的助手文本与最近几个工具调用，进行中带取消 token。 */
export function chatReplyView(
  input: { title: string; view: ChatTurnView; startedAt: number; cancelToken: string | null; now: number },
): ReplyView {
  const { title, view, startedAt, cancelToken, now } = input;
  let text = "";
  for (const item of view.items) if (item.kind === "assistant") text = item.text;
  const tools: Array<{ name: string; status: string | null }> = [];
  for (const item of view.items) if (item.kind === "tool") tools.push({ name: item.name, status: item.status });
  return {
    title,
    phase: view.actionablePromptIds.length > 0 ? PHASE.WAITING : PHASE.WORKING,
    updatedAt: now,
    startedAt,
    text: excerpt(text, FINAL_TEXT_LIMIT),
    incomplete: false,
    tool: null,
    tools: tools.slice(-5),
    screen: null,
    ...(cancelToken ? { cancelToken } : {}),
  };
}

/** 回合为什么结束：给提醒和回复卡的结论。outcome 只在回合结束后有；没有它时 interrupted 仍按已取消。 */
export function chatEndPhase(turn: ChatTurnView["turn"] | undefined | null): string {
  if (turn?.outcome === "failure") return PHASE.FAILED;
  if (turn?.outcome === "cancellation" || (turn && turn.outcome === undefined && turn.state === "interrupted")) return PHASE.CANCELLED;
  return PHASE.DONE;
}

/** 一段回合视图里最后一段助手文本（收尾的最终正文）。 */
export function chatAssistantText(view: ChatTurnView | null): string {
  if (!view) return "";
  let text = "";
  for (const item of view.items) if (item.kind === "assistant") text = item.text;
  return text;
}

/** Chat 回合结束后的最终卡：正文取本帧，取不到就封口为“看 /history”。 */
export function chatFinalView(
  input: { title: string; turn: TurnCard | null; view: ChatTurnView | null; now: number },
): ReplyView {
  const { title, turn, view, now } = input;
  const phase = chatEndPhase(view?.turn);
  const text = chatAssistantText(view);
  return {
    title,
    phase,
    updatedAt: now,
    startedAt: turn?.startedAt ?? null,
    text: excerpt(text, FINAL_TEXT_LIMIT) || "已结束，正文请看 /history。",
    incomplete: text === "",
    tool: null,
    tools: [],
    screen: null,
  };
}

/** /clear：封口为“会话已清空”，不发完成提醒。 */
export function chatClearedView(input: { title: string; turn: TurnCard; now: number }): ReplyView {
  return {
    title: input.title,
    phase: PHASE.ENDED,
    reason: "会话已清空",
    updatedAt: input.now,
    startedAt: input.turn.startedAt,
    text: "",
    incomplete: false,
    tool: null,
    tools: [],
    screen: null,
  };
}

// ───────── 审批与提问卡 ─────────

/** token 生成器：session 注入（测试可用确定值）。 */
export type TokenMaker = () => string;

/** 一个待处理请求 → 一张卡的记录（含每个选项的短 token）。 */
export function requestCardOf(request: ChatRequest, title: string, sessionId: string, newToken: TokenMaker): RequestCard {
  const base: RequestCard = {
    itemId: request.itemId,
    state: "open",
    messageId: null,
    sessionId,
    revision: request.kind === "unreadable" ? 0 : request.revision,
    kind: request.kind,
    note: null,
    title,
    toolName: "",
    description: "",
    detail: "",
    question: "",
    hint: null,
    options: [],
  };
  if (request.kind === "unreadable") return { ...base, kind: "unreadable" };
  if (request.kind === "approval") {
    return {
      ...base,
      kind: "approval",
      toolName: request.toolName,
      description: request.description,
      detail: request.detail,
      options: request.options.map((o) => ({ token: newToken(), label: o.label, optionId: o.id, questionId: null })),
    };
  }
  const q = request.questions[0];
  // 只有一个问题、单选、并且有选项才给按钮；没有选项的是自由文本提问，只能到 Orca 里回答。
  const single = request.questions.length === 1 && q!.multiSelect === false && q!.options.length > 0;
  return {
    ...base,
    kind: "question",
    question: single && q ? q.question : request.questions.map((item) => item.question).join("\n"),
    options: single && q ? q.options.map((o) => ({ token: newToken(), label: o.label, optionId: o.id, questionId: q.id })) : [],
    hint: single ? null : "这个问题不是单个单选（多问题、多选或可自由文本），请到 Orca 里回答。",
  };
}

/** 卡片当前的样式：开着的带按钮，已处理或已作废的只剩说明。 */
export function renderRequestCard(card: RequestCard, cards: CardBuilders): FeishuCard {
  const buttons = card.state === "open" ? card.options.map((o) => ({ label: o.label, token: o.token })) : [];
  if (card.kind === "unreadable") return cards.chatUnreadable({ title: card.title, note: card.note });
  return card.kind === "approval"
    ? cards.chatApproval({ title: card.title, toolName: card.toolName, description: card.description, detail: card.detail, buttons, note: card.note })
    : cards.chatQuestion({ title: card.title, question: card.question, buttons, note: card.note, hint: card.hint });
}

/** 点了“允许/拒绝”之后的结论，写进卡并回 toast。 */
export function respondNote(card: RequestCard, optionId: string, optionLabel: string): string {
  return card.kind === "approval" ? (/deny/i.test(optionId) ? "已拒绝" : "已允许") : `已回答：${optionLabel}`;
}

// ───────── 需要处理卡 ─────────

/** 终端进入 waiting/blocked：开一张需要处理卡（画面稍后由读取效果补上）。 */
export function newAttention(row: TerminalSummary): AttentionCard {
  return {
    messageId: null,
    screen: [],
    seq: 0,
    expired: false,
    state: row.state ?? "waiting",
    stateStartedAt: row.stateStartedAt,
    terminal: row,
  };
}

// ───────── 写卡节流 ─────────

/** 距上次写卡已满一个间隔（回复卡“每秒最多一次”）。 */
export function writeIntervalElapsed(lastWriteAt: number, now: number): boolean {
  return now >= lastWriteAt + WRITE_INTERVAL_MS;
}
