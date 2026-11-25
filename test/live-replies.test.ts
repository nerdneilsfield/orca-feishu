import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveReplies } from "../server/live-replies.js";
import { createCardBuilders } from "../server/cards.js";
import type { Mock } from "vitest";
import type { BindingScope, ChatItem, ChatRequest, ChatTurnView, FeishuCard, TerminalSummary } from "../server/contracts.js";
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

const CHAT_SCOPE: BindingScope = { generation: 1, target: CHAT_TARGET, chatId: "c" };
const item = (text: string): ChatItem => ({ itemId: `m-${text}`, kind: "assistant", text });
const view = (turnId: string | null, state: string, items: ChatItem[] = [], working = state === "running"): ChatTurnView =>
  ({ working, actionablePromptIds: [], turn: turnId ? { turnId, state } : null, items });
/** 还没有回合的 Chat（刚建出来或 /clear 之后）：这些用例用它当绑定后的基线，回合都是之后才开始的。 */
const noTurn = (): ChatTurnView => view(null, "running", [], false);

function setupChat(turns: Array<ChatTurnView | null | "throw" | Error>, initial?: { view: ChatTurnView }) {
  const orca = new FakeOrca();
  orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION, title: "My Chat", state: "working" })] })];
  orca.chatTurns = turns;
  let cardSeq = 0;
  const feishu: MockFeishu = {
    sendText: vi.fn(async () => {}),
    sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => `card-${++cardSeq}`),
    updateCard: vi.fn(async (_messageId: string, _card: FeishuCard) => {}),
  };
  const settled = vi.fn();
  const gone = vi.fn();
  const live = createLiveReplies({ orca, feishu, cards: createCardBuilders(), onTurnSettled: settled, onAgentLeft: vi.fn(), onChatGone: gone });
  live.bind(CHAT_SCOPE, initial);
  orca.onChange((change) => live.apply(change));
  orca.onPoll(() => { void live.poll(); });
  const chatCycle = async (): Promise<void> => { orca.emit(); await flush(); await vi.advanceTimersByTimeAsync(1100); };
  const cardText = (): string => JSON.stringify(feishu.updateCard.mock.calls.at(-1)?.[1] ?? feishu.sendCard.mock.calls.at(-1)?.[1]);
  return { live, orca, feishu, settled, gone, chatCycle, cardText };
}

/** 卡片里 chat_option 按钮：token + label。 */
function optionButtons(card: Record<string, unknown>): Array<{ t: string; label: string }> {
  const out: Array<{ t: string; label: string }> = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const n of nodes ?? []) {
      if (n["tag"] === "button") {
        const value = ((n["behaviors"] as Array<Record<string, unknown>>)?.[0]?.["value"] ?? {}) as Record<string, unknown>;
        if (value["action"] === "chat_option") out.push({ t: value["t"] as string, label: (n["text"] as { content: string }).content });
      } else if (n["tag"] === "column_set") for (const c of n["columns"] as Array<Record<string, unknown>>) walk(c["elements"] as Array<Record<string, unknown>>);
    }
  };
  walk(((card["body"] as { elements: Array<Record<string, unknown>> })?.elements) ?? []);
  return out;
}
function cancelButtons(card: Record<string, unknown>): Array<{ t: string; label: string }> {
  const out: Array<{ t: string; label: string }> = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const n of nodes ?? []) {
      if (n["tag"] === "button") {
        const value = ((n["behaviors"] as Array<Record<string, unknown>>)?.[0]?.["value"] ?? {}) as Record<string, unknown>;
        if (value["action"] === "chat_cancel") out.push({ t: value["t"] as string, label: (n["text"] as { content: string }).content });
      } else if (n["tag"] === "column_set") for (const c of n["columns"] as Array<Record<string, unknown>>) walk(c["elements"] as Array<Record<string, unknown>>);
    }
  };
  walk(((card["body"] as { elements: Array<Record<string, unknown>> })?.elements) ?? []);
  return out;
}
/** 按文档顺序收集卡片里的文字。 */
function markdown(card: Record<string, unknown>): string {
  const out: string[] = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const n of nodes ?? []) {
      if (n["tag"] === "markdown") out.push(n["content"] as string);
      else if (n["tag"] === "column_set") for (const c of n["columns"] as Array<Record<string, unknown>>) walk(c["elements"] as Array<Record<string, unknown>>);
    }
  };
  walk(((card["body"] as { elements: Array<Record<string, unknown>> })?.elements) ?? []);
  return out.join("\n");
}
const lastSentCard = (t: ReturnType<typeof setupChat>): Record<string, unknown> => t.feishu.sendCard.mock.calls.at(-1)![1] as unknown as Record<string, unknown>;
const sentCards = (t: ReturnType<typeof setupChat>): Record<string, unknown>[] => t.feishu.sendCard.mock.calls.map((c) => c[1] as unknown as Record<string, unknown>);
const updatedCards = (t: ReturnType<typeof setupChat>): Record<string, unknown>[] => t.feishu.updateCard.mock.calls.map((c) => c[1] as unknown as Record<string, unknown>);
/** 某张审批卡的文字（发出去的和更新过的都算）。 */
const approvalText = (t: ReturnType<typeof setupChat>): string =>
  [...sentCards(t), ...updatedCards(t)].map(markdown).filter((text) => text.includes("审批：Bash")).join("\n");

describe("live replies: Chat (C3)", () => {

  it("回合开始开卡；结束时更新成已完成、发提醒并推进队列", async () => {
    const t = setupChat([noTurn(), view("t1", "running", [item("部分回答")])]);
    // 绑定后的第一次读取只作基线（当时没有回合），不开卡。
    await t.chatCycle();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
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
    const t = setupChat([noTurn(), view("t1", "running", [item("旧的")])]);
    await t.chatCycle();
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
    const t = setupChat([noTurn(), view("t1", "running", [item("部分")])]);
    await t.chatCycle();
    await t.chatCycle();
    t.orca.chatTurns = [view(null, "running", [], false)];
    await t.chatCycle();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.cardText()).toContain("会话已清空");
    t.live.close();
  });

  it("recordMissing → 交给 session 解绑；不可用时不读回合", async () => {
    const t = setupChat([noTurn(), view("t1", "running")]);
    await t.chatCycle();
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

describe("live replies: Chat 审批与提问 (C4)", () => {
  const waiting = (ids: string[]): ChatTurnView => ({ working: true, actionablePromptIds: ids, turn: { turnId: "t1", state: "running" }, items: [] });
  const approval = (itemId = "ap-1", revision = 1): ChatRequest => ({
    itemId, revision, kind: "approval", toolName: "Bash", description: "Create file",
    detail: "{ \"command\": \"touch x\" }",
    options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
  });
  const question = (over: Partial<Extract<ChatRequest, { kind: "question" }>> = {}): ChatRequest => ({
    itemId: "q-1", revision: 1, kind: "question",
    questions: [{ id: "q1", question: "Which colour?", multiSelect: false, options: [{ id: "q1:red", label: "red" }, { id: "q1:blue", label: "blue" }] }],
    ...over,
  });

  it("审批 item 发卡：按钮是选项 label；点击后写回已允许，settled 不被后续周期覆盖", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[approval()]];
    await t.chatCycle();
    const card = lastSentCard(t);
    expect(markdown(card)).toContain("**审批：Bash**");
    expect(markdown(card)).toContain("touch x");
    const buttons = optionButtons(card);
    expect(buttons.map((b) => b.label)).toEqual(["Allow", "Deny"]);
    // 同一张卡上的不同按钮靠 token 区分（SDK 按 value 前 128 个字符去重）。
    expect(new Set(buttons.map((b) => b.t)).size).toBe(2);

    const res = await t.live.respondChatRequest(CHAT_SCOPE, buttons[0]!.t);
    expect(res.toast).toEqual({ type: "success", content: "已允许" });
    expect(t.orca.approvals).toEqual([{ sessionId: CHAT_SESSION, itemId: "ap-1", revision: 1, optionId: "allow" }]);
    expect(approvalText(t)).toContain("已允许");
    const settled = [...sentCards(t), ...updatedCards(t)].reverse().find((c) => markdown(c).includes("已允许"))!;
    expect(optionButtons(settled)).toEqual([]);

    // 再轮询一次：settled 的卡不会被覆盖成“已在别处处理”。
    await t.chatCycle();
    expect(approvalText(t)).toContain("已允许");
    expect(approvalText(t)).not.toContain("别处");
  });

  it("revision 变了换卡并把旧卡置为过期；列表里没了置为已在别处处理；旧 token 失效", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[approval()]];
    await t.chatCycle();
    const oldToken = optionButtons(lastSentCard(t))[0]!.t;

    t.orca.chatRequestScripts = [[approval("ap-1", 2)]];
    await t.chatCycle();
    expect(approvalText(t)).toContain("请求已更新");
    expect(sentCards(t).filter((c) => markdown(c).includes("审批：Bash"))).toHaveLength(2);

    t.orca.chatRequestScripts = [[]];
    await t.chatCycle();
    expect(approvalText(t)).toContain("别处处理");

    expect((await t.live.respondChatRequest(CHAT_SCOPE, oldToken)).toast.type).toBe("warning");
  });

  it("未知 token 被拒；stale 与 resolved 各自的提示", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[approval()]];
    await t.chatCycle();
    const token = optionButtons(lastSentCard(t))[0]!.t;

    expect((await t.live.respondChatRequest(CHAT_SCOPE, "0".repeat(16))).toast).toMatchObject({ type: "warning" });

    t.orca.approvalResults = [{ ok: false, reason: "stale" }];
    expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast.content).toContain("请求已更新");
    expect(t.orca.approvals).toHaveLength(1);

    t.orca.approvalResults = [{ ok: false, reason: "resolved" }];
    expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast.content).toContain("已经处理过");
    expect(approvalText(t)).toContain("已经处理过");
  });

  it("提问：单个单选给按钮；多问题 / 多选只显示内容并提示去 Orca", async () => {
    const single = setupChat([waiting(["p1"])]);
    single.orca.chatRequestScripts = [[question()]];
    await single.chatCycle();
    const buttons = optionButtons(lastSentCard(single));
    expect(buttons.map((b) => b.label)).toEqual(["red", "blue"]);
    const ans = await single.live.respondChatRequest(CHAT_SCOPE, buttons[1]!.t);
    expect(ans.toast).toEqual({ type: "success", content: "已回答：blue" });
    expect(single.orca.questions).toEqual([{ sessionId: CHAT_SESSION, itemId: "q-1", revision: 1, questionId: "q1", optionId: "q1:blue" }]);

    const multi = setupChat([waiting(["p1"])]);
    multi.orca.chatRequestScripts = [[question({ questions: [
      { id: "q1", question: "A?", multiSelect: true, options: [{ id: "a", label: "a" }] },
      { id: "q2", question: "B?", multiSelect: false, options: [{ id: "b", label: "b" }] },
    ] })]];
    await multi.chatCycle();
    expect(optionButtons(lastSentCard(multi))).toEqual([]);
    expect(markdown(lastSentCard(multi))).toContain("请到 Orca 里回答");
  });
});

describe("live replies: Chat 取消 (C5)", () => {
  it("回复卡带取消按钮；点击带上当前回合的 turnId；cancelled:false 回“这一轮已经结束了”", async () => {
    const t = setupChat([noTurn(), view("t1", "running", [item("部分")])]);
    await t.chatCycle();
    await t.chatCycle();
    const cancel = cancelButtons(lastSentCard(t));
    expect(cancel.map((c) => c.label)).toEqual(["取消"]);

    expect((await t.live.respondChatCancel(CHAT_SCOPE, cancel[0]!.t)).toast.type).toBe("success");
    expect(t.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);

    t.orca.cancelResults = [{ ok: true, cancelled: false }];
    expect((await t.live.respondChatCancel(CHAT_SCOPE, cancel[0]!.t)).toast.content).toContain("这一轮已经结束了");
  });

  it("回合换了之后，旧卡的取消 token 不会取消新回合", async () => {
    const t = setupChat([noTurn(), view("t1", "running", [item("旧的")])]);
    await t.chatCycle();
    await t.chatCycle();
    const oldToken = cancelButtons(lastSentCard(t))[0]!.t;

    t.orca.chatTurns = [view("t2", "running", [item("新的")])];
    await t.chatCycle();
    const before = t.orca.cancels.length;
    expect((await t.live.respondChatCancel(CHAT_SCOPE, oldToken)).toast.content).toContain("这一轮已经结束了");
    expect(t.orca.cancels).toHaveLength(before);
  });

  it("回合结束时清掉取消 token：之后的点击回“这一轮已经结束了”", async () => {
    const t = setupChat([noTurn(), view("t1", "running", [item("旧的")])]);
    await t.chatCycle();
    await t.chatCycle();
    const token = cancelButtons(lastSentCard(t))[0]!.t;
    t.orca.chatTurns = [view("t1", "completed", [item("最终")])];
    await t.chatCycle();
    expect((await t.live.respondChatCancel(CHAT_SCOPE, token)).toast.content).toContain("这一轮已经结束了");
    expect(t.orca.cancels).toHaveLength(0);
  });
});

describe("live replies: Chat 回合结论与可用性 (C6)", () => {
  const withOutcome = (turnId: string, state: string, outcome: string | undefined, items: ChatItem[] = []): ChatTurnView =>
    ({ working: false, actionablePromptIds: [], turn: outcome === undefined ? { turnId, state } : { turnId, state, outcome }, items });
  const headerOf = (t: ReturnType<typeof setupChat>): string => (t.feishu.updateCard.mock.calls.at(-1)?.[1] as unknown as { header: { title: { content: string } } }).header.title.content;

  it("completed + outcome failure 标“失败”、cancellation 标“已取消”：提醒和回复卡的标题都是结论，已有的正文照常显示", async () => {
    const failed = setupChat([noTurn(), view("t1", "running", [item("写了一半")])]);
    await failed.chatCycle();
    await failed.chatCycle();
    failed.orca.chatTurns = [withOutcome("t1", "completed", "failure", [item("写了一半")])];
    await failed.chatCycle();
    expect(failed.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "My Chat · 失败");
    expect(failed.cardText()).toContain("写了一半");
    expect(headerOf(failed)).toBe("Orca · 失败");
    expect(failed.settled).toHaveBeenCalledTimes(1);
    failed.live.close();

    const cancelled = setupChat([noTurn(), view("t1", "running", [item("写了一半")])]);
    await cancelled.chatCycle();
    await cancelled.chatCycle();
    cancelled.orca.chatTurns = [withOutcome("t1", "interrupted", "cancellation", [item("写了一半")])];
    await cancelled.chatCycle();
    expect(cancelled.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "My Chat · 已取消");
    expect(headerOf(cancelled)).toBe("Orca · 已取消");
    cancelled.live.close();

    // 没有 outcome（旧运行时）时 interrupted 仍按已取消；completed + success 和没有 outcome 的 completed 都是已完成。
    for (const [end, expected] of [
      [withOutcome("t1", "interrupted", undefined), "已取消"],
      [withOutcome("t1", "completed", "success"), "已完成"],
      [withOutcome("t1", "completed", undefined), "已完成"],
    ] as const) {
      const t = setupChat([noTurn(), view("t1", "running")]);
      await t.chatCycle();
      await t.chatCycle();
      t.orca.chatTurns = [{ ...end }];
      await t.chatCycle();
      expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", `My Chat · ${expected}`);
      t.live.close();
    }
  });

  it("Chat 接口不可用时审批、取消都回固定文案，不写；写出去才得到 incompatible / not_connected 也回固定文案", async () => {
    const waitingView = { working: true, actionablePromptIds: ["p1"], turn: { turnId: "t1", state: "running" }, items: [] };
    const t = setupChat([noTurn(), waitingView]);
    await t.chatCycle();
    t.orca.chatRequestScripts = [[{
      itemId: "ap-1", revision: 1, kind: "approval", toolName: "Bash", description: "Create file", detail: "{}",
      options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
    }]];
    await t.chatCycle();
    const token = optionButtons(lastSentCard(t))[0]!.t;
    const cancelToken = sentCards(t).flatMap((c) => cancelButtons(c))[0]!.t;
    for (const [state, expected] of [
      ["unreachable", "暂时连不上 Orca 的 Chat 接口，请稍后再试"],
      ["incompatible", "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作"],
    ] as const) {
      t.orca.chatAvailabilityState = state;
      expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast).toEqual({ type: "error", content: `${expected}。` });
      expect((await t.live.respondChatCancel(CHAT_SCOPE, cancelToken)).toast).toEqual({ type: "error", content: `${expected}。` });
    }
    expect(t.orca.approvals).toHaveLength(0);
    expect(t.orca.cancels).toHaveLength(0);

    // 可用性缓存放行了一次写，运行时回的才是对不上 / 连不上。
    t.orca.chatAvailabilityState = "available";
    t.orca.approvalResults = [{ ok: false, reason: "incompatible" }];
    expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast.content).toBe("当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。");
    t.orca.approvalResults = [{ ok: false, reason: "not_connected" }];
    expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast.content).toBe("暂时连不上 Orca 的 Chat 接口，请稍后再试。");
    t.orca.approvalResults = [{ ok: false, reason: "rejected", detail: "x" }];
    expect((await t.live.respondChatRequest(CHAT_SCOPE, token)).toast.content).toBe("处理失败，请稍后重试");
    t.orca.cancelResults = [{ ok: false, reason: "not_connected" }];
    expect((await t.live.respondChatCancel(CHAT_SCOPE, cancelToken)).toast.content).toBe("暂时连不上 Orca 的 Chat 接口，请稍后再试。");
    t.orca.cancelResults = [{ ok: false, reason: "unknown" }];
    expect((await t.live.respondChatCancel(CHAT_SCOPE, cancelToken)).toast.content).toBe("取消失败，请稍后重试");
    t.live.close();
  });
});

describe("live replies: Chat 审阅修复（第二轮）", () => {
  /** 空闲的 Chat：history-turn-completed.json 经适配层投影后的样子，latestTurn 是一个已经完成的回合。 */
  const FINISHED = "18a32c3f-90ba-4d65-871a-a8e6194a9c0f";
  const idle = (): ChatTurnView => ({
    working: false, actionablePromptIds: [], turn: { turnId: FINISHED, state: "completed", outcome: "success" },
    items: [{ itemId: "claude:e3ef2db4-4b78-406e-bc2a-a3bf6821552d:block%3Amsg_011ChPM3w3varW4fDUEqdrt6%3A0", kind: "assistant", text: "PONG1" }],
  });
  const ended = (turnId: string, state: string, outcome: string, items: ChatItem[] = []): ChatTurnView => ({
    working: false, actionablePromptIds: [], turn: { turnId, state, outcome }, items,
  });
  const waiting = (ids: string[]): ChatTurnView => ({ working: true, actionablePromptIds: ids, turn: { turnId: "t1", state: "running" }, items: [] });
  const approval = (itemId = "ap-1", revision = 1): ChatRequest => ({
    itemId, revision, kind: "approval", toolName: "Bash", description: "Create file",
    detail: "{ \"command\": \"touch x\" }",
    options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
  });
  const OTHER_CHAT: BindingScope = { generation: 2, target: { kind: "chat", worktreeId: WORKTREE, sessionId: "chat-sess-2" }, chatId: "c" };
  const titleOf = (card: Record<string, unknown>): string => (card["header"] as { title: { content: string } }).title.content;
  const approvalCards = (t: ReturnType<typeof setupChat>): Record<string, unknown>[] => sentCards(t).filter((c) => markdown(c).includes("审批：Bash"));

  it("绑定后的第一次读取只作基线：空闲 Chat 上一轮早已完成，不发回复卡、不提醒、不推进队列；之后的新回合才开卡", async () => {
    const t = setupChat([idle()]);
    await t.chatCycle();
    await t.chatCycle();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(false);

    t.orca.chatTurns = [view("t2", "running", [item("新回合的回答")])];
    await t.chatCycle();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(t.cardText()).toContain("新回合的回答");
    t.orca.chatTurns = [ended("t2", "completed", "success", [item("新回合的回答")])];
    await t.chatCycle();
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "My Chat · 已完成");
    expect(t.settled).toHaveBeenCalledTimes(1);
    t.live.close();
  });

  it("绑定到一个回合正在跑的 Chat：第一次读取只记基线、不开卡；这一轮结束（状态变了）才发一张已完成卡和提醒", async () => {
    const t = setupChat([view("t1", "running", [item("进行中")])]);
    await t.chatCycle();
    await t.chatCycle();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    // 忙闲照常：它在跑，队列不能推进。
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);

    t.orca.chatTurns = [ended("t1", "completed", "success", [item("做完了")])];
    await t.chatCycle();
    expect(t.cardText()).toContain("做完了");
    expect(titleOf(updatedCards(t).at(-1) ?? lastSentCard(t))).toBe("Orca · 已完成");
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "My Chat · 已完成");
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(false);
    t.live.close();
  });

  it("发送早于第一次读取（基线还不知道）：读到的仍是发送前的那一轮时，不算观察到，也不把旧回合当成刚完成", async () => {
    const t = setupChat([idle()]);
    // 刚绑定、还没轮询过就发了一条。
    t.live.markSent(CHAT_SCOPE);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);
    await t.chatCycle();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);

    // 新回合出现：这条消息才算被观察到，回复卡属于新回合。
    t.orca.chatTurns = [view("t2", "running", [item("新回合")])];
    await t.chatCycle();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(t.cardText()).toContain("新回合");
    expect(t.live.chatTurnId(CHAT_SCOPE)).toBe("t2");
    t.live.close();
  });

  it("发送早于第一次读取，而第一次读取时新回合已经在跑：这就是这条消息的回合，照常开卡", async () => {
    const t = setupChat([view("t2", "running", [item("新回合")])]);
    t.live.markSent(CHAT_SCOPE);
    await t.chatCycle();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(t.cardText()).toContain("新回合");
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);
    t.live.close();
  });

  it("启动核对给的初始回合视图：working 或有待处理请求时算忙，直到之后的读取说空闲", async () => {
    const busy = setupChat([idle()], { view: view("t1", "running") });
    expect(busy.live.isBusy(CHAT_SCOPE)).toBe(true);
    const prompt = setupChat([idle()], { view: waiting(["p1"]) });
    expect(prompt.live.isBusy(CHAT_SCOPE)).toBe(true);
    await prompt.chatCycle();
    expect(prompt.live.isBusy(CHAT_SCOPE)).toBe(false);
    busy.live.close();
    prompt.live.close();
  });

  it("没有初始视图时忙闲未知，按忙处理：第一次读取回来之前算忙，读完之后照它算", async () => {
    const t = setupChat([idle()]);
    expect(t.live.chatStateUnknown(CHAT_SCOPE)).toBe(true);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);
    await t.chatCycle();
    expect(t.live.chatStateUnknown(CHAT_SCOPE)).toBe(false);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(false);
    t.live.close();
  });

  it("pollChat 防重入：上一轮的读取还没返回时跳过这一次，两次读取不会倒序回来盖住新的一帧", async () => {
    const t = setupChat([noTurn(), view("t1", "running", [item("第一帧")])]);
    await t.chatCycle();
    expect(t.orca.chatTurnCalls).toBe(1);
    let release!: () => void;
    t.orca.chatReadGate = new Promise<void>((r) => { release = r; });
    t.orca.emit();
    await flush();
    t.orca.emit();
    await flush();
    t.orca.emit();
    await flush();
    expect(t.orca.chatTurnCalls).toBe(2);
    release();
    await flush();
    expect(t.orca.chatTurnCalls).toBe(2);
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(t.cardText()).toContain("第一帧");
    // 上一轮结束后恢复读取。
    t.orca.chatTurns = [view("t1", "running", [item("第二帧")])];
    await t.chatCycle();
    expect(t.orca.chatTurnCalls).toBe(3);
    expect(t.cardText()).toContain("第二帧");
    t.live.close();
  });

  it("上一轮还在读待处理请求时同样跳过：不会拿倒序回来的旧列表，给已经不在的请求再发一张卡", async () => {
    const t = setupChat([noTurn(), waiting(["p1"])]);
    await t.chatCycle();
    t.orca.chatRequestScripts = [[approval()]];
    let release!: () => void;
    t.orca.chatRequestGate = new Promise<void>((r) => { release = r; });
    t.orca.emit();
    await flush();
    expect(t.orca.chatRequestCalls).toBe(1);
    t.orca.emit();
    await flush();
    expect(t.orca.chatTurnCalls).toBe(2);
    expect(t.orca.chatRequestCalls).toBe(1);
    release();
    await flush();
    expect(approvalCards(t)).toHaveLength(1);
    t.live.close();
  });

  it("旧会话的循环不能再往当前映射里写：A 有两个待审批请求，第一张卡还在发的时候切到了别的 Chat，晚回来后不再发第二张", async () => {
    const t = setupChat([noTurn(), waiting(["p1", "p2"])]);
    await t.chatCycle();
    t.orca.chatRequestScripts = [[approval("ap-1"), approval("ap-2")]];
    // 第一张审批卡交给飞书之后先不返回；其余照常。
    let created!: (id: string) => void;
    let n = 0;
    let held = false;
    t.feishu.sendCard.mockImplementation(async (_chatId: string, card: FeishuCard) => new Promise<string>((resolve) => {
      const isApproval = JSON.stringify(card).includes("chat_option");
      if (isApproval && !held) { held = true; created = resolve; } else resolve(`card-${++n}`);
    }));
    t.orca.emit();
    await flush();
    const sent = approvalCards(t);
    expect(sent).toHaveLength(1);
    const token = optionButtons(sent[0]!)[0]!.t;
    // ap-1 的卡还没拿到 messageId，用户切到了另一个 Chat。
    t.live.bind(OTHER_CHAT);
    created("card-9");
    await flush();
    // 修复前：这时才把 A 的第二张卡发出来，并登记进当前映射（会话 B）。
    expect(approvalCards(t)).toHaveLength(1);
    // 已经发出去的第一张立刻写成过期，它的 token 不登记。
    expect(updatedCards(t).some((c) => markdown(c).includes("会话已切换"))).toBe(true);
    expect((await t.live.respondChatRequest(OTHER_CHAT, token)).toast).toEqual({ type: "warning", content: "卡片已过期，请看最新的卡" });
    expect(t.orca.approvals).toEqual([]);
    t.live.close();
  });

  it("发卡期间绑定切走：sendCard 一返回就把刚发出去的卡置为过期，它的 token 不登记", async () => {
    const t = setupChat([noTurn(), waiting(["p1"])]);
    await t.chatCycle();
    t.orca.chatRequestScripts = [[approval()]];
    // 审批卡交给飞书之后先不返回；回复卡照常。
    let created!: (id: string) => void;
    t.feishu.sendCard.mockImplementation(async (_chatId: string, card: FeishuCard) =>
      new Promise<string>((resolve) => {
        if (JSON.stringify(card).includes("chat_option")) created = resolve;
        else resolve("card-1");
      }));
    t.orca.emit();
    await flush();
    // 回复卡已经建好，审批卡已经交给飞书，但还没拿到 messageId。
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    const token = optionButtons(t.feishu.sendCard.mock.calls[1]![1] as unknown as Record<string, unknown>)[0]!.t;
    t.live.bind(OTHER_CHAT);
    created("card-2");
    await flush();
    const expired = updatedCards(t).find((c) => markdown(c).includes("会话已切换"));
    expect(expired).toBeDefined();
    expect(t.feishu.updateCard).toHaveBeenCalledWith("card-2", expired);
    expect((await t.live.respondChatRequest(OTHER_CHAT, token)).toast).toEqual({ type: "warning", content: "卡片已过期，请看最新的卡" });
    expect(t.orca.approvals).toEqual([]);
    t.live.close();
  });

  it("看不懂的待处理请求：发一张“无法显示，请到 Orca 处理”的卡，没有按钮，同一个 itemId 只发一次；请求不在了就注明已在别处处理", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[{ itemId: "odd-1", kind: "unreadable" }]];
    await t.chatCycle();
    const card = lastSentCard(t);
    expect(titleOf(card)).toBe("Orca · 需要处理");
    expect(markdown(card)).toContain("有一个待处理请求无法显示，请到 Orca 处理");
    expect(optionButtons(card)).toEqual([]);
    await t.chatCycle();
    expect(sentCards(t).filter((c) => markdown(c).includes("无法显示"))).toHaveLength(1);

    t.orca.chatRequestScripts = [[]];
    t.orca.chatTurns = [view("t1", "running")];
    await t.chatCycle();
    expect(updatedCards(t).some((c) => markdown(c).includes("这个请求已经在别处处理了"))).toBe(true);
    t.live.close();
  });

  it("审批条目的 toolName、description、detail 都可能是 null（适配层给空串）：卡片照发，选项按钮齐全", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[{
      itemId: "ap-1", revision: 1, kind: "approval", toolName: "", description: "", detail: "",
      options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
    }]];
    await t.chatCycle();
    const card = sentCards(t).find((c) => optionButtons(c).length > 0)!;
    expect(optionButtons(card).map((b) => b.label)).toEqual(["Allow", "Deny"]);
    // 三个字段都是空的：卡上没有说明和详情，仍然能批。
    expect(markdown(card)).not.toContain("touch x");
    const res = await t.live.respondChatRequest(CHAT_SCOPE, optionButtons(card)[0]!.t);
    expect(res.toast).toEqual({ type: "success", content: "已允许" });
    t.live.close();
  });

  it("单个、单选、但没有选项（纯自由文本）的提问：不给按钮，提示到 Orca 里回答", async () => {
    const t = setupChat([waiting(["p1"])]);
    t.orca.chatRequestScripts = [[{
      itemId: "q-1", revision: 1, kind: "question",
      questions: [{ id: "q1", question: "备注里写什么？", multiSelect: false, options: [] }],
    }]];
    await t.chatCycle();
    const card = lastSentCard(t);
    expect(optionButtons(card)).toEqual([]);
    expect(markdown(card)).toContain("请到 Orca 里回答");
    expect(titleOf(card)).toBe("Orca · 提问");
    t.live.close();
  });
});

describe("live replies: Chat 读回合一直失败（审阅修复 第四轮）", () => {
  const READ_FAILURE = new Error("agent_session_journal_unreadable: replay open failed");
  const idle = (): ChatTurnView => ({ working: false, actionablePromptIds: [], turn: { turnId: "t0", state: "completed" }, items: [] });

  it("状态未知时接连 3 个成功周期读不到回合：提示一次并继续阻止出队；再失败不重复提示，恢复后不再提示", async () => {
    const t = setupChat([READ_FAILURE]);
    // 绑定后还没读到过回合：忙闲未知（按忙处理）。
    expect(t.live.chatStateUnknown(CHAT_SCOPE)).toBe(true);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);
    await t.chatCycle();
    await t.chatCycle();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    await t.chatCycle();
    // 第 3 个成功周期：发一次提示，带上错误码。
    expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "读取会话状态失败（agent_session_journal_unreadable），排队的消息暂不发送，请到 Orca 查看");
    // 仍然阻止出队：状态未知、按忙处理，消息不丢。
    expect(t.live.chatStateUnknown(CHAT_SCOPE)).toBe(true);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(true);
    // 同一次故障只提示一次。
    await t.chatCycle();
    await t.chatCycle();
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);

    // 恢复：读到一次视图，状态不再未知，忙闲照视图算，也不再提示。
    t.orca.chatTurns = [idle()];
    await t.chatCycle();
    expect(t.live.chatStateUnknown(CHAT_SCOPE)).toBe(false);
    expect(t.live.isBusy(CHAT_SCOPE)).toBe(false);
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);
    t.live.close();
  });
});
