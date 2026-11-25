import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveReplies } from "../server/live-replies.js";
import { createCardBuilders } from "../server/cards.js";
import type { Mock } from "vitest";
import type { BindingScope, ChatItem, ChatTurnView, FeishuCard, TerminalSummary } from "../server/contracts.js";
import { CHAT_SESSION, CHAT_TARGET, PANE, TARGET, WORKTREE, FakeOrca, chat, terminal, workspace } from "./fake-orca.js";

const scope: BindingScope = { generation: 1, target: TARGET, chatId: "c" };
const TITLE = "title-tab-1:leaf-1";
/** 假时钟的“现在”：10 秒。比它早的 stateStartedAt 是已经开始的事情，比它晚的是之后发生的。 */
const NOW = 10_000;
/** 当前这一轮在两秒前开始。 */
const START = NOW - 2_000;

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

interface MockFeishu {
  sendText: Mock<(_chatId: string, _text: string) => Promise<void>>;
  sendCard: Mock<(_chatId: string, _card: FeishuCard) => Promise<string>>;
  updateCard: Mock<(_messageId: string, _card: FeishuCard) => Promise<void>>;
}

function setup(row: TerminalSummary | null, feishuOver: Partial<MockFeishu> = {}) {
  const orca = new FakeOrca();
  orca.workspaces = [workspace(row ? [row] : [])];
  const feishu: MockFeishu = {
    sendText: vi.fn(async () => {}),
    sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => "card-1"),
    updateCard: vi.fn(async (_messageId: string, _card: FeishuCard) => {}),
    ...feishuOver,
  };
  const settled = vi.fn();
  const left = vi.fn();
  const gone = vi.fn();
  const live = createLiveReplies({ orca, feishu, cards: createCardBuilders(), onTurnSettled: settled, onAgentLeft: left, onChatGone: gone });
  live.bind(scope);
  // 真实装配里由通知模块把变化和轮询交给 live-replies。
  orca.onChange((change) => live.apply(change));
  orca.onPoll(() => { void live.poll(); });
  const lastCard = (): string => JSON.stringify(feishu.updateCard.mock.calls.at(-1)?.[1]);
  return { live, orca, feishu, settled, left, gone, lastCard };
}

const working = (text: string | null = null) => terminal({ paneKey: PANE, state: "working", stateStartedAt: START, lastAssistantMessage: text });
const done = (text: string | null, stateStartedAt = NOW + 100) => terminal({ paneKey: PANE, state: "done", stateStartedAt, lastAssistantMessage: text });
const prompt = (state: "waiting" | "blocked") => terminal({ paneKey: PANE, state, stateStartedAt: NOW + 50 });

/** 走完一个轮询周期；带这一周期的变化时照适配层的顺序：先轮询，后变化。 */
async function cycle(t: ReturnType<typeof setup>, next?: TerminalSummary | null): Promise<void> {
  if (next === undefined) t.orca.emit();
  else t.orca.setRow(next);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => { vi.useRealTimers(); });

describe("live replies: 回复卡与完成提醒 (A4)", () => {
  it("A4: working 期间画面变化 → updateCard，间隔不小于 1 秒；画面没变不更新", async () => {
    const t = setup(working());
    await flush();
    // 绑定到一个轮次进行中的终端：回复卡立刻开出来。
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls[0]![1])).toContain("处理中");

    t.orca.screen = ["frame-a"];
    await t.live.poll();
    expect(t.feishu.updateCard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(t.feishu.updateCard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);
    expect(t.lastCard()).toContain("frame-a");
    expect(t.lastCard()).toContain("已用时间：3 秒");

    t.orca.screen = ["frame-b"];
    await t.live.poll();
    await vi.advanceTimersByTimeAsync(999);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(2);
    expect(t.lastCard()).toContain("frame-b");

    const reads = t.orca.screenCalls;
    await t.live.poll();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(2);
    expect(t.orca.screenCalls).toBe(reads + 1);
    t.live.close();
  });

  it("A4: done 时 lastAssistantMessage 还没回填，晚一个周期出现 → 提醒正文是它", async () => {
    const t = setup(working());
    await flush();
    await cycle(t, done(null));
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    await cycle(t);
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    await cycle(t, done("LATE"));
    expect(t.lastCard()).toContain("LATE");
    expect(t.lastCard()).toContain("已完成");
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成`);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("A4: done 之后连续 3 个周期都没有正文 → 用画面尾部，提醒标为不完整", async () => {
    const t = setup(working());
    await flush();
    t.orca.screen = ["  ⎿  Interrupted · What should Claude do instead?"];
    await cycle(t, done(null));
    await cycle(t);
    await cycle(t);
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    await cycle(t);
    expect(t.lastCard()).toContain("Interrupted");
    expect(t.lastCard()).toContain("不完整");
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成`);
    // 收尾之后不会再因为多出来的周期重复提醒。
    await cycle(t);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("A4: 只看到 done→done（新的 stateStartedAt）且是本进程发的 → 仍有提醒；不是本进程发的 → 不提醒", async () => {
    const t = setup(done("OLD", 5_000));
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.live.markSent(scope);
    await cycle(t, done("SHORT"));
    expect(JSON.stringify(t.feishu.sendCard.mock.calls.at(-1)![1])).toContain("SHORT");
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成`);
    expect(t.settled).toHaveBeenCalledTimes(1);

    // 桌面端刷新了 done 的时间（例如 Codex 的 /clear）：没有未观察到的发送，不算轮次结束。
    await cycle(t, done(null, 30_000));
    for (let i = 0; i < 3; i++) await cycle(t);
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("当前工具来自快照：工具跑完回到“处理中”", async () => {
    const t = setup(working());
    await flush();
    // 只换了工具：适配层不发事件（它只比较 state、stateStartedAt、lastAssistantMessage），所以 setRow 不投递。
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: START, tool: { name: "Bash", input: "sleep 25; echo T1-LONG" } }));
    await cycle(t);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.lastCard()).toContain("正在使用工具");
    expect(t.lastCard()).toContain("Bash · sleep 25; echo T1-LONG");
    t.orca.setRow(working());
    await cycle(t);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.lastCard()).toContain("处理中");
    expect(t.lastCard()).not.toContain("正在使用工具");
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("进行中见过的正文不算最终正文：done 时不一样的那条才是", async () => {
    const t = setup(working("Waiting for the background command to finish."));
    await flush();
    await cycle(t, done("Here is the result."));
    expect(t.lastCard()).toContain("Here is the result.");
    expect(t.lastCard()).not.toContain("Waiting for the background");
    t.live.close();
  });

  it("回复卡建不出来（飞书拒绝）时，完成的正文并进提醒", async () => {
    const t = setup(working(), { sendCard: vi.fn(async (_c: string, _card: FeishuCard) => { throw new Error("card API down"); }) });
    await flush();
    await cycle(t, done("FINAL"));
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成\nFINAL`);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("一次挂住的写卡不会拖死收尾：提醒照发，队列照常推进", async () => {
    const t = setup(working());
    await flush();
    t.feishu.updateCard.mockImplementation(() => new Promise(() => {}));
    t.orca.screen = ["hanging frame"];
    await t.live.poll();
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);
    await cycle(t, done("FINAL"));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendText.mock.calls[0]![1]).toBe(`${TITLE} · 已完成\nFINAL`);
    t.live.close();
  });

  it("切换绑定之后，旧轮次还在等回填的收尾不再写卡，但队列照样推进", async () => {
    const t = setup(working());
    await flush();
    await cycle(t, done(null));
    t.live.bind({ ...scope, generation: 2, target: { kind: "terminal", worktreeId: WORKTREE, paneKey: "tab-2:leaf-2", handle: "term_2" } });
    for (let i = 0; i < 3; i++) await cycle(t);
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.feishu.updateCard).not.toHaveBeenCalled();
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });
});

describe("live replies: 忙闲", () => {
  it("working 算忙；waiting、blocked 不算忙", async () => {
    const t = setup(working());
    expect(t.live.isBusy(scope)).toBe(true);
    await cycle(t, prompt("waiting"));
    expect(t.live.isBusy(scope)).toBe(false);
    await cycle(t, prompt("blocked"));
    expect(t.live.isBusy(scope)).toBe(false);
    await cycle(t, terminal({ paneKey: PANE, state: "working", stateStartedAt: NOW + 60 }));
    expect(t.live.isBusy(scope)).toBe(true);
    t.live.close();
  });

  it("刚发出、快照还没观察到时算忙；快照看到了才不忙", async () => {
    const t = setup(done("OLD", 5_000));
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(true);
    // 快照还是发送之前的那一轮（stateStartedAt 比发送早），只是正文补上了：这次发送还没被观察到。
    await cycle(t, done("上一轮补上的正文", 5_000));
    expect(t.live.isBusy(scope)).toBe(true);
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    await cycle(t, done("SHORT", 20_000));
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.close();
  });

  it("普通 shell 终端永远不忙", () => {
    const t = setup(null);
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.close();
  });

  it("别的终端的变化不影响绑定终端的忙闲", async () => {
    const t = setup(working());
    t.orca.emit({ key: "tab-2:leaf-2", previous: null, next: done("other", 40_000), worktreeId: WORKTREE });
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.live.isBusy(scope)).toBe(true);
    t.live.close();
  });

  it("unmarkSent 撤销登记：确定没送达之后不再算忙", async () => {
    const t = setup(done("OLD", 5_000));
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(true);
    t.live.unmarkSent(scope);
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.close();
  });

  it("轮次结束（done 的时间变了）时立刻清掉 sentAt：isBusy 变假，队列不再被拦住", async () => {
    const t = setup(done("OLD", 5_000));
    t.live.markSent(scope);
    // 新的时间仍早于 sentAt（快照比墙钟慢），所以只能靠“轮次结束”这一步清。
    await cycle(t, done("SHORT", 4_000));
    expect(t.live.isBusy(scope)).toBe(false);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });
});

describe("live replies: 需要处理卡", () => {
  it("卡上的画面是发卡时读到的终端尾部", async () => {
    const t = setup(done("OLD", 5_000));
    t.orca.screen = ["Which colour do you prefer?", "❯ 1. red", "  2. green"];
    await cycle(t, prompt("waiting"));
    await vi.waitFor(() => expect(t.feishu.sendCard).toHaveBeenCalledTimes(1));
    const card = JSON.stringify(t.feishu.sendCard.mock.calls[0]![1]);
    expect(card).toContain("2. green");
    // 等人期间不读画面：只有 working 才每个周期读一次。
    for (let i = 0; i < 3; i++) await cycle(t);
    expect(t.orca.screenCalls).toBe(1);
    t.live.close();
  });

  it("点一次键换一组按钮 value；过期之后不再换", async () => {
    const t = setup(done("OLD", 5_000));
    await cycle(t, prompt("waiting"));
    await vi.waitFor(() => expect(t.feishu.sendCard).toHaveBeenCalledTimes(1));
    t.live.rotateKeys(scope);
    t.live.rotateKeys(scope);
    await vi.waitFor(() => expect(t.feishu.updateCard).toHaveBeenCalledTimes(2));
    expect(t.lastCard()).toContain('\"seq\":2');
    await cycle(t, terminal({ paneKey: PANE, state: "working", stateStartedAt: NOW + 60 }));
    await vi.waitFor(() => expect(t.lastCard()).toContain("已过期"));
    const before = t.feishu.updateCard.mock.calls.length;
    t.live.rotateKeys(scope);
    for (let i = 0; i < 3; i++) await cycle(t);
    expect(t.feishu.updateCard.mock.calls.length).toBe(before);
    t.live.close();
  });

  it("按下键之后重读画面：卡片换成新的 seq 和新画面，await 到写完为止", async () => {
    const t = setup(done("OLD", 5_000));
    await cycle(t, prompt("waiting"));
    await vi.waitFor(() => expect(t.feishu.sendCard).toHaveBeenCalledTimes(1));
    t.orca.screen = ["❯ 2. green", "moved down"];
    await t.live.refreshAttention(scope);
    expect(t.feishu.updateCard).toHaveBeenCalledTimes(1);
    expect(t.lastCard()).toContain("2. green");
    expect(t.lastCard()).toContain("moved down");
    expect(t.lastCard()).toContain('"seq":1');
    // 过期之后不再刷新。
    await cycle(t, terminal({ paneKey: PANE, state: "working", stateStartedAt: NOW + 60 }));
    await vi.waitFor(() => expect(t.lastCard()).toContain("已过期"));
    const before = t.feishu.updateCard.mock.calls.length;
    await t.live.refreshAttention(scope);
    expect(t.feishu.updateCard.mock.calls.length).toBe(before);
    t.live.close();
  });
});

describe("live replies: 已发出但快照没观察到", () => {
  it("快照始终是 done、时间不变，只有正文变了：第 5 个周期后按本轮结束收尾，之前不发", async () => {
    const t = setup(done("OLD", 5_000));
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(true);
    // 紧跟上一轮发出的短轮次：Claude 答了，orcad 的行却既没经过 working，也没换时间。
    await cycle(t, done("ANSWER", 5_000));
    for (let i = 0; i < 3; i++) await cycle(t);
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.live.isBusy(scope)).toBe(true);

    await cycle(t);
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成`);
    expect(JSON.stringify(t.feishu.sendCard.mock.calls.at(-1)![1])).toContain("ANSWER");
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.close();
  });

  it("正文也没变（这次发送其实没被处理）：用画面尾部，标为不完整", async () => {
    const t = setup(done("OLD", 5_000));
    t.orca.screen = ["❯ idle prompt"];
    t.live.markSent(scope);
    for (let i = 0; i < 5; i++) await cycle(t);
    const card = JSON.stringify(t.feishu.sendCard.mock.calls.at(-1)![1]);
    expect(card).toContain("idle prompt");
    expect(card).toContain("不完整");
    expect(card).not.toContain("OLD");
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("期间看到了新的时间：走原来的轮次结束，不会因为等满周期再提醒一次", async () => {
    const t = setup(done("OLD", 5_000));
    t.live.markSent(scope);
    await cycle(t, done("ANSWER", 5_000));
    await cycle(t);
    await cycle(t, done("ANSWER", NOW + 500));
    for (let i = 0; i < 6; i++) await cycle(t);
    // 时间更新了：按原来的规则收尾（正文和进行中见到的一样，所以先等满回填的 3 个周期），只提醒一次。
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `${TITLE} · 已完成`);
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });
});

describe("live replies: agent 离开", () => {
  it("行消失：回复卡封口为 agent 已退出，需要处理卡置为过期，并通知 session 清队列", async () => {
    const t = setup(working());
    await flush();
    await cycle(t, prompt("waiting"));
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    await cycle(t, null);
    const written = t.feishu.updateCard.mock.calls.map((c) => JSON.stringify(c[1]));
    expect(written.some((c) => c.includes("agent 已退出"))).toBe(true);
    expect(written.some((c) => c.includes("已过期") && !c.includes("button"))).toBe(true);
    expect(t.left).toHaveBeenCalledTimes(1);
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    t.live.close();
  });

  it("回复卡还在建的时候 agent 退出了：等卡建出来再封口，不让它停在“处理中”", async () => {
    let create!: (id: string) => void;
    const holding = new Promise<string>((resolve) => { create = resolve; });
    const t = setup(working(), { sendCard: vi.fn(() => holding) });
    await flush();
    await cycle(t, null);
    expect(t.feishu.updateCard).not.toHaveBeenCalled();
    expect(t.left).toHaveBeenCalledTimes(1);
    create("card-1");
    await flush();
    expect(t.lastCard()).toContain("agent 已退出");
    t.live.close();
  });
});

describe("live replies: Chat (C3)", () => {
  const CHAT_SCOPE: BindingScope = { generation: 1, target: CHAT_TARGET, chatId: "c" };
  const item = (text: string): ChatItem => ({ itemId: `m-${text}`, kind: "assistant", text });
  const view = (turnId: string | null, state: string, items: ChatItem[] = [], working = state === "running"): ChatTurnView =>
    ({ working, actionablePromptIds: [], turn: turnId ? { turnId, state } : null, items });

  function setupChat(turns: Array<ChatTurnView | null | "throw">) {
    const orca = new FakeOrca();
    orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION, title: "My Chat", state: "working" })] })];
    orca.chatTurns = turns;
    const feishu: MockFeishu = {
      sendText: vi.fn(async () => {}),
      sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => "card-1"),
      updateCard: vi.fn(async (_messageId: string, _card: FeishuCard) => {}),
    };
    const settled = vi.fn();
    const gone = vi.fn();
    const live = createLiveReplies({ orca, feishu, cards: createCardBuilders(), onTurnSettled: settled, onAgentLeft: vi.fn(), onChatGone: gone });
    live.bind(CHAT_SCOPE);
    orca.onChange((change) => live.apply(change));
    orca.onPoll(() => { void live.poll(); });
    const chatCycle = async (): Promise<void> => { orca.emit(); await flush(); await vi.advanceTimersByTimeAsync(1100); };
    const cardText = (): string => JSON.stringify(feishu.updateCard.mock.calls.at(-1)?.[1] ?? feishu.sendCard.mock.calls.at(-1)?.[1]);
    return { live, orca, feishu, settled, gone, chatCycle, cardText };
  }

  it("回合开始开卡；结束时更新成已完成、发提醒并推进队列", async () => {
    const t = setupChat([view("t1", "running", [item("部分回答")])]);
    await t.chatCycle();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    const card = JSON.stringify(t.feishu.sendCard.mock.calls[0]![1]);
    expect(card).toContain("My Chat");
    expect(card).toContain("部分回答");
    expect(t.settled).not.toHaveBeenCalled();

    t.orca.chatTurns = [view("t1", "completed", [item("最终回答")])];
    await t.chatCycle();
    expect(t.cardText()).toContain("最终回答");
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.sendText.mock.calls[0]![1])).toContain("已完成");
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("两次轮询之间 turnId 换了：旧回合只收尾一次（正文取上一帧），新回合开新卡", async () => {
    const t = setupChat([view("t1", "running", [item("旧的")])]);
    await t.chatCycle();
    t.orca.chatTurns = [view("t2", "running", [item("新的")])];
    await t.chatCycle();
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(t.feishu.updateCard.mock.calls)).toContain("旧的");
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    t.live.close();
  });

  it("/clear：封口为已清空，不发完成提醒、不推进队列", async () => {
    const t = setupChat([view("t1", "running", [item("部分")])]);
    await t.chatCycle();
    t.orca.chatTurns = [view(null, "running", [], false)];
    await t.chatCycle();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.cardText()).toContain("会话已清空");
    t.live.close();
  });

  it("recordMissing → 交给 session 解绑；不可用时不读回合", async () => {
    const t = setupChat([view("t1", "running")]);
    await t.chatCycle();
    t.orca.chatTurns = [null];
    await t.chatCycle();
    expect(t.gone).toHaveBeenCalledTimes(1);

    const u = setupChat([view("t1", "running")]);
    u.orca.chatAvailabilityState = "unreachable";
    await u.chatCycle();
    expect(u.orca.chatTurnCalls).toBe(0);
    expect(u.feishu.sendCard).not.toHaveBeenCalled();
    t.live.close();
    u.live.close();
  });
});
