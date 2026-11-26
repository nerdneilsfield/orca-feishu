import { describe, expect, it } from "vitest";
import {
  chatAssistantText,
  chatEndPhase,
  chatFinalView,
  chatReplyView,
  expiredReplyView,
  isPromptState,
  newAttention,
  renderRequestCard,
  requestCardOf,
  respondNote,
  terminalFinalView,
  terminalProgressView,
  terminalTurnView,
  turnEnded,
  writeIntervalElapsed,
} from "../server/live-replies.js";
import { PHASE, type CardBuilders, type ChatRequest, type ChatTurnView, type ReplyView } from "../server/contracts.js";
import { PANE, T0, chat, terminal } from "./fake-orca.js";

// live-replies 现在只保留纯函数（回合判定与卡片内容生成）；状态驱动的行为
// （回复卡节流、防重入、Chat 基线）都由执行器的步骤承接，对应测试在
// test/session.test.ts。这里只测纯函数本身。

const approval = (over: Partial<Extract<ChatRequest, { kind: "approval" }>> = {}): ChatRequest => ({
  itemId: "i1", revision: 3, kind: "approval", toolName: "Bash", description: "跑测试",
  detail: "npm test", options: [{ id: "allow", label: "允许" }, { id: "deny", label: "拒绝" }], ...over,
});
const question = (over: Partial<Extract<ChatRequest, { kind: "question" }>> = {}): ChatRequest => ({
  itemId: "q1", revision: 1, kind: "question",
  questions: [{ id: "qid", question: "用哪个？", multiSelect: false, options: [{ id: "o1", label: "甲" }, { id: "o2", label: "乙" }] }],
  ...over,
});

const cards = {
  chatApproval: (i: unknown) => ({ kind: "chatApproval", ...(i as object) }),
  chatQuestion: (i: unknown) => ({ kind: "chatQuestion", ...(i as object) }),
  chatUnreadable: (i: unknown) => ({ kind: "chatUnreadable", ...(i as object) }),
} as unknown as CardBuilders;

let tokenSeed = 0;
const newToken = () => `tok-${(tokenSeed += 1)}`.padEnd(16, "0");

function chatView(over: Partial<ChatTurnView> = {}): ChatTurnView {
  return { working: false, actionablePromptIds: [], turn: null, items: [], ...over };
}

describe("turnEnded：终端轮次结束的判定", () => {
  const done = (n: number) => terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + n });
  it("working → done 是结束；本进程发出的（hadSent）在 done→done 也算", () => {
    expect(turnEnded(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), done(100), false)).toBe(true);
    expect(turnEnded(done(0), done(100), true)).toBe(true);
  });
  it("done 只是换了时间、且不是本进程发的（桌面端 /clear）：不算", () => {
    expect(turnEnded(done(0), done(100), false)).toBe(false);
  });
  it("上一状态还在轮次里（waiting/blocked）也算结束；行消失不算", () => {
    expect(turnEnded(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }), done(100), false)).toBe(true);
    expect(turnEnded(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), null, false)).toBe(false);
  });
});

describe("isPromptState", () => {
  it("waiting 与 blocked 是提示；working、done、null 不是", () => {
    expect(isPromptState("waiting")).toBe(true);
    expect(isPromptState("blocked")).toBe(true);
    expect(isPromptState("working")).toBe(false);
    expect(isPromptState("done")).toBe(false);
    expect(isPromptState(null)).toBe(false);
  });
});

describe("回复卡内容", () => {
  const row = (state: TerminalSummary2State, n = 100, tool: TerminalSummary2Tool = null) =>
    terminal({ paneKey: PANE, state, stateStartedAt: T0 + n, tool });
  type TerminalSummary2State = "working" | "waiting" | "blocked" | "done";
  type TerminalSummary2Tool = { name: string; input: string | null } | null;

  it("终端轮次开始：标题来自行、阶段按提示或工具", () => {
    const view = terminalTurnView(row("working"), 123, 999);
    expect(view).toMatchObject({ title: `title-${PANE}`, phase: PHASE.WORKING, startedAt: 123, updatedAt: 999, text: "", incomplete: false, tool: null, screen: null });
    expect(terminalTurnView(row("waiting"), 1, 2).phase).toBe(PHASE.WAITING);
    expect(terminalTurnView(row("working", 100, { name: "Bash", input: null }), 1, 2).phase).toBe(PHASE.TOOL);
  });

  it("进行中刷新：保留原 startedAt 与画面，阶段工具换成新的", () => {
    const turn = {
      turnId: null, cancelToken: "", messageId: null, sealed: false, creationFailed: false, startedAt: 123,
      view: terminalTurnView(row("working"), 123, 1),
    };
    const next = terminalProgressView(turn, row("working", 100, { name: "Read", input: null }), ["tail"], 999);
    expect(next).toMatchObject({ startedAt: 123, phase: PHASE.TOOL, tool: { name: "Read" }, screen: ["tail"], updatedAt: 999 });
  });

  it("终端最终卡：正文摘录、不完整标记、startedAt 没有卡时取快照", () => {
    const view = terminalFinalView(row("done"), null, "答案", false, 999);
    expect(view).toMatchObject({ phase: PHASE.DONE, text: "答案", incomplete: false, startedAt: T0 + 100, tool: null, screen: null });
    const empty = terminalFinalView(row("done"), null, "", true, 999);
    expect(empty.incomplete).toBe(true);
  });

  it("Chat 回复卡：助手文本与最近 5 个工具；有 token 才带取消按钮", () => {
    const view = chatReplyView({
      title: "会话", startedAt: 5, cancelToken: "tok", now: 99,
      view: chatView({
        working: true,
        turn: { turnId: "t1", state: "running" },
        items: [
          { itemId: "a", kind: "assistant", text: "前面的" },
          { itemId: "b", kind: "tool", name: "A", input: null, status: "ok" },
          { itemId: "c", kind: "tool", name: "B", input: null, status: "ok" },
          { itemId: "d", kind: "assistant", text: "最新正文" },
        ],
      }),
    });
    expect(view.text).toBe("最新正文");
    expect(view.tools).toEqual([{ name: "A", status: "ok" }, { name: "B", status: "ok" }]);
    expect(view.cancelToken).toBe("tok");
    const noToken = chatReplyView({ title: "x", startedAt: 5, cancelToken: null, now: 1, view: chatView() });
    expect(noToken.cancelToken).toBeUndefined();
  });

  it("Chat 最终卡：正文取本帧，取不到封口为看 /history；结论看 outcome", () => {
    const failure = chatFinalView({
      title: "x", now: 1,
      turn: { turnId: "t", cancelToken: "", messageId: null, sealed: false, creationFailed: false, startedAt: 5, view: {} as ReplyView },
      view: chatView({ turn: { turnId: "t", state: "completed", outcome: "failure" }, items: [{ itemId: "a", kind: "assistant", text: "答" }] }),
    });
    expect(failure.phase).toBe(PHASE.FAILED);
    expect(failure.text).toBe("答");
    const empty = chatFinalView({ title: "x", now: 1, turn: null, view: chatView({ turn: { turnId: "t", state: "completed", outcome: "cancellation" } }) });
    expect(empty.phase).toBe(PHASE.CANCELLED);
    expect(empty.text).toBe("已结束，正文请看 /history。");
  });

  it("chatEndPhase：failure 失败、cancellation 或 interrupted 已取消、其余完成", () => {
    expect(chatEndPhase({ turnId: "t", state: "completed", outcome: "failure" })).toBe(PHASE.FAILED);
    expect(chatEndPhase({ turnId: "t", state: "completed", outcome: "cancellation" })).toBe(PHASE.CANCELLED);
    expect(chatEndPhase({ turnId: "t", state: "interrupted" })).toBe(PHASE.CANCELLED);
    expect(chatEndPhase({ turnId: "t", state: "completed", outcome: "success" })).toBe(PHASE.DONE);
    expect(chatEndPhase(null)).toBe(PHASE.DONE);
  });

  it("chatAssistantText：最后一段助手文本", () => {
    expect(chatAssistantText(chatView({ items: [{ itemId: "a", kind: "assistant", text: "x" }, { itemId: "b", kind: "assistant", text: "y" }] }))).toBe("y");
    expect(chatAssistantText(null)).toBe("");
  });

  it("过期回复卡：封口为已结束、清空正文与画面", () => {
    const view = expiredReplyView(terminalTurnView(row("working"), 1, 2), "会话已切换。", 999);
    expect(view).toMatchObject({ phase: PHASE.ENDED, reason: "会话已切换。", text: "", tool: null, screen: null });
  });
});

describe("审批与提问卡的组装", () => {
  it("审批：按钮是选项 label，每个带 token；revision 记进卡", () => {
    const card = requestCardOf(approval(), "标题", "s1", newToken);
    expect(card).toMatchObject({ itemId: "i1", revision: 3, kind: "approval", state: "open", sessionId: "s1", note: null });
    expect(card.options.map((o) => o.label)).toEqual(["允许", "拒绝"]);
    expect(card.options[0]!.token).not.toEqual(card.options[1]!.token);
    expect(renderRequestCard(card, cards)).toMatchObject({ kind: "chatApproval", title: "标题", toolName: "Bash", buttons: [{ label: "允许" }, { label: "拒绝" }], note: null });
  });

  it("提问：单个单选给按钮并带 questionId；多问题/多选只显示内容并提示去 Orca", () => {
    const single = requestCardOf(question(), "标题", "s1", newToken);
    expect(single.options).toHaveLength(2);
    expect(single.options[0]!.questionId).toBe("qid");
    expect(single.hint).toBeNull();
    const multi = requestCardOf(question({ questions: [
      { id: "q1", question: "一", multiSelect: false, options: [{ id: "o", label: "a" }] },
      { id: "q2", question: "二", multiSelect: false, options: [{ id: "p", label: "b" }] },
    ] }), "标题", "s1", newToken);
    expect(multi.options).toHaveLength(0);
    expect(multi.hint).toContain("请到 Orca 里回答");
    expect(multi.question).toBe("一\n二");
    const freeText = requestCardOf(question({ questions: [{ id: "q", question: "随便说", multiSelect: false, options: [] }] }), "标题", "s1", newToken);
    expect(freeText.options).toHaveLength(0);
    expect(freeText.hint).toContain("请到 Orca 里回答");
  });

  it("看不懂的请求：unreadable，revision 记 0，没有按钮", () => {
    const card = requestCardOf({ itemId: "u1", kind: "unreadable" }, "标题", "s1", newToken);
    expect(card.kind).toBe("unreadable");
    expect(card.options).toHaveLength(0);
    expect(renderRequestCard(card, cards)).toMatchObject({ kind: "chatUnreadable", title: "标题", note: null });
  });

  it("已处理（settled）的卡：没有按钮，只剩说明", () => {
    const card = requestCardOf(approval(), "标题", "s1", newToken);
    card.state = "settled";
    card.note = "已允许";
    const rendered = renderRequestCard(card, cards) as { buttons?: unknown[]; note: string };
    expect(rendered.buttons).toEqual([]);
    expect(rendered.note).toBe("已允许");
  });

  it("respondNote：审批按选项 id 判允许/拒绝；提问写已回答", () => {
    const card = requestCardOf(approval(), "t", "s", newToken);
    expect(respondNote(card, "allow", "允许")).toBe("已允许");
    expect(respondNote(card, "deny", "拒绝")).toBe("已拒绝");
    const q = requestCardOf(question(), "t", "s", newToken);
    expect(respondNote(q, "o1", "甲")).toBe("已回答：甲");
  });
});

describe("需要处理卡与节流", () => {
  it("新 attention：记下提示的状态与时刻，画面之后补", () => {
    const attention = newAttention(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 9 }));
    expect(attention).toMatchObject({ state: "waiting", stateStartedAt: T0 + 9, screen: [], seq: 0, expired: false, messageId: null });
  });

  it("writeIntervalElapsed：距上次写卡满一个间隔才 true", () => {
    expect(writeIntervalElapsed(1000, 1999)).toBe(false);
    expect(writeIntervalElapsed(1000, 2000)).toBe(true);
  });
});

describe("Chat 快照行也走同一套轮次判定", () => {
  it("Chat 行 working → done 是结束；blocked 出现是提示", () => {
    const S = "chat-1";
    expect(turnEnded(chat({ sessionId: S, state: "working", stateStartedAt: T0 }), chat({ sessionId: S, state: "done", stateStartedAt: T0 + 5 }), false)).toBe(true);
    expect(isPromptState(chat({ sessionId: S, state: "blocked", stateStartedAt: T0 }).state)).toBe(true);
  });
});
