import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import { emptyState, type CardAction, type CardResponse, type CardBuilders, type ChatRequest, type ChatTurnView, type FeishuCard, type FeishuPort, type PersistedState, type ShellJob, type ShellPort, type Store, type Target, type TerminalKey, type TerminalSummary, type TickEvent, type ChatAvailability } from "../server/contracts.js";
import { targetKey } from "../server/contracts.js";
import { createSession } from "../server/session.js";
import { FakeOrca, PANE, REF, T0, WORKTREE, chat, chatChange, terminal, workspace } from "./fake-orca.js";

// 事件序列测试：全部入口投递进执行器，断言 Orca 调用、飞书输出与持久状态。
// 验收表对照 docs/plans/2026-11-25-session-executor.md 的“验收”。

const CHAT = "oc_dm";
const CHAT_SESSION = "chat-sess-1";
const CHAT_KEY = `chat:${CHAT_SESSION}`;
const CHAT_TARGET: Target = { kind: "chat", worktreeId: WORKTREE, sessionId: CHAT_SESSION };
const TERM_TARGET: Target = { kind: "terminal", worktreeId: WORKTREE, paneKey: PANE, handle: "term_1" };

let counter = 0;
const nextId = (prefix: string): string => `${prefix}_${(counter += 1)}`;

function chatTurn(over: Partial<ChatTurnView> = {}): ChatTurnView {
  return { working: false, actionablePromptIds: [], turn: null, items: [], ...over };
}

function fakeFeishu() {
  const texts: Array<{ chatId: string; text: string }> = [];
  const cards: Array<{ chatId: string; card: FeishuCard; messageId: string }> = [];
  const updates: Array<{ messageId: string; card: FeishuCard }> = [];
  let sendCardGate: Promise<void> | null = null;
  let sendCardFails = false;
  const port: FeishuPort = {
    sendText: async (chatId, text) => { texts.push({ chatId, text }); },
    sendCard: async (chatId, card) => {
      if (sendCardGate) await sendCardGate;
      if (sendCardFails) throw new Error("sendCard failed");
      const messageId = `card_${cards.length}`;
      cards.push({ chatId, card, messageId });
      return messageId;
    },
    updateCard: async (messageId, card) => { updates.push({ messageId, card }); },
  };
  return {
    port, texts, cards, updates,
    lines: () => texts.map((t) => t.text),
    cardText: (i: number) => JSON.stringify(cards[i]?.card ?? {}),
    updateText: (i = -1) => JSON.stringify((i < 0 ? updates.at(i) : updates[i])?.card ?? {}),
    /** 把 sendCard 按在“建卡在途”。 */
    setSendCardGate: (p: Promise<void> | null) => { sendCardGate = p; },
    setSendCardFails: (v: boolean) => { sendCardFails = v; },
  };
}

const fakeShell = (): ShellPort => ({
  start: async ({ id, command, cwd, chatId }) => ({ id, command, cwd, chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 4321, logPath: `/tmp/jobs/${id}.log`, notified: false }),
  poll: async (job) => job,
  readTail: async () => "output-tail",
  kill: async () => {},
});

interface HarnessOpts {
  persisted?: Partial<PersistedState>;
  saveFails?: boolean;
  now?: () => number;
  chatAvailability?: ChatAvailability;
  shell?: ShellPort;
}

async function makeSession(opts: HarnessOpts = {}) {
  const orca = new FakeOrca();
  if (opts.chatAvailability) orca.chatAvailabilityState = opts.chatAvailability;
  const persisted: PersistedState = { ...emptyState(), ...opts.persisted };
  const feishu = fakeFeishu();
  let clock = 10_000;
  const now = opts.now ?? (() => clock);
  const saved: number[] = [];
  let saveFails = opts.saveFails === true;
  /** 每次写盘的深拷贝快照（“重启后”的断言看它，不看共享的内存对象）。 */
  const snapshots: PersistedState[] = [];
  const store: Store = {
    load: async () => persisted,
    save: async (state) => {
      if (saveFails) throw new Error("disk full");
      saved.push(clock);
      snapshots.push(JSON.parse(JSON.stringify(state)) as PersistedState);
    },
  };
  let tokenSeq = 0;
  const cards: CardBuilders = createCardBuilders(() => clock);
  const session = await createSession({
    ownerOpenId: "ou_owner",
    store,
    orca,
    feishu: feishu.port,
    cards,
    shell: opts.shell ?? fakeShell(),
    defaultCwd: "/tmp",
    shellPollMs: 4,
    cardWriteIntervalMs: 1,
    now,
    newToken: () => `tok${(tokenSeq += 1)}`.padEnd(16, "x"),
  });
  const stopTicks = orca.onTick((tick: TickEvent) => session.postTick(tick));
  const drive = {
    /** 时间前进一拍：回复卡节流、finalWait 递减都靠它。 */
    advance(ms = 1): void { clock += ms; },
    /**
     * 微任务排空：效果被 gate 按住时 idle() 永不返回（挂住的效果不算回投），
     * 这种场景用它把已投递的事件处理到挂起点。
     */
    async flush(rounds = 30): Promise<void> {
      for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    },
    async text(text: string, id?: string): Promise<string> {
      const messageId = id ?? nextId("om");
      await session.handleText({ messageId, chatId: CHAT, text });
      await session.idle();
      return messageId;
    },
    /**
     * 投递文字但不等待 idle：效果被 gate 按住时 idle 不会返回，这种场景配合 flush 用。
     */
    post(text: string, id?: string): string {
      const messageId = id ?? nextId("om");
      void session.handleText({ messageId, chatId: CHAT, text });
      return messageId;
    },
    async card(action: CardAction, messageId = "card_0", chatId = CHAT): Promise<CardResponse> {
      const pending = session.handleCardAction({ messageId, chatId, action });
      await session.idle();
      return await pending;
    },
    /**
     * 投递卡片动作并返回响应 Promise，不等待 idle：效果被 gate 按住时用。
     */
    postCard(action: CardAction, messageId = "card_0", chatId = CHAT): Promise<CardResponse> {
      return session.handleCardAction({ messageId, chatId, action });
    },
    /** 一个成功的轮询周期，带这一周期的变化。 */
    async tick(...changes: Parameters<FakeOrca["emit"]>): Promise<void> {
      orca.emit(...changes);
      await session.idle();
    },
    async tickFailed(): Promise<void> {
      orca.emitFailed();
      await session.idle();
    },
    async startup(): Promise<void> {
      session.postStartup();
      await session.idle();
    },
    async close(): Promise<void> {
      await stopTicks();
      await session.close();
    },
    /** 之后写盘是否失败（第 11 条：切换写盘失败后重试）。 */
    setSaveFails: (v: boolean) => { saveFails = v; },
    persisted,
    saved,
    snapshots,
    /** 最近一次写盘的快照（没有写过盘时为 null）。 */
    lastSnapshot: () => snapshots.at(-1) ?? null,
  };
  return { orca, feishu, session, drive, persisted };
}

/** 绑定终端/Chat 的持久状态：直接预置，跳过选择卡流程（选择卡另有测试）。 */
function boundPersisted(target: Target, queue: Record<string, Array<{ id: string; text: string; at: number; forAgent?: boolean }>> = {}): Partial<PersistedState> {
  return {
    binding: { chatId: CHAT, openId: "ou_owner", target, bindingRevision: 1, pickerMessageId: null, pickerRevision: 0, pickerWorkspaceId: null },
    queue,
  };
}

afterEach(() => { vi.restoreAllMocks(); });

// ───────── 验收：Chat 回合 ─────────

describe("Chat：选中与回合判定", () => {
  beforeEach(() => { counter = 0; });

  it("选中已结束的空闲 Chat：第一次读取只作基线，不发旧回合的卡和提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn({ turn: { turnId: "old", state: "completed", outcome: "success" }, items: [{ itemId: "a", kind: "assistant", text: "旧回合的正文" }] })];
    await driveStartupAndTick(t);
    // 没有任何回复卡，也没有提醒。
    expect(t.feishu.cards).toHaveLength(0);
    expect(t.feishu.lines()).toEqual([]);
    // 再读一次：仍是旧回合（stateStartedAt 没变），也不提醒。
    await t.drive.tick();
    expect(t.feishu.cards).toHaveLength(0);
    await t.drive.close();
  });

  it("绑定后第一次读取前发消息：按忙入队；读到基线后空闲才发出，回复卡与提醒属于新回合", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn({ working: false, turn: null }),           // 基线：空闲、无回合
      chatTurn({ working: false, turn: null }),           // 发送后仍未观察到（队列不推进：写入后由 tick 推进）
      chatTurn({ working: true, turn: { turnId: "new", state: "running" }, items: [{ itemId: "n", kind: "assistant", text: "新回合回答" }] }),
      chatTurn({ turn: { turnId: "new", state: "completed", outcome: "success" }, items: [{ itemId: "n", kind: "assistant", text: "新回合回答" }] }),
    ];
    await t.drive.startup();
    // 探测（available）→ 读回合（基线）。
    await t.drive.tick();
    expect(t.feishu.lines()).toEqual([]);
    // 状态已知且空闲：手发直发。
    await t.drive.text("第一条");
    expect(t.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]);
    // 新回合在下一个周期被观察到：回复卡属于新回合，正文是它的。
    await t.drive.tick();
    expect(t.feishu.cardText(0)).toContain("新回合回答");
    // 回合结束：提醒一次（手发的“已受理”是现有回复，与提醒并存）。
    await t.drive.tick();
    expect(t.feishu.lines()).toEqual(["Orca 已受理（非任务完成），进展将在回复卡显示。", "chat-chat-sess-1 · 已完成"]);
    await t.drive.close();
  });

  it("切回正在运行的 Chat：queue 与 queue 模式的手发都不进入当前回合；steer 按语义直发", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })];
    await driveStartupAndTick(t);
    // 选中一个正在跑的 Chat：第一次读取只作基线，不开“处理中”卡。
    expect(t.feishu.cards).toHaveLength(0);
    // 默认 queue：入队，不发送。
    await t.drive.text("排队的一条");
    expect(t.orca.sentChats).toEqual([]);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["排队的一条"]);
    // steer：状态已知、写槽空闲 → 直发（Orca 注入当前回合）。
    t.drive.persisted.sendBehavior = "steer";
    await t.drive.text("插入的一条");
    expect(t.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "插入的一条" }]);
    await t.drive.close();
  });

  it("启动后、启动核对完成前收到文字：按忙处理入队", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    let releaseRead: (() => void) | undefined;
    t.orca.chatReadGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    void t.drive.startup(); // 启动核对挂住：idle 不会返回，用 flush 推进
    await t.drive.flush();
    t.drive.post("早到的消息");
    await t.drive.flush();
    expect(t.orca.sentChats).toEqual([]);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["早到的消息"]);
    expect(t.feishu.lines()).toEqual(["正在读取会话状态，消息已排队，读取完成后本轮结束后发送。"]);
    releaseRead?.();
    await t.drive.flush();
    await t.drive.close();
  });

  it("启动核对与 tick 的读取共用读槽：不会并行登记两次", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    let releaseRead: (() => void) | undefined;
    t.orca.chatReadGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    void t.drive.startup(); // 启动核对在途（读槽被占）
    await t.drive.flush();
    void t.drive.tick();    // tick 的读取被读槽挡住（不 await：效果挂着 idle 不返回）
    await t.drive.flush();
    expect(t.orca.chatTurnCalls).toBe(1);
    releaseRead?.();
    await t.drive.flush();
    await t.drive.close();
  });

  it("启动核对结果迟到，绑定已切到 B：只结清本操作，不改 B 的视图", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    let releaseRead: (() => void) | undefined;
    t.orca.chatReadGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    // 真实进程里 orca.start() 的第一个 tick 早于 startup（只更新连通与可用性）。
    await t.drive.tick();
    void t.drive.startup();
    await t.drive.flush();
    // 期间切到别的终端 B（短卡切换，无需选择卡）。
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }));
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    // 现在放开被按住的启动核对：迟到的结果不改 B 的绑定与视图。
    releaseRead?.();
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("启动时 Chat 一直读不到状态：连续 3 个成功轮询后提示一次，不随重试清零", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.chatTurns = [new Error("agent_session_journal_unreadable: broken")];
    await driveStartupAndTick(t);
    expect(t.feishu.lines()).toEqual([]);
    await t.drive.tick();
    await t.drive.tick();
    // 第三个连续失败：提示一次。
    await t.drive.tick();
    expect(t.feishu.lines()).toEqual(["读取会话状态失败（agent_session_journal_unreadable），排队的消息暂不发送，请到 Orca 查看"]);
    // 再失败不重复提示。
    await t.drive.tick();
    expect(t.feishu.lines()).toHaveLength(1);
    await t.drive.close();
  });

  it("消息去重：同一条飞书消息重投不会转发两次", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn()];
    await driveStartupAndTick(t);
    await t.drive.text("只发一次", "om_dedup");
    await t.drive.text("只发一次", "om_dedup");
    expect(t.orca.sentChats).toHaveLength(1);
    await t.drive.close();
  });
});

async function driveStartupAndTick(t: Awaited<ReturnType<typeof makeSession>>): Promise<void> {
  await t.drive.startup();
  await t.drive.tick();
}

// ───────── 验收：Chat 发送方式与队列 ─────────

describe("Chat：忙时处置与队列推进", () => {
  beforeEach(() => { counter = 0; });

  async function chatBound(t: Awaited<ReturnType<typeof makeSession>>, turns: ChatTurnView[]): Promise<void> {
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [...turns];
    await driveStartupAndTick(t);
  }

  it("busy 时 queue 入队；空闲后（tick 末尾的推进）自动发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    // 启动与 tick 各读一次都用 working：手发时仍忙，入队。
    await chatBound(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } }), chatTurn({ working: true, turn: { turnId: "run", state: "running" } }), chatTurn()]);
    await t.drive.text("排队消息");
    expect(t.orca.sentChats).toEqual([]);
    // 回合结束（working 落下）：tick 末尾推进队列。
    await t.drive.tick();
    expect(t.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "排队消息" }]);
    // 队列清空、在途也清了。
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    await t.drive.close();
  });

  it("出队写盘失败：不发送，消息留在队首，提示一次", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })];
    await driveStartupAndTick(t);
    await t.drive.text("要发的消息");
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeDefined();
    // 关掉这个实例，换一个写盘失败的：同一份持久状态。
    await t.drive.close();
    const failing = await makeSession({ persisted: t.drive.persisted, saveFails: true });
    failing.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    failing.orca.chatTurns = [chatTurn()];
    await driveStartupAndTick(failing);
    // 出队受理 → 写盘失败 → 放回队首、退避、提示一次。
    expect(failing.orca.sentChats).toEqual([]);
    expect(failing.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["要发的消息"]);
    expect(failing.feishu.lines()).toContain("状态写盘失败，排队的消息暂停发送");
    await failing.drive.close();
  });

  it("发送结果 not_connected：放回队首，至少等下一个成功 tick 再试", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await chatBound(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } }), chatTurn({ working: true, turn: { turnId: "run", state: "running" } }), chatTurn()]);
    await t.drive.text("重试的消息");
    t.orca.chatSendResults = [{ ok: false, reason: "not_connected" }];
    await t.drive.tick();   // 回合结束 → 出队 → 发送失败
    expect(t.orca.sentChats).toHaveLength(1);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["重试的消息"]);
    expect(t.feishu.lines().at(-1)).toBe("排队的消息还没发出：Orca 暂时不可用。仍保留在队列中，稍后自动再试；/queue 可查看或清空。");
    // 失败的周期不算：退避没解除。
    await t.drive.tickFailed();
    await t.drive.tick();   // 下一个成功周期解除退避 → 重发成功
    expect(t.orca.sentChats).toHaveLength(2);
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    await t.drive.close();
  });

  it("Chat 接口不可用：手发拒绝（固定文案），出队也不派发", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET), chatAvailability: "unreachable" });
    await chatBound(t, [chatTurn()]);
    await t.drive.text("发不出去");
    expect(t.orca.sentChats).toEqual([]);
    // 启动核对先提示过一次“只读”，手发被拒绝的固定文案是最后一条。
    expect(t.feishu.lines().some((l) => l.includes("上次绑定的 Chat 现在只读"))).toBe(true);
    expect(t.feishu.lines().at(-1)).toBe("暂时连不上 Orca 的 Chat 接口，请稍后再试。");
    await t.drive.close();
  });

  it("steer 下第一条在途、第二条到达、再 /close：第二条入队，/close 当场拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "steer";
    let releaseSend: (() => void) | undefined;
    t.orca.chatSendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    await chatBound(t, [chatTurn()]);
    t.drive.post("第一条");
    await t.drive.flush();
    expect(t.orca.sentChats).toHaveLength(1);
    // 写槽被占：steer 的第二条按普通消息入队。
    t.drive.post("第二条");
    await t.drive.flush();
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["第二条"]);
    // /close 在写槽被占时当场拒绝。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("正在发送，稍后再关");
    releaseSend?.();
    await t.drive.tick();
    await t.drive.close();
  });

  it("出队后、发送结果回来前切走：发送结果仍清理在途记录、按结果放回", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn({ working: true, turn: { turnId: "run", state: "running" } }),
      chatTurn({ working: true, turn: { turnId: "run", state: "running" } }),
      chatTurn(),
    ];
    await driveStartupAndTick(t);
    await t.drive.text("出队的");
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["出队的"]);
    // 回合结束触发出队；发送被按住。
    let releaseSend: (() => void) | undefined;
    t.orca.chatSendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    t.orca.chatSendResults = [{ ok: false, reason: "not_connected" }];
    void t.drive.tick();
    await t.drive.flush();
    // 发送在途时切到终端 B。
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }));
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    // 结果回来：仍按结果结清，消息放回 A 的队首。
    releaseSend?.();
    await t.drive.flush();
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["出队的"]);
    expect(t.feishu.lines().some((l) => l.includes("排队的消息还没发出"))).toBe(true);
    await t.drive.close();
  });
});

// ───────── 验收：Chat 打断 ─────────

describe("Chat：打断", () => {
  beforeEach(() => { counter = 0; });

  it("interrupt：消息先入队首再取消；受理时是 A、执行时已是 B → 取消带 A 的 turnId", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    await t.drive.text("打断消息");
    // 取消带受理时 pin 下来的 turnId。
    expect(t.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "A" }]);
    // 消息在队首。
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["打断消息"]);
    await t.drive.close();
  });

  it("interrupt：取消成功后等受理回合结束；换了新回合 B 在跑也算生效，消息等 B 结束后发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    await t.drive.text("打断消息");
    expect(t.orca.cancels).toHaveLength(1);
    // 下一次读取：A 已结束、B 已开跑 → 打断生效（清等待），B 在跑 → 消息仍不出队。
    t.orca.chatTurns = [chatTurn({ working: true, turn: { turnId: "B", state: "running" } })];
    await t.drive.tick();
    expect(t.orca.sentChats).toEqual([]);
    // B 结束后空闲：消息发出。
    t.orca.chatTurns = [chatTurn()];
    await t.drive.tick();
    expect(t.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "打断消息" }]);
    await t.drive.close();
  });

  it("interrupt：没有回合 turnId 时只入队，不取消", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    // working 为真但 latestTurn 是旧的：R1 的 currentTurnId 取 null → 只入队。
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: null })]);
    await t.drive.text("没有回合");
    expect(t.orca.cancels).toEqual([]);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["没有回合"]);
    expect(t.feishu.lines()).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
    await t.drive.close();
  });

  it("interrupt：取消没成（cancelled:false）→ 清等待并提示；消息仍在队首", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    t.orca.cancelResults = [{ ok: true, cancelled: false }];
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    await t.drive.text("打断消息");
    expect(t.feishu.lines()).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["打断消息"]);
    // 回合还在跑：消息不出队。
    await t.drive.tick();
    expect(t.orca.sentChats).toEqual([]);
    await t.drive.close();
  });

  it("/queue clear 同时清掉打断等待", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    await t.drive.text("打断消息");
    // 打断已受理（取消发出、等待计数中）。
    expect(t.orca.cancels).toHaveLength(1);
    await t.drive.text("/queue clear");
    expect(t.feishu.lines().at(-1)).toBe("已清空 1 条排队消息。");
    // 打断等待清了：下一次周期不再计数（不再发“打断没有生效”）。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    expect(t.feishu.lines().filter((l) => l.includes("打断没有生效，已排队，本轮结束后发送。"))).toHaveLength(0);
    await t.drive.close();
  });

  it("interrupt：受理后切到别的目标：消息留在原目标的队首", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    await t.drive.text("打断消息");
    expect(t.orca.cancels).toHaveLength(1);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["打断消息"]);
    // 切到终端 B：打断等待随绑定替换而结束，消息仍在 A 的队首。
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }));
    await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["打断消息"]);
    await t.drive.close();
  });
});

async function driveStartupAndTickWith(t: Awaited<ReturnType<typeof makeSession>>, turns: ChatTurnView[]): Promise<void> {
  t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
  t.orca.chatTurns = [...turns];
  await driveStartupAndTick(t);
}

// ───────── 验收：/close ─────────

describe("Chat：/close", () => {
  beforeEach(() => { counter = 0; });

  it("/close 成功：解绑、丢队列、回选择卡；关闭成功后不再往它发任何东西", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "q1", text: "排队中", at: 1 }] }) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })]);
    await t.drive.text("/close");
    expect(t.orca.closedChats).toEqual([CHAT_SESSION]);
    // 结果回来：解绑、丢队列、回选择卡。
    await t.drive.tick();
    expect(t.drive.persisted.binding?.target).toBeNull();
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    expect(t.feishu.lines().at(-1)).toContain("已关闭当前 Chat，已解除绑定");
    expect(t.feishu.cards.at(-1)?.card).toBeDefined();
    await t.drive.close();
  });

  it("/close 期间手发（queue、steer、interrupt）一律拒绝；关闭中重复 /close 提示稍候", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn()]);
    let releaseClose: (() => void) | undefined;
    t.orca.closeChatGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.orca.closedChats).toEqual([CHAT_SESSION]);
    // 三种方式都拒绝（closing 占着写槽）。
    t.drive.post("queue 的");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("这个 Chat 正在关闭，消息未发送。");
    t.drive.persisted.sendBehavior = "steer";
    t.drive.post("steer 的");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("这个 Chat 正在关闭，消息未发送。");
    t.drive.persisted.sendBehavior = "interrupt";
    t.drive.post("interrupt 的");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("这个 Chat 正在关闭，消息未发送。");
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    // 关闭中再发 /close：提示稍候。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("这个 Chat 正在关闭，请稍候。");
    releaseClose?.();
    await t.drive.tick();
    await t.drive.close();
  });

  it("在 A 上 /close、期间切到 B：关闭的是 A，不动 B；A 的队列被丢掉", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "qa", text: "A 的排队", at: 1 }] }) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })]);
    let releaseClose: (() => void) | undefined;
    t.orca.closeChatGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    t.drive.post("/close");
    await t.drive.flush();
    // 期间切到终端 B（短卡切换）。
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }));
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    // A 的关闭结果回来：A 的队列丢掉，绑定不动（还是 B）。
    releaseClose?.();
    await t.drive.flush();
    await t.drive.tick();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    expect(t.feishu.lines().at(-2)).toContain("已关闭当前 Chat；当前已绑定别的目标，没有改动它。");
    await t.drive.close();
  });

  it("/close 结果不确定：丢弃队列并列出；之后迟到的切换核对不能选中它", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "q1", text: "第一条", at: 1 }] }) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })]);
    t.orca.closeChatResults = [{ ok: false, reason: "unknown" }];
    await t.drive.text("/close");
    await t.drive.tick();
    expect(t.drive.persisted.binding?.target).toBeNull();
    expect(t.drive.persisted.queue[CHAT_KEY]).toBeUndefined();
    expect(t.feishu.lines().at(-1)).toContain("关闭结果不确定，已解除绑定，丢掉 1 条排队消息：第一条");
    // 已关闭的 Chat 不能再被切换核对选中（短卡切换，不经过选择卡校验）。
    const back = await t.drive.card({ action: "switch_chat", worktreeId: WORKTREE, sessionId: CHAT_SESSION }, "picker-card");
    expect(back).toMatchObject({ toast: { type: "warning" } });
    await t.drive.close();
  });

  it("/close 关不掉（not_connected）：绑定与队列都保留", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "q1", text: "保住的", at: 1 }] }) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "run", state: "running" } })]);
    t.orca.closeChatResults = [{ ok: false, reason: "not_connected" }];
    await t.drive.text("/close");
    await t.drive.tick();
    expect(t.drive.persisted.binding?.target).toEqual(CHAT_TARGET);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["保住的"]);
    expect(t.feishu.lines().at(-1)).toContain("没能关闭这个 Chat：暂时连不上 Orca 的 Chat 接口，请稍后再试。绑定保留。");
    await t.drive.close();
  });
});

// ───────── 验收：切换 ─────────

describe("切换", () => {
  beforeEach(() => { counter = 0; });

  it("切换核对进行中手发文字：回“切换中”，不发送", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn()]);
    // 从短卡发起切换（核对在途，freshGate 永不放行）。
    t.orca.freshGate = new Promise(() => undefined);
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    // 切换中手发。
    t.drive.post("切换中的消息");
    await t.drive.flush();
    expect(t.orca.sentChats).toEqual([]);
    expect(t.feishu.lines().at(-1)).toBe("切换中：此消息未发送，请切换后重发。");
    await t.drive.close();
  });

  it("新的切换取代旧的：先点 B 再点 C，B 的结果回来只结清；C 照常采纳", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn()]);
    // 快照里有两个终端。
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }), terminal({ paneKey: "tab-c:leaf-c", handle: "term_c" }));
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }), terminal({ paneKey: "tab-c:leaf-c", handle: "term_c" })]);
    // 先点 B（核对按住），再点 C（取代 B）。
    let releaseB: (() => void) | undefined;
    t.orca.freshGates = [new Promise<void>((resolve) => { releaseB = resolve; })];
    const b = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    const c = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-c:leaf-c" }, "picker-card");
    await t.drive.flush();
    // C 的核对先完成：采纳 C。
    expect(await c).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-c:leaf-c" });
    // B 的迟到结果：只结清，不动 C。
    releaseB?.();
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-c:leaf-c" });
    expect(await b).toMatchObject({ toast: { type: "info" } });
    await t.drive.close();
  });

  it("选择卡的校验：旧 revision 的点击被拒；未绑定的文字回选择卡", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([])];
    await t.drive.text("你好");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    expect(t.feishu.cards.at(-1)?.card).toBeDefined();
    const stale = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: 0 }, "card_0");
    expect(stale).toMatchObject({ toast: { type: "warning" } });
    await t.drive.close();
  });
});

// ───────── 验收：审批与提问 ─────────

describe("Chat：审批与提问", () => {
  beforeEach(() => { counter = 0; });

  const approval: ChatRequest = {
    itemId: "ap1", revision: 5, kind: "approval", toolName: "Bash", description: "跑命令",
    detail: "touch x", options: [{ id: "approve", label: "允许" }, { id: "deny", label: "拒绝" }],
  };

  it("读回合后有待处理请求：接续读请求列表并发卡；点击后写回“已允许”", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn({ actionablePromptIds: ["ap1"] })]);
    t.orca.chatRequestScripts = [[approval]];
    await t.drive.tick();
    // 审批卡发出来了（approval 的 label 是选项）。
    const card = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(card.card)).toContain("Bash");
    expect(JSON.stringify(card.card)).toContain("允许");
    // 点击第一个选项（token 是注入的 tok1…）。
    const token = (JSON.stringify(card.card).match(/tok1x*/) ?? [""])[0]!.replace(/[^a-z0-9]/g, "");
    const response = await t.drive.card({ action: "chat_option", t: token.padEnd(16, "x") }, card.messageId);
    expect(t.orca.approvals).toEqual([{ sessionId: CHAT_SESSION, itemId: "ap1", revision: 5, optionId: "approve" }]);
    expect(response).toMatchObject({ toast: { type: "success", content: "已允许" } });
    // 卡片写成“已处理”。
    expect(t.feishu.updateText()).toContain("已允许");
    await t.drive.close();
  });

  it("审批卡发卡途中切换：刚发出的卡收到 messageId 后置过期", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn({ actionablePromptIds: ["ap1"] })]);
    t.orca.chatRequestScripts = [[approval]];
    // 发卡按住：发卡在途时发生切换。
    let releaseCard: (() => void) | undefined;
    const originalSend = t.feishu.port.sendCard;
    t.feishu.port.sendCard = async (chatId, card) => {
      await new Promise<void>((resolve) => { releaseCard = resolve; });
      return originalSend(chatId, card);
    };
    t.orca.chatTurns = [chatTurn({ actionablePromptIds: ["ap1"] })];
    void t.drive.tick();
    await t.drive.flush();
    // 切到终端 B（短卡切换）。
    t.orca.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }));
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    // 现在放开被按住的发卡：迟到的 messageId 回来后立即把这张卡置过期。
    releaseCard?.();
    await t.drive.flush();
    expect(t.feishu.updates.at(-1)).toBeDefined();
    expect(t.feishu.updateText()).toContain("会话已切换");
    await t.drive.close();
  });

  it("请求读取不倒序：回合读取还在途时接续的请求读取不会被跳过", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn({ actionablePromptIds: ["ap1"] })];
    await driveStartupAndTick(t);
    // 启动读取与这次 tick 读取各接续一次请求读取，两次都不并行、不倒序。
    expect(t.orca.chatRequestCalls).toBe(2);
    t.orca.chatRequestScripts = [[approval]];
    await t.drive.tick();
    expect(t.feishu.cards.length).toBeGreaterThanOrEqual(1);
    await t.drive.close();
  });
});

// ───────── 验收：终端 ─────────

describe("终端：发送与回合", () => {
  beforeEach(() => { counter = 0; });

  function termHarness(persisted: Partial<PersistedState> = {}) {
    return makeSession({ persisted: boundPersisted(TERM_TARGET, (persisted as { queue?: Record<string, unknown[]> }).queue as never) });
  }

  async function bindTerm(t: Awaited<ReturnType<typeof makeSession>>, row: TerminalSummary): Promise<void> {
    t.orca.workspaces = [workspace([row])];
    await driveStartupAndTick(t);
  }

  it("短回合 done→done：send 之后的周期识别为本轮结束，提醒一次", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    await t.drive.text("短回合");
    expect(t.orca.sends).toHaveLength(1);
    // 发送后快照一直是 done、时间与正文更新了：按本轮结束收尾。
    t.orca.setRow(terminal({ paneKey: PANE, stateStartedAt: T0 + 100, lastAssistantMessage: "短回答" }));
    await t.drive.tick();
    // done→done（hadSent）算结束：最终卡与提醒（“已受理”是这次手发的回复）。
    expect(t.feishu.lines()).toEqual(["Orca 已受理（非任务完成），进展将在回复卡显示。", "title-tab-1:leaf-1 · 已完成"]);
    await t.drive.close();
  });

  it("终端核对自身触发的轮询看到 done→done 不当作结束（手发时 sent 已设置、但收尾只认变化）", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    await t.drive.text("正常一条");
    expect(t.orca.sends).toHaveLength(1);
    // done→done 没有新正文、时间没变：不提醒（等正文回填或画面兜底）。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    // 等满回填周期后走画面兜底。
    t.orca.screen = ["画面兜底"];
    await t.drive.tick();
    expect(t.feishu.lines()).toEqual(["Orca 已受理（非任务完成），进展将在回复卡显示。", "title-tab-1:leaf-1 · 已完成"]);
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("画面兜底");
    await t.drive.close();
  });

  it("终端发送结果 not_found：提示且不重发；绑定丢失回选择卡", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    // 发消息前终端从快照里消失（worktree 被删）：核对判它不存在。
    t.orca.workspaces = [];
    t.orca.terminals.delete(WORKTREE);
    await t.drive.text("发给不存在终端的消息");
    expect(t.orca.sends).toHaveLength(0);
    expect(t.drive.persisted.binding?.target).toBeNull();
    expect(t.feishu.lines().join("\n")).toContain("绑定的终端已不存在");
    expect(t.feishu.cards.at(-1)?.card).toBeDefined();
    await t.drive.close();
  });

  it("出队写盘失败：终端出队在核对通过、写盘成功才派发（写盘失败放回队首）", async () => {
    const t = await termHarness({ queue: {} });
    await bindTerm(t, terminal({ paneKey: PANE, state: "working" }));
    await t.drive.text("排队的");
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队的"]);
    await t.drive.close();
    const failing = await makeSession({ persisted: t.drive.persisted, saveFails: true });
    failing.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(failing);
    // 回合结束 → 出队 → 核对通过 → 写盘失败 → 放回队首。
    expect(failing.orca.sends).toEqual([]);
    expect(failing.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队的"]);
    expect(failing.feishu.lines()).toContain("状态写盘失败，排队的消息暂停发送");
    await failing.drive.close();
  });

  it("普通 shell 连发两条：第二条在第一条 CLI 调用返回前入队，之后照常发出", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    // 第一条发出：send 被按住，仍在途。
    let release!: () => void;
    t.orca.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.drive.post("echo one");
    await t.drive.flush();
    // 第二条到达：写槽被占 → 入队。
    t.drive.post("echo two");
    await t.drive.flush();
    expect(t.drive.persisted.queue["tab-new:leaf-new"]?.map((m) => m.text)).toEqual(["echo two"]);
    release();
    await t.drive.flush();
    // 出队照常发给这个普通 shell（不要求 agent 行）。
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue["tab-new:leaf-new"]).toBeUndefined();
    await t.drive.close();
  });

  it("Esc 打断：状态离开 working 后清等待，消息按出队发出", async () => {
    const t = await termHarness();
    t.drive.persisted.sendBehavior = "interrupt";
    await bindTerm(t, terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }));
    await t.drive.text("要打断的");
    expect(t.orca.keys).toEqual([{ ref: expect.objectContaining({ paneKey: PANE }), key: "esc" }]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["要打断的"]);
    // Esc 生效：状态离开 working。
    t.orca.setRow(terminal({ paneKey: PANE }));
    await t.drive.tick();
    // 打断等待清了、终端空闲：消息发出。
    expect(t.orca.sends.map((s) => s.text)).toEqual(["要打断的"]);
    await t.drive.close();
  });
});

describe("终端：按键", () => {
  beforeEach(() => { counter = 0; });

  it("连按 ↓ ↓ Enter：依次发出，一次只发一个", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const row = terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 });
    t.orca.workspaces = [workspace([row])];
    t.orca.screen = ["提示画面"];
    await driveStartupAndTick(t);
    // 需要处理卡在 tick 的 readScreen 后发出来。
    expect(t.feishu.cards.length).toBeGreaterThanOrEqual(1);
    const attention = t.feishu.cards.at(-1)!;
    const sendKeyAction = (key: TerminalKey): CardAction => ({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key });
    // 连按三个键：每个都受理（点击时提示没变）。
    await t.drive.card(sendKeyAction("down"), attention.messageId);
    await t.drive.card(sendKeyAction("down"), attention.messageId);
    await t.drive.card(sendKeyAction("enter"), attention.messageId);
    expect(t.orca.keys.filter((k) => k.key !== "esc").map((k) => k.key)).toEqual(["down", "down", "enter"]);
    // 发完键重读画面，卡片更新（写槽在读画面结束后释放）。
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    await t.drive.close();
  });

  it("桌面已处理提示 A 并弹出 B：旧卡按键不发，回“提示已变化”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const rowA = terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 });
    t.orca.workspaces = [workspace([rowA])];
    t.orca.screen = ["提示 A"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    // 提示换成 B（时刻也变了）。
    t.orca.setRow(terminal({ paneKey: PANE, state: "blocked", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    // 旧卡上的按键：stateStartedAt 对不上 → 不发。
    const r = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: "enter" }, attention.messageId);
    expect(r).toMatchObject({ toast: { type: "warning", content: "提示已变化，请看最新的卡" } });
    expect(t.orca.keys.filter((k) => k.key !== "esc")).toEqual([]);
    await t.drive.close();
  });

  it("终端 /close 期间手发：拒绝；写槽被核对占着时 /close 也当场拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    let releaseFresh: (() => void) | undefined;
    t.orca.freshGate = new Promise<void>((resolve) => { releaseFresh = resolve; });
    t.drive.post("占住写槽的");
    await t.drive.flush();
    // 手发核对在途（占写槽）：/close 被拒。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("正在发送，稍后再关");
    releaseFresh?.();
    await t.drive.flush();
    await t.drive.tick();
    // 手发完成，写槽空出来：这次 /close 受理。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.orca.closed).toEqual(["term_1"]);
    await t.drive.close();
  });
});

// ───────── 验收：/shell 与会话操作交错 ─────────

describe("/shell", () => {
  beforeEach(() => { counter = 0; });

  it("/shell pwd：启动、结果卡发回；重启后照样跟进，状态文件里 shellJobs 与队列并存", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/behavior interrupt");
    // 会话状态（队列空）与 shell 任务（持久）并存。
    await t.drive.text("/shell pwd");
    const jobs = t.drive.persisted.shellJobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.command).toBe("pwd");
    await t.drive.close();
    // 模拟重启：任务还没结束，轮询定时器转起来，poll 到结束就补发结果卡。
    const finished: ShellJob = { ...jobs[0]!, endedAt: T0 + 1, exitCode: 0, notified: false };
    const third = await makeSession({
      persisted: t.drive.persisted,
      shell: {
        start: async (i) => ({ id: i.id, command: i.command, cwd: i.cwd, chatId: i.chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 1, logPath: "/tmp/x.log", notified: false }),
        poll: async () => finished,
        readTail: async () => "/tmp",
        kill: async () => {},
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(third.feishu.cards.length).toBeGreaterThan(0);
    expect(JSON.stringify(third.feishu.cards.at(-1)!.card)).toContain("pwd");
    await third.drive.close();
  });

  it("危险命令先出确认卡；点确认才执行，取消则不执行", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([])];
    await t.drive.text("/shell rm -rf /tmp/some-dir");
    expect(t.drive.persisted.shellPending?.command).toBe("rm -rf /tmp/some-dir");
    expect(t.feishu.cards.length).toBe(1);
    expect(JSON.stringify(t.feishu.cards[0]!.card)).toContain("删除文件");
    const deny = await t.drive.card({ action: "shell_cancel", id: t.drive.persisted.shellPending?.id ?? "" }, "card_0");
    expect(deny).toMatchObject({ toast: { type: "success", content: "已取消" } });
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(t.drive.persisted.shellJobs).toHaveLength(0);
    await t.drive.close();
  });
});

// ───────── 验收：写盘失败与效果异常 ─────────

describe("写盘失败与效果异常", () => {
  beforeEach(() => { counter = 0; });

  it("写盘失败：执行器继续运行，槽被释放，无永久忙", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET), saveFails: true });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn()];
    await driveStartupAndTick(t);
    // 手发：deliveries 写盘失败照常发送。
    await t.drive.text("写盘失败也照发");
    expect(t.orca.sentChats.map((s) => s.text)).toEqual(["写盘失败也照发"]);
    // 忙起来，第二条入队（写盘失败不影响内存队列）。
    t.orca.chatTurns = [chatTurn({ working: true, turn: { turnId: "run", state: "running" } }), chatTurn()];
    await t.drive.tick();
    await t.drive.text("排队的");
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["排队的"]);
    // 回合结束：出队那一步写盘失败 → 不发送、放回队首、提示一次。
    await t.drive.tick();
    expect(t.orca.sentChats.map((s) => s.text)).toEqual(["写盘失败也照发"]);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["排队的"]);
    expect(t.feishu.lines()).toContain("状态写盘失败，排队的消息暂停发送");
    await t.drive.close();
  });

  it("效果抛错：按 unknown 结清，槽释放，执行器继续", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn()];
    await driveStartupAndTick(t);
    const original = t.orca.sendChat.bind(t.orca);
    t.orca.sendChat = async () => { throw new Error("rpc exploded"); };
    await t.drive.text("会炸的消息");
    expect(t.feishu.lines()).toContain("发送结果不确定，请到 Orca 核对，未自动重发");
    t.orca.sendChat = original;
    // unknown 保留了 sent 继续观察；观察期过后槽与状态都正常，下一条能发。
    for (let i = 0; i < 5; i++) await t.drive.tick();
    await t.drive.text("恢复后的一条");
    expect(t.orca.sentChats.map((s) => s.text)).toEqual(["恢复后的一条"]);
    await t.drive.close();
  });
});

// ───────── 命令杂项 ─────────

describe("命令与只读查询", () => {
  beforeEach(() => { counter = 0; });

  it("/behavior 查看与切换；/queue 查看与清空", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "第一条", at: 1 }, { id: "q2", text: "第二条", at: 2 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working" })])];
    await driveStartupAndTick(t);
    await t.drive.text("/behavior");
    expect(t.feishu.lines().at(-1)).toContain("忙时新消息的处理方式");
    await t.drive.text("/behavior steer");
    expect(t.feishu.lines().at(-1)).toBe("已切换为：插入（直接发到正在跑的终端）");
    await t.drive.text("/queue");
    expect(t.feishu.lines().at(-1)).toContain("排队中 2 条");
    await t.drive.text("/queue clear");
    expect(t.feishu.lines().at(-1)).toBe("已清空 2 条排队消息。");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("/history（终端）：发历史卡；/overview 与 /status 不改绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    t.orca.transcript = [{ role: "user", text: "问", tools: [] }, { role: "assistant", text: "答", tools: ["Bash"] }];
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    const historyCard = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(historyCard.card)).toContain("问");
    // 翻页点击走的是发出来的那张卡。
    await t.drive.card({ action: "history_page", latest: false }, historyCard.messageId);
    await t.drive.text("/overview");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("master");
    await t.drive.text("/status");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("claude");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("/close 未绑定：提示没有可关闭的", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([])];
    await t.drive.text("/close");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，没有可关闭的终端。");
    await t.drive.close();
  });

  it("tick：未绑定终端的回合结束发短卡，同一次只提醒一次", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    // 未绑定的终端结束：短卡 + “切到这个终端”。
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.feishu.cards).toHaveLength(1);
    expect(JSON.stringify(t.feishu.cards[0]!.card)).toContain("轮次已结束");
    // 再来一次同样的变化：不重复提醒。
    t.orca.emit({ key: PANE, previous: terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), next: terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }), worktreeId: WORKTREE });
    await t.drive.tick();
    expect(t.feishu.cards).toHaveLength(1);
    await t.drive.close();
  });
});

// ───────── 补回 R2 删除测试时丢掉的用户可见行为覆盖 ─────────
// 每组对应 /tmp/orca-feishu-chat/R2-TESTS.md 的一项；预期结果取自 7b7c46a 的旧测试。

type T = Awaited<ReturnType<typeof makeSession>>;

/** 会记录 start/poll/kill 的 shell 端口，可手动让任务结束。 */
function recordingShell() {
  const started: Array<{ id: string; command: string; cwd: string; chatId: string }> = [];
  const killed: string[] = [];
  const tails = new Map<string, string>();
  const jobs = new Map<string, ShellJob>();
  let n = 0;
  let pollGate: Promise<void> | null = null;
  /** 按先后取用的多道闸门（kill 的死活确认与定时轮询同时按住时用）。 */
  const pollGates: Promise<void>[] = [];
  let pollCalls = 0;
  const port: ShellPort = {
    start: async (i) => {
      started.push({ ...i });
      const job: ShellJob = { id: i.id, command: i.command, cwd: i.cwd, chatId: i.chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 1000 + (n++), logPath: `/tmp/jobs/${i.id}.log`, notified: false };
      jobs.set(i.id, job);
      return job;
    },
    poll: async (job) => { pollCalls += 1; const gate = pollGates.length > 0 ? pollGates.shift()! : pollGate; if (gate) await gate; return jobs.get(job.id) ?? job; },
    readTail: async (job) => tails.get(job.id) ?? "命令输出",
    kill: async (job) => { killed.push(job.id); },
  };
  const finish = (id: string, code: number, output = "最终输出"): void => {
    const job = jobs.get(id)!;
    jobs.set(id, { ...job, endedAt: T0 + 1, exitCode: code });
    tails.set(id, output);
  };
  return { port, started, killed, tails, jobs, finish, polls: () => pollCalls, setPollGate: (p: Promise<void> | null) => { pollGate = p; }, setPollGates: (ps: Promise<void>[]) => { pollGates.push(...ps); } };
}

/** 卡片里某个 action 的按钮 value（用于取审批/取消 token）。 */
function buttonsOf(card: FeishuCard): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const n of nodes) {
      if (!n || typeof n !== "object") continue;
      const node = n as Record<string, unknown>;
      if (node.tag === "button") {
        const value = (node.behaviors as Array<Record<string, unknown>> | undefined)?.[0]?.value;
        if (value && typeof value === "object") out.push(value as Record<string, unknown>);
      } else if (node.tag === "column_set") {
        for (const c of (node.columns as Array<Record<string, unknown>>) ?? []) walk(c.elements);
      } else if (Array.isArray(node.elements)) walk(node.elements);
    }
  };
  walk((card as unknown as { body?: { elements?: unknown } }).body?.elements);
  return out;
}

/** 最近一张发出或更新过的卡里某个 action 的 token。 */
function tokenOf(t: T, action: "chat_option" | "chat_cancel"): string {
  const cards = [
    ...t.feishu.cards.map((c) => c.card),
    ...t.feishu.updates.map((u) => u.card),
  ];
  for (const card of cards.reverse()) {
    const hit = buttonsOf(card).find((v) => v.action === action);
    if (hit) return hit.t as string;
  }
  throw new Error(`no ${action} token`);
}

/** 两层选择卡：展开 workspace、再点终端。 */
async function selectTerminalTwoLevel(t: T, paneKey = PANE): Promise<void> {
  const b = t.drive.persisted.binding!;
  await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
  await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
}

// 1. 重启时发现在途记录 ─────────

describe("补覆盖：重启与在途记录", () => {
  beforeEach(() => { counter = 0; });

  it("重启时发现在途记录：不重发，提示“可能已经发出”，记录清掉", async () => {
    const base = boundPersisted(TERM_TARGET);
    const t = await makeSession({ persisted: { ...base, inFlight: { [PANE]: { id: "q-x", text: "上次可能已经发出去的一条", at: 1 } } } });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    expect(t.orca.sends).toHaveLength(0);
    expect(t.feishu.lines().join("\n")).toContain("可能已经发出");
    expect(t.drive.persisted.inFlight).toEqual({});
    await t.drive.close();
  });

  it("出队前先把队首移进在途并落盘：发送途中队列里没有它", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "在途的一条", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    let releaseSend: (() => void) | undefined;
    t.orca.sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]?.text).toBe("在途的一条");
    expect(t.drive.persisted.queue[PANE] ?? []).toEqual([]);
    releaseSend?.();
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]).toBeUndefined();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["在途的一条"]);
    await t.drive.close();
  });
});

// 2. /shell ─────────

describe("补覆盖：/shell", () => {
  beforeEach(() => { counter = 0; });

  it("危险命令确认后按原样执行；引号与管道不切碎；cwd 是绑定 workspace 目录", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell git log --oneline | head -3");
    expect(sh.started.at(-1)).toMatchObject({ command: "git log --oneline | head -3", cwd: "/tmp/proj" });
    // 危险命令：先确认，命令原样（含引号与管道）。
    await t.drive.text('/shell rm -rf "/tmp/a b" | cat');
    expect(sh.started).toHaveLength(1);
    const pending = t.drive.persisted.shellPending!;
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("删除文件");
    await t.drive.card({ action: "shell_confirm", id: pending.id }, t.feishu.cards.at(-1)!.messageId);
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(sh.started.at(-1)).toMatchObject({ command: 'rm -rf "/tmp/a b" | cat', cwd: "/tmp/proj" });
    await t.drive.close();
  });

  it("/shell 列出任务、/shell log 看输出、/shell kill 发终止信号", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell sleep 100");
    const id = sh.started[0]!.id;
    await t.drive.text("/shell");
    expect(t.feishu.lines().at(-1)).toContain(`#${id} 运行中`);
    await t.drive.text(`/shell log ${id}`);
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("命令输出");
    await t.drive.text(`/shell kill ${id}`);
    expect(sh.killed).toEqual([id]);
    expect(t.feishu.lines().at(-1)).toContain(`已向 #${id} 发送终止信号`);
    await t.drive.close();
  });

  it("shell 任务结束后结果只发一次，重开也不重复报告", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell ls");
    const id = sh.started[0]!.id;
    sh.finish(id, 2, "boom");
    await new Promise((r) => setTimeout(r, 30));
    const resultCards = (): number => t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("boom")).length;
    expect(resultCards()).toBe(1);
    expect(t.drive.persisted.shellJobs.at(-1)?.notified).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(resultCards()).toBe(1);
    await t.drive.close();
    // 重开：已结束且 notified 的任务不再报告。
    const again = await makeSession({ persisted: t.drive.persisted, shell: sh.port });
    await new Promise((r) => setTimeout(r, 30));
    expect(again.feishu.cards.filter((c) => JSON.stringify(c.card).includes("boom"))).toHaveLength(0);
    await again.drive.close();
  });
});

// 3. 选择卡两层与多终端管理 ─────────

describe("补覆盖：选择卡与多终端管理", () => {
  beforeEach(() => { counter = 0; });

  it("选 workspace → 选终端 → 绑定；运行中的终端不发送任何东西", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.tick();
    await t.drive.text("你好");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    const b = t.drive.persisted.binding!;
    const open = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(open).toMatchObject({ toast: { type: "loading" } });
    expect(t.feishu.updateText()).toContain("Orca · 选择终端");
    const sel = await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(sel).toMatchObject({ toast: { type: "success", content: "已切换" } });
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    expect(t.feishu.updateText()).toContain("Orca · 当前终端");
    expect(t.orca.sends).toHaveLength(0);
    await t.drive.close();
  });

  it("新开终端（普通 shell）绑定后：手发 echo hi 照常送进终端", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-new:leaf-new", handle: "term_new" });
    // 普通 shell 没有 agent 行，不忙：queue 模式下也是直发；端口的 send 自带回车（--enter）。
    await t.drive.text("echo hi");
    expect(t.orca.sends).toEqual([{ ref: { worktreeId: WORKTREE, paneKey: "tab-new:leaf-new", handle: "term_new" }, text: "echo hi" }]);
    await t.drive.close();
  });

  it("目标终端不存在时不切换，保留原绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-9:leaf-9" }, "picker-card");
    expect(r).toMatchObject({ toast: { type: "error" } });
    expect(r.toast.content).toContain("未切换：目标终端不存在");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("同一个 paneKey 换了新句柄：发送前刷新绑定，用新句柄发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.orca.workspaces[0]!.agents = [terminal({ paneKey: PANE, handle: "term_new" })];
    await t.drive.text("用新句柄");
    expect(t.orca.sends.at(-1)).toMatchObject({ ref: { worktreeId: WORKTREE, paneKey: PANE, handle: "term_new" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ handle: "term_new" });
    await t.drive.close();
  });

  it("选择卡：新开终端、启动 agent（终端形态）自动绑定；/new 建 workspace；/sessions 弹卡", async () => {
    // 新开终端。
    const created = await makeSession();
    created.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await created.drive.tick();
    await created.drive.text("hi");
    let b = created.drive.persisted.binding!;
    await created.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await created.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(created.orca.created).toEqual([WORKTREE]);
    expect(created.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-new:leaf-new", handle: "term_new" });
    expect(created.feishu.updateText()).toContain("Orca · 当前终端");
    await created.drive.close();

    // 启动 agent → 终端形态。
    const launched = await makeSession();
    launched.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await launched.drive.tick();
    await launched.drive.text("hi");
    b = launched.drive.persisted.binding!;
    await launched.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await launched.drive.card({ action: "launch_agent", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(launched.feishu.updateText()).toContain("Claude");
    await launched.drive.card({ action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(launched.feishu.updateText()).toContain("以哪种形态启动");
    await launched.drive.card({ action: "pick_surface", surface: "terminal", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(launched.orca.launched).toEqual([{ worktreeId: WORKTREE, agent: "claude" }]);
    expect(launched.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-launch:leaf-launch" });
    await launched.drive.close();

    // /new 与 /sessions。
    const cmd = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    cmd.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(cmd);
    await cmd.drive.text("/new demo");
    expect(cmd.orca.createdWorkspaces).toEqual([{ repoId: "r1", name: "demo" }]);
    expect(cmd.feishu.lines().at(-1)).toBe("已创建 workspace「demo」。发 /sessions 刷新后就能选它。");
    await cmd.drive.text("/sessions");
    expect(JSON.stringify(cmd.feishu.cards.at(-1)!.card)).toContain("Orca · 选择 workspace");
    await cmd.drive.close();
  });
});

// 4. 安全：别的聊天/群聊点击被拒 ─────────

describe("补覆盖：安全", () => {
  beforeEach(() => { counter = 0; });

  it("群聊里点被转发的短卡或选择卡：一律拒绝，绑定不变", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-2:leaf-2", handle: "term_2" })])];
    await driveStartupAndTick(t);
    const short = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-2:leaf-2" }, "picker-card", "chat_group");
    expect(short).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    // 选择卡被转发到群聊：不是已绑定的私聊，一律拒绝。
    await t.drive.text("/sessions");
    const b = t.drive.persisted.binding!;
    const stale = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!, "chat_group");
    expect(stale).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.orca.created).toEqual([]);
    await t.drive.close();
  });
});

// 5. 去重：重投不穿透 ─────────

describe("补覆盖：消息去重", () => {
  beforeEach(() => { counter = 0; });

  it("未绑定、命令期间消费过的消息，重投后不会穿透到终端", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.text("不该发出去", "m-first");
    await t.drive.text("/status", "m-cmd");
    await t.drive.tick();
    await selectTerminalTwoLevel(t);
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    // 重投：已经在去重表里，不再转发。
    await t.drive.text("不该发出去", "m-first");
    await t.drive.text("/status", "m-cmd");
    expect(t.orca.sends).toHaveLength(0);
    await t.drive.close();
  });
});

// 6. agent 退出 / Chat 会话不在 / 隐藏不解绑 ─────────

describe("补覆盖：目标消失", () => {
  beforeEach(() => { counter = 0; });

  it("终端 agent 行消失：回复卡封口，清队列并说明丢了哪几条", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    await t.drive.text("第一件");
    await t.drive.text("第二件");
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["第一件", "第二件"]);
    t.orca.setRow(null);
    await t.drive.tick();
    expect(t.feishu.lines().join("\n")).toContain("终端的 agent 已退出，丢掉 2 条排队消息：第一件｜第二件");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    expect(t.feishu.updates.some((u) => JSON.stringify(u.card).includes("agent 已退出"))).toBe(true);
    expect(t.orca.sends).toHaveLength(0);
    await t.drive.close();
  });

  it("Chat 会话不在了（读到 null）：解绑", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "t1", state: "running" } })]);
    t.orca.chatTurns = [null];
    await t.drive.tick();
    expect(t.drive.persisted.binding?.target).toBeNull();
    expect(t.feishu.lines().join("\n")).toContain("这个 Chat 会话已不在");
    await t.drive.close();
  });

  it("隐藏导致的行消失不解绑：绑定与队列都保留，也不发提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "q1", text: "留着的", at: 1 }] }) });
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "t1", state: "running" } })]);
    const before = t.feishu.lines().length;
    await t.drive.tick(chatChange(chat({ sessionId: CHAT_SESSION, state: "working", stateStartedAt: T0 }), null));
    expect(t.drive.persisted.binding?.target).toEqual(CHAT_TARGET);
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["留着的"]);
    expect(t.feishu.lines()).toHaveLength(before);
    await t.drive.close();
  });
});

// 7. 回复卡 ─────────

describe("补覆盖：回复卡", () => {
  beforeEach(() => { counter = 0; });

  it("取消按钮带当前回合 turnId", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn(),
      chatTurn({ working: true, turn: { turnId: "t1", state: "running" }, items: [{ itemId: "a", kind: "assistant", text: "部分" }] }),
    ];
    await t.drive.startup();
    await t.drive.tick();
    const token = tokenOf(t, "chat_cancel");
    const r = await t.drive.card({ action: "chat_cancel", t: token }, "card_0");
    expect(r).toMatchObject({ toast: { type: "success" } });
    expect(t.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    await t.drive.close();
  });

  it("建卡失败时完成的正文并进提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.feishu.port.updateCard = async () => { throw new Error("card API down"); };
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "最终正文" }));
    await t.drive.tick();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终正文");
    await t.drive.close();
  });

  it("/clear：回复卡封口为会话已清空，不发完成提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn(),
      chatTurn({ working: true, turn: { turnId: "t1", state: "running" }, items: [{ itemId: "a", kind: "assistant", text: "部分" }] }),
    ];
    await t.drive.startup();
    await t.drive.tick();
    t.orca.chatTurns = [chatTurn({ working: false, turn: null, items: [] })];
    await t.drive.tick();
    expect(t.feishu.updateText()).toContain("会话已清空");
    expect(t.feishu.lines()).toEqual([]);
    await t.drive.close();
  });

  it("回合结论：失败与已取消是回复卡与提醒的标题", async () => {
    for (const [outcome, phase] of [["failure", "失败"], ["cancellation", "已取消"]] as const) {
      const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
      t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
      t.orca.chatTurns = [
        chatTurn(),
        chatTurn({ working: true, turn: { turnId: "t1", state: "running" }, items: [{ itemId: "a", kind: "assistant", text: "写了一半" }] }),
      ];
      await t.drive.startup();
      await t.drive.tick();
      t.orca.chatTurns = [chatTurn({ turn: { turnId: "t1", state: "completed", outcome }, items: [{ itemId: "a", kind: "assistant", text: "写了一半" }] })];
      await t.drive.tick();
      expect(t.feishu.lines().at(-1)).toBe(`chat-${CHAT_SESSION} · ${phase}`);
      expect(t.feishu.updateText()).toContain(`Orca · ${phase}`);
      await t.drive.close();
    }
  });

  it("回复卡更新间隔不少于 1 秒", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    t.orca.screen = ["frame-a"];
    await driveStartupAndTick(t);
    const before = t.feishu.updates.length;
    // 还没满 1 秒：画面变了也不写。
    t.orca.screen = ["frame-b"];
    await t.drive.tick();
    expect(t.feishu.updates.length).toBe(before);
    // 时钟前进过 1 秒：积压的最新帧写出来。
    t.drive.advance(1100);
    await new Promise((r) => setTimeout(r, 20));
    await t.drive.flush();
    expect(t.feishu.updates.length).toBeGreaterThan(before);
    await t.drive.close();
  });
});

// 8. 审批与提问 ─────────

describe("补覆盖：审批与提问", () => {
  beforeEach(() => { counter = 0; });

  const approvalReq = (revision = 1): ChatRequest => ({
    itemId: "ap1", revision, kind: "approval", toolName: "Bash", description: "跑命令", detail: "touch x",
    options: [{ id: "approve", label: "允许" }, { id: "deny", label: "拒绝" }],
  });

  it("revision 变了换卡（旧卡标注），旧 token 与未知 token 都被拒", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(t, [chatTurn({ actionablePromptIds: ["ap1"] })]);
    t.orca.chatRequestScripts = [[approvalReq(5)]];
    await t.drive.tick();
    const first = t.feishu.cards.at(-1)!;
    const oldToken = tokenOf(t, "chat_option");
    t.orca.chatRequestScripts = [[approvalReq(6)]];
    await t.drive.tick();
    expect(t.feishu.updateText()).toContain("请求已更新");
    expect(await t.drive.card({ action: "chat_option", t: oldToken }, first.messageId)).toMatchObject({ toast: { type: "warning" } });
    expect(await t.drive.card({ action: "chat_option", t: "0".repeat(16) }, first.messageId)).toMatchObject({ toast: { type: "warning" } });
    await t.drive.close();
  });

  it("无法显示的请求发提示卡；空字段审批照发；纯自由文本提问提示去 Orca", async () => {
    const odd = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(odd, [chatTurn({ actionablePromptIds: ["p1"] })]);
    odd.orca.chatRequestScripts = [[{ itemId: "odd-1", kind: "unreadable" }]];
    await odd.drive.tick();
    expect(JSON.stringify(odd.feishu.cards.at(-1)!.card)).toContain("无法显示");
    await odd.drive.close();

    const empty = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(empty, [chatTurn({ actionablePromptIds: ["p1"] })]);
    empty.orca.chatRequestScripts = [[{ itemId: "ap-1", revision: 1, kind: "approval", toolName: "", description: "", detail: "", options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }] }]];
    await empty.drive.tick();
    const et = tokenOf(empty, "chat_option");
    expect(await empty.drive.card({ action: "chat_option", t: et }, empty.feishu.cards.at(-1)!.messageId)).toMatchObject({ toast: { type: "success", content: "已允许" } });
    await empty.drive.close();

    const q = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    await driveStartupAndTickWith(q, [chatTurn({ actionablePromptIds: ["p1"] })]);
    q.orca.chatRequestScripts = [[{ itemId: "q-1", revision: 1, kind: "question", questions: [{ id: "q1", question: "备注？", multiSelect: false, options: [] }] }]];
    await q.drive.tick();
    expect(JSON.stringify(q.feishu.cards.at(-1)!.card)).toContain("请到 Orca 里回答");
    await q.drive.close();
  });

  it("Chat 接口不可用时审批与取消回固定文案", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn(),
      chatTurn({ working: true, actionablePromptIds: ["ap1"], turn: { turnId: "t1", state: "running" } }),
    ];
    await t.drive.startup();
    await t.drive.tick();
    t.orca.chatRequestScripts = [[approvalReq(1)]];
    await t.drive.tick();
    const optionTok = tokenOf(t, "chat_option");
    const cancelTok = tokenOf(t, "chat_cancel");
    t.orca.chatAvailabilityState = "unreachable";
    await t.drive.tick();
    const a = await t.drive.card({ action: "chat_option", t: optionTok }, t.feishu.cards.at(-1)!.messageId);
    expect(a.toast).toMatchObject({ type: "error" });
    expect(a.toast.content).toContain("暂时连不上 Orca 的 Chat 接口");
    const c = await t.drive.card({ action: "chat_cancel", t: cancelTok }, t.feishu.cards.at(-1)!.messageId);
    expect(c.toast.content).toContain("暂时连不上 Orca 的 Chat 接口");
    expect(t.orca.approvals).toHaveLength(0);
    expect(t.orca.cancels).toHaveLength(0);
    await t.drive.close();
  });
});

// 9. /history ─────────

describe("补覆盖：/history", () => {
  beforeEach(() => { counter = 0; });

  it("终端 /history more 向前翻；读不到记录回退到终端画面", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    t.orca.transcript = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `msg${i}`, tools: [] }));
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("msg15");
    await t.drive.text("/history more");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("msg5");
    expect(t.orca.transcriptCalls).toBe(1);
    await t.drive.close();

    // 回退到画面。
    const fb = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    fb.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    fb.orca.transcript = new Error("agent read failed");
    fb.orca.screen = ["画面行1", "画面行2"];
    await driveStartupAndTick(fb);
    await fb.drive.text("/history");
    expect(JSON.stringify(fb.feishu.cards.at(-1)!.card)).toContain("画面行1");
    await fb.drive.text("/history more");
    expect(fb.feishu.lines().at(-1)).toContain("没有更早的内容");
    await fb.drive.close();
  });

  it("翻页按钮只认发出的那张卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    t.orca.transcript = Array.from({ length: 25 }, (_, i) => ({ role: "assistant", text: `msg${i}`, tools: [] }));
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    await t.drive.card({ action: "history_page", latest: false }, "another-message");
    expect(t.feishu.lines().at(-1)).toContain("历史卡片已过期");
    await t.drive.close();
  });

  it("Chat RPC 分页：/history more 带上一页的 olderCursor", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn()];
    t.orca.chatHistory = [
      { items: [{ itemId: "a", kind: "assistant", text: "第一页A" }], olderCursor: "c1" },
      { items: [{ itemId: "b", kind: "assistant", text: "第二页B" }], olderCursor: null },
    ];
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("第一页A");
    await t.drive.text("/history more");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("第二页B");
    expect(t.orca.chatHistoryCalls.map((c) => c.before)).toEqual([null, "c1"]);
    await t.drive.close();
  });
});

// 10. 未绑定目标的提醒 ─────────

describe("补覆盖：未绑定提醒", () => {
  beforeEach(() => { counter = 0; });

  it("未绑定终端进入 waiting 发短卡；点击后切换并把卡改成当前", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    await t.drive.startup();
    await t.drive.text("hi");
    t.orca.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    const ev = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(ev.card)).toContain("终端在等人操作");
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE }, ev.messageId);
    expect(r).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    expect(t.feishu.updateText()).toContain("Orca · 当前终端");
    await t.drive.close();
  });

  it("未绑定 Chat 回合结束发短卡；点击后切换", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: "chat-2" })] })];
    t.orca.chatTurns = [chatTurn()];
    await t.drive.startup();
    await t.drive.text("hi");
    await t.drive.tick(chatChange(
      chat({ sessionId: "chat-2", state: "working", stateStartedAt: T0 }),
      chat({ sessionId: "chat-2", state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "答完了" }),
    ));
    const ev = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(ev.card)).toContain("切到这个会话");
    const r = await t.drive.card({ action: "switch_chat", worktreeId: WORKTREE, sessionId: "chat-2" }, ev.messageId);
    expect(r).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ sessionId: "chat-2" });
    await t.drive.close();
  });

  it("已绑定目标的轮次结束不发短卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200, lastAssistantMessage: "完成" }));
    await t.drive.tick();
    expect(t.feishu.cards.some((c) => JSON.stringify(c.card).includes("切到这个终端"))).toBe(false);
    await t.drive.close();
  });
});

// 11. 终端队列 ─────────

describe("补覆盖：终端队列", () => {
  beforeEach(() => { counter = 0; });

  it("一次轮次结束只发第一条；队列满会拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    await t.drive.text("第一件");
    await t.drive.text("第二件");
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.tick();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["第一件"]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["第二件"]);
    await t.drive.close();

    const full = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    full.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(full);
    for (let i = 0; i < 20; i++) await full.drive.text(`第 ${i} 条`);
    await full.drive.text("超了");
    expect(full.feishu.lines().at(-1)).toContain("队列已满");
    expect(full.drive.persisted.queue[PANE]).toHaveLength(20);
    await full.drive.close();
  });

  it("出队被拒（rejected）：移出队列并说明", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "会被拒的", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.orca.sendResults = [{ ok: false, reason: "rejected" }];
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.tick();
    expect(t.feishu.lines().join("\n")).toContain("排队消息「会被拒的」没有发出（Orca 拒绝了它）");
    expect(t.drive.persisted.queue[PANE] ?? []).toEqual([]);
    await t.drive.close();
  });
});

// 12. 文案 ─────────

describe("补覆盖：文案", () => {
  beforeEach(() => { counter = 0; });

  it("/status、/sessions 在未绑定与 Orca 未连接时的回复", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.text("/status");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    await t.drive.close();

    const off = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    off.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(off);
    off.orca.ready = false;
    await off.drive.tickFailed();
    await off.drive.text("/status");
    expect(off.feishu.lines().at(-1)).toBe("Orca 未连接，无法读取当前终端状态。");
    await off.drive.text("/sessions");
    expect(JSON.stringify(off.feishu.cards.at(-1)!.card)).toContain("Orca 未连接");
    await off.drive.close();
  });

  it("/close 带多余参数回用法；agent CLI 自己的斜杠命令当普通文字转发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/close now");
    expect(t.feishu.lines().at(-1)).toBe("用法：/close");
    t.drive.persisted.sendBehavior = "steer";
    for (const cmd of ["/helpful", "/compact", "/unknown"]) await t.drive.text(cmd);
    expect(t.orca.sends.map((s) => s.text)).toEqual(["/helpful", "/compact", "/unknown"]);
    await t.drive.close();
  });
});

// ───────── 代码审阅修复（R2-FIX）─────────

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 需要处理卡上的某个按键按钮（send_key 的 value）。 */
function keyButton(card: FeishuCard): Record<string, unknown> {
  const hit = buttonsOf(card).find((v) => v.action === "send_key");
  if (!hit) throw new Error("no send_key button");
  return hit;
}

describe("R2-FIX：核心规则（写盘 await、claimSlot、启动顺序）", () => {
  beforeEach(() => { counter = 0; });

  it("tick 先于 startup：startup 之前不出队、不派发读取", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    // 第一个周期早于 startup：只更新连通与可用性。
    await t.drive.tick();
    expect(t.orca.sends).toEqual([]);
    expect(t.orca.freshCalls).toEqual([]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队"]);
    await t.drive.startup();
    expect(t.orca.freshCalls.length).toBeGreaterThan(0);
    expect(t.orca.sends.map((s) => s.text)).toEqual(["排队"]);
    await t.drive.close();
  });

  it("本进程已派发的在途发送不会被 startup 当成上次进程的遗留清掉", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "在发的", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    let release!: () => void;
    t.orca.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.session.postStartup();
    await t.drive.flush();
    expect(t.drive.lastSnapshot()!.inFlight[PANE]!.text).toBe("在发的"); // 已移进在途并落盘
    // 再投一次 startup：不能把这条在途当上次进程的遗留。
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.lines().join("\n")).not.toContain("可能已经发出");
    expect(t.drive.persisted.inFlight[PANE]!.text).toBe("在发的");
    release();
    await t.drive.flush();
    await t.drive.close();
  });

  it("出队发送的结果落盘：快照里在途清空、队列不再有它", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET, { [CHAT_KEY]: [{ id: "q1", text: "排队", at: 1 }] }) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn(), chatTurn()];
    await t.drive.startup();
    await t.drive.tick();
    expect(t.orca.sentChats.map((s) => s.text)).toEqual(["排队"]);
    const snap = t.drive.lastSnapshot()!;
    expect(snap.inFlight[CHAT_KEY]).toBeUndefined();
    expect(snap.queue[CHAT_KEY]).toBeUndefined();
    await t.drive.close();
  });

  it("A 发消息、核对在途时切到 B、A 的核对迟到：不写 B 的句柄；/close 关的是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("给 A 的");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    release();
    await t.drive.flush();
    // A 的核对迟到：绑定仍是 B，句柄没被 A 的核对改写。
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    await t.drive.text("/close");
    expect(t.orca.closed).toEqual(["term_b"]);
    await t.drive.close();
  });

  it("发键前刷新轮询失败：不发键，回“提示已变化，请看最新的卡”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.orca.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    t.orca.freshScript = ["throw"]; // 刷新时的轮询失败
    const r = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    expect(r.toast.content).toBe("提示已变化，请看最新的卡");
    expect(t.orca.keys).toEqual([]);
    await t.drive.close();
  });

  it("尚无绑定（从未私聊）时群聊点卡片：一律拒绝，不建立绑定", async () => {
    const t = await makeSession();
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE }, "card_x", "chat_group");
    expect(r).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.drive.persisted.binding).toBeNull();
    await t.drive.close();
  });

  it("切到 B 时写盘失败：之后成功 tick 重试写盘，落盘快照里是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    expect(t.drive.lastSnapshot()?.binding?.target).not.toMatchObject({ paneKey: "tab-b:leaf-b" });
    t.drive.setSaveFails(false);
    await t.drive.tick();
    expect(t.drive.lastSnapshot()?.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("新开 shell 连发两条命令：不设 sent、不排队", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.text("echo one");
    await t.drive.text("echo two");
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue["tab-new:leaf-new"]).toBeUndefined();
    await t.drive.close();
  });

  it("绑定后第一次读取前发消息，新回合在读取前完成：消息入队、基线后发出，卡与提醒属于新回合", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    let release!: () => void;
    t.orca.chatReadGate = new Promise<void>((resolve) => { release = resolve; });
    t.orca.chatTurns = [
      chatTurn(),
      chatTurn({ turn: { turnId: "new", state: "completed", outcome: "success" }, items: [{ itemId: "n", kind: "assistant", text: "新回合正文" }] }),
    ];
    t.session.postStartup();
    await t.drive.flush();
    t.drive.post("排队的"); // 状态未知 → 入队
    await t.drive.flush();
    expect(t.drive.persisted.queue[CHAT_KEY]!.map((m) => m.text)).toEqual(["排队的"]);
    release();
    await t.drive.flush();
    // 读到基线（空闲）后消息才发出。
    expect(t.orca.sentChats.map((s) => s.text)).toEqual(["排队的"]);
    // 新回合在读取前已经完成：这张卡与提醒属于新回合。
    t.orca.emit();
    await t.drive.flush();
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("新回合正文");
    expect(t.feishu.lines().join("\n")).toContain("已完成");
    await t.drive.close();
  });
});

describe("R2-FIX：卡住与显示", () => {
  beforeEach(() => { counter = 0; });

  it("终端核对期间的轮询看到 done→done：不当作本轮结束", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const done1 = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 });
    t.orca.workspaces = [workspace([done1])];
    t.orca.terminals.set(WORKTREE, [done1]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("核对中");
    await t.drive.flush();
    const done2 = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 50, lastAssistantMessage: "别的" });
    t.orca.workspaces[0]!.agents = [done2];
    t.orca.terminals.set(WORKTREE, [done2]);
    t.orca.emit({ key: PANE, previous: done1, next: done2, worktreeId: WORKTREE });
    await t.drive.flush();
    // sent 还没设置：done→done 不当结束，不出卡、不提醒。
    expect(t.feishu.cards).toHaveLength(0);
    expect(t.feishu.lines().join("\n")).not.toContain("已完成");
    release();
    await t.drive.flush();
    await t.drive.close();
  });

  it("interrupt：受理时是 A、执行时已是 B：取消请求仍带 A 的 turnId", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.drive.persisted.sendBehavior = "interrupt";
    await driveStartupAndTickWith(t, [chatTurn({ working: true, turn: { turnId: "A", state: "running" } })]);
    let release!: () => void;
    t.orca.chatCancelGate = new Promise<void>((resolve) => { release = resolve; });
    t.drive.post("打断");
    await t.drive.flush();
    // 执行时已是 B。
    t.orca.chatTurns = [chatTurn({ working: true, turn: { turnId: "B", state: "running" } })];
    t.orca.emit();
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "A" }]);
    await t.drive.close();
  });

  it("提示变化：FIFO 中剩余的按键都被作废并各回一个 toast", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.orca.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    const first = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    const second = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    // 提示变了：核对不一致，两个按键都回“提示已变化”。
    t.orca.setRow(terminal({ paneKey: PANE, state: "blocked", stateStartedAt: T0 + 100 }));
    release();
    await t.drive.flush();
    expect((await first).toast.content).toBe("提示已变化，请看最新的卡");
    expect((await second).toast.content).toBe("提示已变化，请看最新的卡");
    await t.drive.close();
  });

  it("关闭时 FIFO 剩余按键与挂着的按键回调都回“服务已关闭”；关闭后点卡片也回它", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.orca.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    const first = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    const second = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    await t.drive.close();
    expect((await first).toast.content).toBe("服务已关闭");
    expect((await second).toast.content).toBe("服务已关闭");
    const after = await t.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "navigate", destination: "help" } });
    expect(after.toast.content).toBe("服务已关闭");
    release?.();
  });

  it("收尾的画面读取迟到（读取发起后新回合开始）：A 的收尾与提醒不丢，B 的卡不被标成已完成", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 }));
    await t.drive.flush();
    let release!: () => void;
    t.orca.screenGate = new Promise<void>((resolve) => { release = resolve; });
    t.orca.emit(); await t.drive.flush();
    t.orca.emit(); await t.drive.flush();
    t.orca.emit(); await t.drive.flush(); // finalWait 归零 → 派发收尾读画面（被 gate 按住）
    // 读取已经在途后新回合才开始。
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    // 节流窗过后，B 的回复卡（待写）也写出来。
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    const bCard = t.feishu.cards[1]!.messageId;
    // A 的收尾不丢：A 的卡写成“已完成”，提醒发出来。
    expect(t.feishu.updates.some((u) => u.messageId === aCard && JSON.stringify(u.card).includes("已完成"))).toBe(true);
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    // B 的卡不被标成“已完成”。
    expect(t.feishu.updates.filter((u) => u.messageId === bCard).every((u) => !JSON.stringify(u.card).includes("已完成"))).toBe(true);
    await t.drive.close();
  });

  it("收尾的画面读取（新回合在读取发起前开始）：A 的收尾与提醒不丢，B 的卡不被标成已完成", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 }));
    await t.drive.flush();
    // 新回合在兜底读取派发之前就开始。
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    let release!: () => void;
    t.orca.screenGate = new Promise<void>((resolve) => { release = resolve; });
    t.orca.emit(); await t.drive.flush();
    t.orca.emit(); await t.drive.flush(); // A 的 finalWait 归零 → 兜底读取（绑定 A 的卡）
    release();
    await t.drive.flush();
    // 节流窗过后，B 的回复卡（待写）也写出来。
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    const bCard = t.feishu.cards[1]!.messageId;
    expect(t.feishu.updates.some((u) => u.messageId === aCard && JSON.stringify(u.card).includes("已完成"))).toBe(true);
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    expect(t.feishu.updates.filter((u) => u.messageId === bCard).every((u) => !JSON.stringify(u.card).includes("已完成"))).toBe(true);
    await t.drive.close();
  });

  it("/shell 轮询不重叠：上一轮未返回不发下一轮，结果卡只发一次", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    let release!: () => void;
    shell.setPollGate(new Promise<void>((resolve) => { release = resolve; }));
    t.drive.post("/shell echo hi");
    await t.drive.flush();
    await sleep(30);
    await t.drive.flush();
    expect(shell.polls()).toBe(1); // 定时器再触发也不发下一轮
    const id = shell.started[0]!.id;
    shell.finish(id, 0, "hi");
    release();
    await sleep(30);
    await t.drive.flush();
    expect(t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("echo hi"))).toHaveLength(1);
    await t.drive.close();
  });

  it("doneProbe 不把连通置真：连通只由 tick 结果决定", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [chatTurn()];
    await t.drive.tickFailed();
    await t.drive.startup(); // 探测可用，但不动连通
    await t.drive.text("/new demo");
    expect(t.orca.createdWorkspaces).toEqual([]);
    expect(t.feishu.lines().at(-1)).toBe("Orca 未连接，建不了 workspace。");
    await t.drive.close();
  });
});

describe("R2-FIX：卡片在途与交错的边界", () => {
  beforeEach(() => { counter = 0; });

  it("回复卡建卡在途时回合结束：等拿到 messageId 后 updateCard，不再多发一张", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡在途
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "答案" }));
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 不再另发一张
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(1);
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    expect(JSON.stringify(t.feishu.updates.at(-1)!.card)).toContain("答案");
    await t.drive.close();
  });

  it("需要处理卡建卡在途时被过期：拿到 messageId 后补写过期", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.orca.screen = ["确认吗"];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0);
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 100 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(1);
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    expect(buttonsOf(t.feishu.updates.at(-1)!.card)).toHaveLength(0); // 过期卡没有按键
    await t.drive.close();
  });

  it("选择卡旧结果不覆盖新卡：listTerminals 的 epoch 变了就丢弃", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    // 展开 workspace：listTerminals 被按住。
    let release!: () => void;
    t.orca.listGate = new Promise<void>((resolve) => { release = resolve; });
    const first = t.drive.postCard({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.flush();
    // 期间又点了一次同一个 workspace：epoch 前进，第一次的结果不得覆盖。
    const second = t.drive.postCard({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.flush();
    const updatesBefore = t.feishu.updates.length;
    release();
    await t.drive.flush();
    await first;
    await second;
    // 只有最新一次写得进去：旧结果被丢弃。
    expect(t.feishu.updates.length).toBe(updatesBefore + 1);
    await t.drive.close();
  });

  it("手发给终端 A、核对在途时切走、核对发现 A 不在：按“切换中”报告，不动当前绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("给 A 的");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    // A 从快照里消失。
    t.orca.workspaces[0]!.agents = t.orca.workspaces[0]!.agents.filter((a) => a.paneKey !== PANE);
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    release();
    await t.drive.flush();
    // 迟到的核对（代次已变）：不发送、不解绑，只按“切换中”报告。
    expect(t.feishu.lines().join("\n")).toContain("切换中：此消息未发送，请切换后重发。");
    expect(t.orca.sends).toEqual([]);
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("pick_surface 启动终端 agent 失败：文案为“没能启动 <agent>，请稍后再试。”", async () => {
    const t = await makeSession();
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "launch_agent", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    t.orca.launchResults = ["throw"];
    await t.drive.card({ action: "pick_surface", surface: "terminal", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(t.feishu.lines().at(-1)).toBe("没能启动 claude，请稍后再试。");
    await t.drive.close();
  });

  it("危险命令确认卡发送失败：清掉暂存并回“确认卡发送失败，命令未执行。”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.feishu.setSendCardFails(true);
    await t.drive.text("/shell rm -rf /tmp/whatever");
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(t.feishu.lines().at(-1)).toBe("确认卡发送失败，命令未执行。");
    await t.drive.close();
  });

  it("终端进入 waiting：回复卡阶段切到“等待处理”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.orca.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }));
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.updateText()).toContain("等待处理");
    await t.drive.close();
  });

  it("写盘失败与 /shell 交错：恢复后快照里 shellJobs 与队列并存", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    await t.drive.text("/shell pwd"); // 启动成功、写盘失败
    expect(t.drive.persisted.shellJobs).toHaveLength(1);
    await t.drive.text("排队的一条"); // 忙 → 入队
    t.drive.setSaveFails(false);
    await t.drive.tick(); // 重试写盘
    const snap = t.drive.lastSnapshot()!;
    expect(snap.shellJobs).toHaveLength(1);
    expect(snap.queue[PANE]!.map((m) => m.text)).toEqual(["排队的一条"]);
    await t.drive.close();
  });
});



// ───────── 代码审阅第二轮（R2-FIX2）─────────

describe("R2-FIX2：回复卡写协调器、迟到结果与 shell 轮询", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;

  it("正常收尾只发一次提醒：推进时间超过节流窗后仍是一条", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "答案正文" }));
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    // 再推进一个节流窗：旧实现把待写记录留着，会再写一遍、提醒发两次。
    t.drive.advance(2500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    await t.drive.close();
  });

  it("建卡在途时回合结束、紧接着新回合开始：两回合的终态与提醒都不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // A 的建卡在途
    // A 结束（有正文）：终态与提醒积压。
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "A 的答案" }));
    await t.drive.flush();
    // B 紧接着开始：不能覆盖 A 的终态与提醒。
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    expect(t.feishu.updates.some((u) => JSON.stringify(u.card).includes("A 的答案"))).toBe(true);
    // B 也有自己的卡。
    expect(t.feishu.cards).toHaveLength(2);
    await t.drive.close();
  });

  it("建卡失败时回合结束：正文并进文字提醒发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    t.feishu.setSendCardFails(true);
    await t.drive.startup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡失败
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "最终正文内容" }));
    await t.drive.flush();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终正文内容");
    await t.drive.close();
  });

  it("/status 结果迟到（已切到 B）：不改 B 的绑定；/close 关的是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.orca.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("/status");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    release();
    await t.drive.flush();
    // A 的 /status 结果迟到：绑定仍是 B 的句柄。
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    await t.drive.text("/close");
    expect(t.orca.closed).toEqual(["term_b"]);
    await t.drive.close();
  });

  it("A→B→A 期间第一次核对迟到返回“不存在”：不影响当前绑定与队列", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队的", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    // startup 的核对用已解决的闸门；紧接着出队的核对用按住的那个（迟到的就是它）。
    let release!: () => void;
    t.orca.freshGates = [Promise.resolve(), new Promise<void>((resolve) => { release = resolve; })];
    void t.drive.startup();
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    t.orca.freshScript = [null]; // 迟到的核对报“终端不存在”
    release();
    await t.drive.flush();
    // 迟到的核对不得因“不存在”去清当前绑定与队列。
    expect(t.feishu.lines().join("\n")).not.toContain("已解除绑定");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    await t.drive.close();
  });

  it("终端核对期间进入 waiting：出队不发送、留队首；下一个 done 才发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队的", at: 1 }] }) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    // startup 的核对用已解决的闸门；紧接着出队的核对用按住的那个。
    let release!: () => void;
    t.orca.freshGates = [Promise.resolve(), new Promise<void>((resolve) => { release = resolve; })];
    void t.drive.startup();
    await t.drive.flush();
    t.orca.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.orca.sends).toEqual([]);
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["排队的"]);
    // 下一个 done：出队发出。
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["排队的"]);
    await t.drive.close();
  });

  it("/status 轮询失败：回“Orca 未连接，无法读取当前终端状态。”，不改绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.orca.freshScript = ["throw"];
    await t.drive.text("/status");
    expect(t.feishu.lines().at(-1)).toBe("Orca 未连接，无法读取当前终端状态。");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("切换核对轮询失败：按“Orca 未连接”拒绝，保留原绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    t.orca.freshScript = ["throw"];
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    expect(r.toast.content).toBe("未切换：Orca 未连接，保留原绑定。");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    await t.drive.close();
  });

  it("入队写盘失败：磁盘恢复后的成功 tick 补写，快照里有这条消息", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    await t.drive.text("排队的一条"); // 忙 → 入队；写盘失败
    t.drive.setSaveFails(false);
    await t.drive.tick(); // stepTail 重试写盘
    const snap = t.drive.lastSnapshot()!;
    expect(snap.queue[PANE]?.map((m) => m.text)).toEqual(["排队的一条"]);
    await t.drive.close();
  });

  it("/shell kill 的死活确认与定时轮询重叠：结果卡只发一次", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell sleep 100");
    const id = shell.started[0]!.id;
    // kill 的死活确认与定时轮询都在途（按住）：死活确认先返回“还在跑”，
    // 它释放轮询占位后定时器又发起一轮，于是两轮普通轮询同时在途。
    let releaseKill!: () => void;
    let releasePoll1!: () => void;
    let releasePoll2!: () => void;
    shell.setPollGates([
      new Promise((r) => { releaseKill = r; }),
      new Promise((r) => { releasePoll1 = r; }),
      new Promise((r) => { releasePoll2 = r; }),
    ]);
    t.drive.post(`/shell kill ${id}`);
    await t.drive.flush();
    await sleep(30); // 定时轮询起来
    expect(shell.polls()).toBeGreaterThanOrEqual(2);
    releaseKill();
    await t.drive.flush();
    await sleep(30); // 释放占位后定时器再发一轮
    shell.finish(id, 0, "out");
    releasePoll1();
    releasePoll2();
    await sleep(30);
    await t.drive.flush();
    await sleep(30);
    await t.drive.flush();
    expect(t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("out"))).toHaveLength(1);
    await t.drive.close();
  });

  it("pick_surface(chat)：启动 Chat 后自动绑定，旧会话卡过期，选择卡更新", async () => {
    const t = await makeSession({ persisted: boundPersisted(CHAT_TARGET) });
    t.orca.workspaces = [workspace([], { chats: [chat({ sessionId: CHAT_SESSION })] })];
    t.orca.chatTurns = [
      chatTurn(), // 启动基线：空闲
      chatTurn({ working: true, turn: { turnId: "t2", state: "running" }, items: [{ itemId: "a", kind: "assistant", text: "在跑" }] }),
    ];
    await driveStartupAndTick(t);
    await t.drive.text("/sessions");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "launch_agent", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "pick_surface", surface: "chat", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    // 自动绑定到新开的 Chat。
    expect(t.orca.launchChats).toEqual([{ worktreeId: WORKTREE, agent: "claude" }]);
    expect(t.drive.persisted.binding?.target).toMatchObject({ kind: "chat", sessionId: "sess-chat" });
    // 选择卡就地改成“当前 Chat”。
    expect(t.feishu.updateText()).toContain("Orca · 当前 Chat");
    // 旧会话的回复卡被置为过期（会话已切换）。
    expect(t.feishu.updates.some((u) => JSON.stringify(u.card).includes("会话已切换"))).toBe(true);
    await t.drive.close();
  });
});

// ───────── 代码审阅第三轮（R2-FIX3）─────────

describe("R2-FIX3：shell 遗留队列、收尾等待与建卡重试", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;

  it("重启：绑定的终端只剩 shell、遗留队列非空 → 不当命令发出，丢弃并落盘说明", async () => {
    const t = await makeSession({
      persisted: boundPersisted(TERM_TARGET, { [PANE]: [
        { id: "q1", text: "给 agent 的第一件", at: 1 },
        { id: "q2", text: "给 agent 的第二件", at: 2 },
      ] }),
    });
    // 停机期间 agent 退出：首份快照就是只剩 shell 的基线，没有“agent 消失”事件可清队列。
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, sessionId: null })])];
    await t.drive.startup();
    expect(t.orca.sends).toEqual([]);
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：给 agent 的第一件｜给 agent 的第二件");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    expect(t.drive.lastSnapshot()?.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("切走再切回：期间 agent 退出，切回时丢弃遗留队列；之后在这个 shell 连发两条仍都发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "遗留的一条", at: 1 }] }) });
    // A 在跑：遗留队列留在原位（不因空闲被出队发送）。
    const aRow = terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.orca.workspaces = [workspace([aRow, bRow])];
    t.orca.terminals.set(WORKTREE, [aRow, bRow]);
    await driveStartupAndTick(t);
    // 切到 B：A 的遗留队列保留。
    await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["遗留的一条"]);
    // 期间 A 的 agent 退出：只剩 shell。
    const aShell = terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, sessionId: null });
    t.orca.workspaces = [workspace([aShell, bRow])];
    t.orca.terminals.set(WORKTREE, [aShell, bRow]);
    // 切回 A：采纳时丢弃遗留队列并逐条说明。
    await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    expect(t.orca.sends).toEqual([]);
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：遗留的一条");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    // 之后在这个 shell 上连发两条：第一条在途时第二条入队，随后都发出。
    let release!: () => void;
    t.orca.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.drive.post("echo one");
    await t.drive.flush();
    void t.drive.post("echo two");
    await t.drive.flush();
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["echo two"]);
    release();
    await t.drive.flush();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("A 结束未回填进入收尾等待后 B 紧接着开始并结束：A 的完成提醒不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 结束但没有正文回填 → 收尾等待
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 紧接着开始（在 A 的兜底读取发起之前）
    expect(reminders(t)).toBe(1); // A 以“不完整”收尾，提醒已发
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 1000, lastAssistantMessage: "B 的答案" }));
    await t.drive.flush(); // B 结束：它自己的收尾与提醒
    expect(reminders(t)).toBe(2);
    await t.drive.close();
  });

  it("B 仍在运行时 A 的兜底读取不发起：A 的卡不会被贴进 B 的画面", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 进入收尾等待
    t.orca.screen = ["B 正在跑的画面"];
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 开始，且仍在运行
    // 推进若干成功周期：A 的兜底读取若发起，会读到 B 的画面。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    expect(t.feishu.updates.filter((u) => u.messageId === aCard).every((u) => !JSON.stringify(u.card).includes("B 正在跑的画面"))).toBe(true);
    expect(reminders(t)).toBe(1);
    await t.drive.close();
  });

  it("建卡超时的重试保留收尾信息：正文（卡片）与完成提醒都不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const realSendCard = t.feishu.port.sendCard.bind(t.feishu.port);
    let calls = 0;
    t.feishu.port.sendCard = async (chatId, card) => {
      calls += 1;
      // 第一次等价于写卡链超时放行：结果 ok、messageId 未知。第二次是重试。
      if (calls === 1) { await gate; return undefined as unknown as string; }
      return realSendCard(chatId, card);
    };
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡在途
    // A 结束（有正文）：终态与完成提醒积压在 pending（建卡仍在途）。
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "最终答案" }));
    await t.drive.flush();
    release(); // “超时”返回：重试不得用普通写入覆盖收尾信息
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    expect(t.feishu.cards.some((c) => JSON.stringify(c.card).includes("最终答案"))).toBe(true);
    await t.drive.close();
  });

  it("建卡超时的重试最终也失败：正文并进文字提醒发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    t.feishu.port.sendCard = async () => {
      calls += 1;
      if (calls === 1) { await gate; return undefined as unknown as string; }
      throw new Error("card API down");
    };
    t.session.postStartup();
    await t.drive.flush();
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "最终答案" }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终答案");
    await t.drive.close();
  });
});

// ───────── 代码审阅第四轮（R2-FIX4）─────────

describe("R2-FIX4：清理不碰在途、收尾等待的单一入口", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;
  const shellRow = (over: Partial<TerminalSummary> = {}): TerminalSummary =>
    terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, sessionId: null, ...over });

  it("清理不碰在途：shell 命令已发起发送时切走再切回，不报“没有发出”，发送结果照常", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "c1", text: "echo one", at: 1, forAgent: false },
      { id: "c2", text: "echo two", at: 2, forAgent: false },
    ] }) });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.orca.workspaces = [workspace([shellRow(), bRow])];
    t.orca.terminals.set(WORKTREE, [shellRow(), bRow]);
    let release!: () => void;
    t.orca.sendGate = new Promise<void>((resolve) => { release = resolve; });
    void t.drive.startup();
    await t.drive.flush(); // 出队 c1（send 按住，仍在途），c2 留队
    expect(t.drive.lastSnapshot()?.inFlight[PANE]?.text).toBe("echo one");
    // 切到 B，再切回 A：采纳时的清理不得动在途记录，也不得报“没有发出”。
    // （发送被按住，idle 不会返回，用 postCard + flush 推进。）
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]?.text).toBe("echo one");
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["echo two"]);
    expect(t.feishu.lines().join("\n")).not.toContain("没有发出");
    release();
    await t.drive.flush();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.inFlight[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("shell 上合法排队的命令切走切回后仍发出（不因采纳时的清理被丢）", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "c1", text: "echo keep", at: 1, forAgent: false },
    ] }) });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.orca.workspaces = [workspace([shellRow(), bRow])];
    t.orca.terminals.set(WORKTREE, [shellRow(), bRow]);
    let release!: () => void;
    t.orca.sendGate = new Promise<void>((resolve) => { release = resolve; });
    void t.drive.startup();
    await t.drive.flush(); // 出队 c1，send 按住
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo keep"]);
    expect(t.feishu.lines().join("\n")).not.toContain("没有发出");
    await t.drive.close();
  });

  it("旧文件无字段的消息按 agent 处理丢弃；同一队列里明确标记的 shell 命令保留并发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "legacy", text: "给旧 agent 的", at: 1 },
      { id: "cmd", text: "echo keep", at: 2, forAgent: false },
    ] }) });
    t.orca.workspaces = [workspace([shellRow()])];
    await t.drive.startup();
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：给旧 agent 的");
    expect(t.feishu.lines().join("\n")).not.toContain("echo keep");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.tick();
    expect(t.orca.sends.map((s) => s.text)).toEqual(["echo keep"]);
    await t.drive.close();
  });

  it("A 等正文时 B 在两次轮询之间跑完（只看到 done→done）：A 以“不完整”收尾，B 的正文不进 A 的卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 进入收尾等待
    expect(reminders(t)).toBe(0);
    // B 在 A 的兜底读取发起之前就跑完：快照只从 A done 直接变成 B done。
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 1000, lastAssistantMessage: "B 的正文" }));
    await t.drive.flush();
    expect(reminders(t)).toBe(1); // A 以“不完整”收尾，提醒已发
    const aCard = t.feishu.cards[0]!.messageId;
    expect(t.feishu.updates.some((u) => u.messageId === aCard && JSON.stringify(u.card).includes("回答不完整"))).toBe(true);
    expect(t.feishu.updates.filter((u) => u.messageId === aCard).every((u) => !JSON.stringify(u.card).includes("B 的正文"))).toBe(true);
    await t.drive.close();
  });

  it("A 等正文时 B 首次被看到就是 waiting：A 以“不完整”收尾，B 的审批画面不贴进 A 的卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.orca.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 进入收尾等待
    t.orca.screen = ["B 的审批画面"];
    t.orca.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 首次被看到就是 waiting
    // 推进若干成功周期：A 的兜底读取若发起，会把 B 的画面贴进 A 的卡。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    const aCard = t.feishu.cards[0]!.messageId;
    expect(t.feishu.updates.filter((u) => u.messageId === aCard).every((u) => !JSON.stringify(u.card).includes("B 的审批画面"))).toBe(true);
    await t.drive.close();
  });
});
