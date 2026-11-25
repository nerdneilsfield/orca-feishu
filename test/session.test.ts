import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BindingScope, CardAction, CardBuilders, ChatItem, ChatTurnView, FeishuCard, FeishuPort, IncomingText, PersistedState, SessionController, Store, Target, TerminalSummary } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { createFileStore } from "../server/store.js";
import { createSession } from "../server/session.js";
import { registerNotifications } from "../server/notifications.js";
import { fakeShell, type FakeShell } from "./fake-shell.js";
import { CHAT_SESSION, HANDLE, PANE, REF, T0, WORKTREE, chat, chatChange, terminal, workspace, FakeOrca } from "./fake-orca.js";

const OWNER = "ou_owner";
const CHAT = "chat_p2p";
const OTHER_PANE = "tab-2:leaf-2";
const OTHER = terminal({ paneKey: OTHER_PANE, handle: "term_2" });
const REF2 = { worktreeId: WORKTREE, paneKey: OTHER_PANE, handle: "term_2" };

/** 绑定目标是不是终端时取 paneKey。 */
function scopePane(scope: BindingScope | null): string | null {
  return scope?.target.kind === "terminal" ? scope.target.paneKey : null;
}
function targetPaneKey(state: PersistedState): string | null {
  const t = state.binding?.target;
  return t?.kind === "terminal" ? t.paneKey : null;
}
function targetHandle(state: PersistedState): string | null {
  const t = state.binding?.target;
  return t?.kind === "terminal" ? t.handle : null;
}
function targetOf(state: PersistedState): Target | null {
  return state.binding?.target ?? null;
}

class FakeFeishu implements FeishuPort {
  texts: Array<{ chatId: string; text: string }> = [];
  cards: Array<{ chatId: string; card: FeishuCard }> = [];
  updates: Array<{ messageId: string; card: FeishuCard }> = [];
  failUpdate = false;
  seq = 0;

  async sendText(chatId: string, text: string): Promise<void> {
    this.texts.push({ chatId, text });
  }
  async sendCard(chatId: string, card: FeishuCard): Promise<string> {
    const id = `m-${++this.seq}`;
    this.cards.push({ chatId, card });
    return id;
  }
  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    if (this.failUpdate) throw new Error("update failed");
    this.updates.push({ messageId, card });
  }
}

/** 只做透传的卡片构造器：用例直接读卡片的输入。 */
const fakeCards: CardBuilders = {
  overview: (input) => ({ kind: "overview", ...input }),
  reply: (input) => ({ kind: "reply", ...input }),
  help: (input) => ({ kind: "help", ...input }),
  history: (input) => ({ kind: "history", ...input }),
  workspacePicker: (input) => ({ kind: "workspacePicker", ...input }),
  sessionPicker: (input) => ({ kind: "sessionPicker", ...input }),
  shellResult: (input) => ({ kind: "shellResult", ...input }),
  shellConfirm: (input) => ({ kind: "shellConfirm", ...input }),
  current: (input) => ({ kind: "current", paneKey: input.terminal.paneKey, ...input }),
  chatCurrent: (input) => ({ kind: "chatCurrent", ...input }),
  surfacePicker: (input) => ({ kind: "surfacePicker", ...input }),
  chatHistory: (input) => ({ kind: "chatHistory", ...input }),
  chatEvent: (input) => ({ kind: "chatEvent", ...input }),
  attention: (input) => ({ kind: "attention", ...input }),
  agentPicker: (input) => ({ kind: "agentPicker", ...input }),
  terminalEvent: (input) => ({ kind: "terminalEvent", ...input }),
  chatApproval: (input) => ({ kind: "chatApproval", ...input }),
  chatQuestion: (input) => ({ kind: "chatQuestion", ...input }),
  chatUnreadable: (input) => ({ kind: "chatUnreadable", ...input }),
};

function text(over: Partial<IncomingText> = {}): IncomingText {
  return { messageId: `msg-${Math.random().toString(36).slice(2)}`, chatId: CHAT, text: "hello", ...over };
}

interface Fixture {
  session: SessionController;
  orca: FakeOrca;
  feishu: FakeFeishu;
  shell: FakeShell;
  storePath: string;
  sessions: SessionController[];
  /** 每个_session 的通知订阅，收尾时取消。 */
  stops: Array<() => void>;
  /** 测试钩子：每次落盘前调用（可以 await），用来把一次写盘按在“等待中”。 */
  beforeSave: (() => Promise<void> | void) | null;
  reopen(): Promise<SessionController>;
}

const fixtures: Fixture[] = [];

async function setup(
  agents: TerminalSummary[] = [terminal({ paneKey: PANE })],
  state?: PersistedState,
  /** 在建 session 之前改替身：例如给启动核对准备好脚本。 */
  configure?: (orca: FakeOrca) => void,
): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orca-session-"));
  const storePath = path.join(dir, "state.json");
  if (state) await createFileStore(storePath).save(state);
  const orca = new FakeOrca();
  orca.workspaces = [workspace(agents)];
  configure?.(orca);
  const feishu = new FakeFeishu();
  const shell = fakeShell();
  const fx: Fixture = { session: null as unknown as SessionController, orca, feishu, shell, storePath, sessions: [], stops: [], beforeSave: null, reopen: null as unknown as Fixture["reopen"] };
  const realStore = createFileStore(storePath);
  const store: Store = {
    load: () => realStore.load(),
    save: async (s) => {
      if (fx.beforeSave) await fx.beforeSave();
      await realStore.save(s);
    },
  };
  const make = async (): Promise<SessionController> => {
    const session = await createSession({
      ownerOpenId: OWNER, store, orca, feishu, cards: fakeCards, shell, defaultCwd: "/tmp", shellPollMs: 5,
    });
    // 真实装配里由通知模块把 Orca 的变化和轮询交给 session；飞书连上之后才调用 startup()。
    fx.stops.push(registerNotifications(orca, { session: () => session, feishu, cards: fakeCards }));
    await session.startup();
    fx.sessions.push(session);
    return session;
  };
  fx.reopen = make;
  fixtures.push(fx);
  fx.session = await make();
  return fx;
}

afterEach(async () => {
  for (const fx of fixtures.splice(0)) {
    for (const stop of fx.stops) stop();
    await Promise.all(fx.sessions.map((s) => s.close().catch(() => undefined)));
  }
  vi.restoreAllMocks();
});

const load = (fx: Fixture): Promise<PersistedState> => createFileStore(fx.storePath).load();
const sentTexts = (fx: Fixture): string[] => fx.feishu.texts.map((t) => t.text);
const cardsOf = (fx: Fixture, kind: string): FeishuCard[] => fx.feishu.cards.map((c) => c.card).filter((c) => c.kind === kind);
/** 最后发出去的那张卡，按用例关心的字段读。卡片构造器是透传的，字段就是构造器的输入。 */
function lastCard<T extends object>(fx: Fixture): T {
  return fx.feishu.cards.at(-1)!.card as T;
}
function lastUpdate<T extends object>(fx: Fixture): T {
  return fx.feishu.updates.at(-1)!.card as T;
}
interface AttentionCard { kind: "attention"; expired: boolean; screen: string[]; terminal: TerminalSummary }

async function openPicker(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  await fx.session.handleText(text({ messageId: "m-picker", text: "hi" }));
  const b = (await load(fx)).binding;
  if (!b?.pickerMessageId) throw new Error("no picker sent");
  return { messageId: b.pickerMessageId, revision: b.pickerRevision };
}

/** 两层选择：展开 workspace，再点那个终端。 */
async function selectTerminal(fx: Fixture, paneKey = PANE): Promise<void> {
  const picker = await openPicker(fx);
  const expanded = await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision },
  });
  expect(expanded.toast.type).toBe("loading");
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("sessionPicker"));
  const selected = await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey, pickerRevision: picker.revision },
  });
  expect(selected.toast.type).toBe("loading");
  await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(paneKey));
  // 选择卡就地改成“当前终端”。
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("current"));
}

/** 已经绑定到 PANE 的夹具。 */
async function bound(over: Partial<TerminalSummary> = {}): Promise<Fixture> {
  const fx = await setup([terminal({ paneKey: PANE, ...over })]);
  await selectTerminal(fx);
  return fx;
}

/** 打开选择卡并展开 workspace，停在第二层（带“新开终端”“启动 agent”的那张）。 */
async function expandedPicker(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  const picker = await openPicker(fx);
  await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision } });
  await vi.waitFor(() => expect(lastUpdate<{ kind: string }>(fx).kind).toBe("sessionPicker"));
  return picker;
}
const onPicker = (fx: Fixture, picker: { messageId: string; revision: number }, action: CardAction) =>
  fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action });

/** 「启动 agent」→ 点某个 CLI → 形态卡；返回这张卡。 */
async function agentChosen(fx: Fixture, agent: string): Promise<{ messageId: string; revision: number }> {
  const picker = await expandedPicker(fx);
  await onPicker(fx, picker, { action: "launch_agent", worktreeId: WORKTREE, pickerRevision: picker.revision });
  await vi.waitFor(() => expect(lastUpdate<{ kind: string; agents: unknown[] }>(fx)).toMatchObject({ kind: "agentPicker" }));
  await onPicker(fx, picker, { action: "pick_agent_kind", worktreeId: WORKTREE, agent, pickerRevision: picker.revision });
  await vi.waitFor(() => expect(lastUpdate<{ kind: string; agent: string }>(fx)).toMatchObject({ kind: "surfacePicker", agent }));
  return picker;
}
const pickSurface = (surface: "terminal" | "chat", agent = "claude", revision = 1): CardAction =>
  ({ action: "pick_surface", surface, worktreeId: WORKTREE, agent, pickerRevision: revision });

/** 上次进程留下的状态：绑定到 PANE，可能还带着队列。 */
function persisted(queue: string[] = []): PersistedState {
  const state = emptyState();
  state.binding = {
    chatId: CHAT, openId: OWNER, target: { kind: "terminal", ...REF }, bindingRevision: 1, pickerMessageId: "m-old", pickerRevision: 3, pickerWorkspaceId: null,
  };
  if (queue.length > 0) state.queue[PANE] = queue.map((q, i) => ({ id: `q-${i}`, text: q, at: 1 }));
  return state;
}

describe("session: 选择终端并发消息 (A2)", () => {
  it("未绑定的首条文本只弹选择卡，不转发", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "m1", text: "继续检查背压" }));
    expect(fx.feishu.cards).toHaveLength(1);
    expect(fx.feishu.cards[0]!.card.kind).toBe("workspacePicker");
    expect(fx.orca.sends).toHaveLength(0);
    expect(fx.session.currentScope()).toBeNull();
    const b = (await load(fx)).binding;
    expect(b?.pickerRevision).toBe(1);
    expect(b?.target).toBeNull();
  });

  it("A2: 选 workspace → 选终端 → 文本发给这个终端，发送前核对过它", async () => {
    const fx = await setup();
    await selectTerminal(fx);
    const st = await load(fx);
    expect(st.binding?.target).toEqual({ kind: "terminal", ...REF });
    expect(fx.orca.listCalls).toEqual([WORKTREE]);

    await fx.session.handleText(text({ messageId: "m2", text: "继续检查 KCP 背压处理" }));
    expect(fx.orca.sends).toEqual([{ ref: REF, text: "继续检查 KCP 背压处理" }]);
    expect(fx.feishu.texts.at(-1)?.text).toBe("Orca 已受理（非任务完成），进展将在回复卡显示。");
    // 选终端时核对一次，转发前再核对一次。
    expect(fx.orca.freshCalls).toEqual([REF, REF]);
  });

  it("普通 shell 终端也能选，消息原样发进去", async () => {
    const shellPane = "tab-3:leaf-3";
    const shell = terminal({ paneKey: shellPane, handle: "term_3", title: "zsh", agent: null, state: null, stateStartedAt: null, sessionId: null });
    const fx = await setup();
    fx.orca.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), shell]);
    await selectTerminal(fx, shellPane);
    expect(fx.session.currentScope()?.target).toEqual({ kind: "terminal", worktreeId: WORKTREE, paneKey: shellPane, handle: "term_3" });
    expect(fx.session.currentScope()?.chatId).toBe(CHAT);
    await fx.session.handleText(text({ messageId: "m-sh", text: "ls -la" }));
    expect(fx.orca.sends).toEqual([{ ref: { worktreeId: WORKTREE, paneKey: shellPane, handle: "term_3" }, text: "ls -la" }]);
  });
});

describe("session: 切换绑定", () => {
  it("运行中的终端可以绑定：选择卡原地更新，不往终端发任何东西", async () => {
    const fx = await setup([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 500 })]);
    const picker = await openPicker(fx);
    await selectTerminal(fx);
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(picker.messageId);
    expect(fx.orca.sends).toHaveLength(0);
    const st = await load(fx);
    expect(st.binding?.bindingRevision).toBe(1);
    expect(fx.session.currentScope()?.chatId).toBe(CHAT);
  });

  it("重复点击当前终端是幂等的；过期的 pickerRevision 被拒，绑定不变", async () => {
    const fx = await bound();
    const st = await load(fx);
    const cur = { messageId: st.binding!.pickerMessageId!, revision: st.binding!.pickerRevision };
    const again = await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: cur.revision },
    });
    expect(again.toast.content).toContain("已是当前终端");
    const stale = await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: cur.revision - 1 },
    });
    expect(stale.toast.content).toContain("卡片已过期");
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect(fx.orca.sends).toHaveLength(0);
  });

  it("目标终端不存在时不切换，保留原绑定", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    const res = await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: "tab-9:leaf-9", pickerRevision: cur.revision },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("未切换：目标终端不存在"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
  });

  it("切换核对期间的文本不转发", async () => {
    const fx = await bound();
    fx.orca.workspaces[0]!.agents.push(OTHER);
    let release!: () => void;
    fx.orca.freshGate = new Promise<void>((r) => { release = r; });
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(fx.orca.freshCalls.length).toBeGreaterThanOrEqual(2));
    await fx.session.handleText(text({ messageId: "m-sw", text: "别发出去" }));
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toContain("请切换后重发");
    release();
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
  });

  it("updateCard 失败不回滚已保存的绑定", async () => {
    const fx = await setup();
    fx.feishu.failUpdate = true;
    const picker = await openPicker(fx);
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(fx.orca.listCalls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(PANE));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("卡片更新失败"));
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...REF });
  });
});

  it("发送在途时绑定变了：消息仍然发给发出时绑定的那个终端", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    let release!: () => void;
    fx.orca.sendGate = new Promise<void>((r) => { release = r; });
    const sending = fx.session.handleText(text({ messageId: "m3", text: "snapshot me" }));
    await vi.waitFor(() => expect(fx.orca.sends).toHaveLength(1));
    await fx.session.handleText(text({ messageId: "m-picker2", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await sending;
    expect(fx.orca.sends).toEqual([{ ref: REF, text: "snapshot me" }]);
  });

  it("快速连点只核对一次", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    let release!: () => void;
    fx.orca.freshGate = new Promise<void>((r) => { release = r; });
    await fx.session.handleText(text({ messageId: "c-s", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    const before = fx.orca.freshCalls.length;
    const click = {
      messageId: cur.messageId, chatId: CHAT,
      action: { action: "select_terminal" as const, worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    };
    const first = await fx.session.handleCardAction(click);
    const second = await fx.session.handleCardAction(click);
    expect(first.toast.type).toBe("loading");
    expect(second.toast.type).toBe("loading");
    release();
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    expect(fx.orca.freshCalls.length).toBe(before + 1);
  });

  it("一次很慢的刷新不会把已经切换好的选择卡盖回去", async () => {
    const fx = await setup();
    const picker = await openPicker(fx);
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string }>(fx).kind).toBe("sessionPicker"));
    let release!: () => void;
    fx.orca.listGate = new Promise<void>((r) => { release = r; });
    const refreshing = await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "refresh_agents", pickerRevision: picker.revision } });
    expect(refreshing.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.orca.listCalls).toHaveLength(2));
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string }>(fx).kind).toBe("current"));
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(lastUpdate<{ kind: string }>(fx).kind).toBe("current");
  });

describe("session: 发送结果", () => {
  it("重复的 messageId 只发一次；unknown 只记一次，绝不重发", async () => {
    const fx = await bound();
    fx.orca.sendResults.push({ ok: false, reason: "unknown" });
    const m = text({ messageId: "m-u", text: "risky" });
    await fx.session.handleText(m);
    expect(fx.orca.sends).toHaveLength(1);
    expect(sentTexts(fx).at(-1)).toBe("发送结果不确定，请到 Orca 核对，未自动重发");
    expect((await load(fx)).deliveries["m-u"]?.state).toBe("unknown");
    await fx.session.handleText(m);
    await fx.session.handleText(m);
    expect(fx.orca.sends).toHaveLength(1);
  });

  it("未绑定、切换中、命令期间消费过的消息，重投后不会穿透到终端", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    expect(fx.orca.sends).toHaveLength(0);
  });

  it.each([
    ["not_found", "当前终端不可用"],
    ["rejected", "拒绝"],
    ["not_connected", "未连接"],
  ] as const)("%s 有明确的回复，消息记为 rejected", async (reason, expected) => {
    const fx = await bound();
    fx.orca.sendResults.push({ ok: false, reason });
    await fx.session.handleText(text({ messageId: `m-${reason}`, text: "x" }));
    expect(sentTexts(fx).at(-1)).toContain(expected);
    expect((await load(fx)).deliveries[`m-${reason}`]?.state).toBe("rejected");
  });

  it("终端其实在等人（prompt_blocked）：提示文本可能已进输入框，不入队", async () => {
    const fx = await bound();
    fx.orca.sendResults.push({ ok: false, reason: "prompt_blocked" });
    await fx.session.handleText(text({ messageId: "m-pb", text: "x" }));
    expect(sentTexts(fx).at(-1)).toContain("可能已写进输入框但没有提交");
    expect((await load(fx)).queue).toEqual({});
  });

  it("发送前发现绑定的终端已经不在：解除绑定、丢掉队列、回选择卡并说明原因", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    // orcad 重启过：句柄已经解析不到。
    fx.orca.freshScript.push(null);
    await fx.session.handleText(text({ messageId: "m-gone", text: "发不出去" }));
    expect(fx.orca.sends).toHaveLength(0);
    const notice = sentTexts(fx).find((t) => t.includes("已解除绑定"));
    expect(notice).toBe("绑定的终端已不存在，已解除绑定，丢掉 1 条排队消息：排队的一条。请重新选择终端。");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    expect(st.deliveries["m-gone"]?.state).toBe("rejected");
  });
});

  it("/status 和 /sessions：未绑定、已绑定、Orca 未连接时各有回复", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "c2", text: "/status" }));
    expect(sentTexts(fx).at(-1)).toContain("未绑定终端");
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "c3", text: "/status" }));
    const card = lastCard<Record<string, unknown>>(fx);
    expect(card).toMatchObject({ kind: "current", paneKey: PANE, workspace: { id: WORKTREE } });
    expect(card).not.toHaveProperty("bindingRevision");

    fx.orca.ready = false;
    await fx.session.handleText(text({ messageId: "c4", text: "/status" }));
    expect(sentTexts(fx).at(-1)).toContain("Orca 未连接");
    await fx.session.handleText(text({ messageId: "c5", text: "/sessions" }));
    expect(lastCard<{ kind: string; connected: boolean; workspaces: unknown[] }>(fx)).toMatchObject({ kind: "workspacePicker", connected: false, workspaces: [] });
  });

  it("本地命令不转发，用法不对有提示；终端里 CLI 自己的斜杠命令当普通文字转发", async () => {
    const fx = await bound();
    // 快照不会变（假的端口不模拟轮次），所以选 steer，免得后面的消息都排进队列。
    await fx.session.handleText(text({ messageId: "c-steer", text: "/behavior steer" }));
    for (const command of ["/help extra", "/history extra", "/history more extra", "/help", "/history"]) {
      await fx.session.handleText(text({ text: command }));
    }
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).join("\n")).toContain("用法：/history 或 /history more");
    expect(sentTexts(fx).join("\n")).toContain("用法：/help");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("history");
    for (const command of ["/helpful", "/historymore", "/compact", "帮助"]) {
      await fx.session.handleText(text({ text: command }));
    }
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["/helpful", "/historymore", "/compact", "帮助"]);
  });

describe("session: 多终端管理 (A8)", () => {
  const NEW = { worktreeId: WORKTREE, paneKey: "tab-new:leaf-new", handle: "term_new" };
  const LAUNCHED = { worktreeId: WORKTREE, paneKey: "tab-launch:leaf-launch", handle: "term_launch" };

  it("A8: 「新开终端」调用端口，自动绑定到新终端，选择卡改成「当前终端」；/close 能把它关掉", async () => {
    const fx = await setup();
    const picker = await expandedPicker(fx);
    expect((await onPicker(fx, picker, { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: picker.revision })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(NEW.paneKey));
    expect(fx.orca.created).toEqual([WORKTREE]);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: NEW.paneKey }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(picker.messageId);
    const st = await load(fx);
    expect(st.binding?.target).toEqual({ kind: "terminal", ...NEW });
    expect(st.binding?.pickerRevision).toBe(picker.revision + 1);
    // 这张卡上的其余按钮随 revision 作废：再点一次不会开第二个终端。
    expect((await onPicker(fx, picker, { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: picker.revision })).toast.content).toContain("卡片已过期");
    expect(fx.orca.created).toHaveLength(1);
    // 新终端是普通 shell：不忙，可以直接往里发。
    await fx.session.handleText(text({ messageId: "m1", text: "ls" }));
    expect(fx.orca.sends).toEqual([{ ref: NEW, text: "ls" }]);

    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.orca.closed).toEqual(["term_new"]);
    expect(fx.session.currentScope()).toBeNull();
    expect(sentTexts(fx).at(-1)).toBe("已关闭当前终端，已解除绑定。请重新选择终端。");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
  });

  it("A8: 「启动 agent」先列出已安装的 CLI，点一个先问形态，点“终端”才启动并自动绑定；agent 还没报到时显示启动中", async () => {
    const fx = await setup();
    const picker = await expandedPicker(fx);
    await onPicker(fx, picker, { action: "launch_agent", worktreeId: WORKTREE, pickerRevision: picker.revision });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; agents: unknown[] }>(fx)).toMatchObject({ kind: "agentPicker" }));
    expect(lastUpdate<{ agents: unknown[] }>(fx).agents).toEqual([{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }]);
    expect(fx.orca.launched).toHaveLength(0);
    expect((await onPicker(fx, picker, { action: "pick_agent_kind", worktreeId: WORKTREE, agent: "codex", pickerRevision: picker.revision - 1 })).toast.content).toContain("卡片已过期");
    expect(fx.orca.launched).toHaveLength(0);

    // 选了 CLI 只是打开形态卡：这时还没有启动任何东西。
    expect((await onPicker(fx, picker, { action: "pick_agent_kind", worktreeId: WORKTREE, agent: "codex", pickerRevision: picker.revision })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; agent: string }>(fx)).toMatchObject({ kind: "surfacePicker", agent: "codex" }));
    expect(fx.orca.launched).toHaveLength(0);
    expect(fx.orca.launchChats).toHaveLength(0);

    expect((await onPicker(fx, picker, pickSurface("terminal", "codex", picker.revision))).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(LAUNCHED.paneKey));
    expect(fx.orca.launched).toEqual([{ worktreeId: WORKTREE, agent: "codex" }]);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; terminal: TerminalSummary }>(fx)).toMatchObject({ kind: "current", terminal: { paneKey: LAUNCHED.paneKey, agent: "codex" } }));
    // agent 行还没进快照：卡片上说它在启动，不说它是普通终端。
    expect(lastUpdate<{ terminal: TerminalSummary }>(fx).terminal.state).toBeNull();
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...LAUNCHED });
  });

  it("agent 已经报到时，「当前终端」卡显示它的状态；启动失败则不切换", async () => {
    const fx = await setup();
    fx.orca.launchRowReported = true;
    const picker = await agentChosen(fx, "claude");
    await onPicker(fx, picker, pickSurface("terminal", "claude", picker.revision));
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; terminal: TerminalSummary }>(fx)).toMatchObject({ kind: "current", terminal: { agent: "claude", state: "done" } }));

    const failed = await setup();
    failed.orca.launchResults.push("throw");
    const p2 = await agentChosen(failed, "claude");
    await onPicker(failed, p2, pickSurface("terminal", "claude", p2.revision));
    await vi.waitFor(() => expect(sentTexts(failed).at(-1)).toContain("没能启动 claude"));
    expect(failed.session.currentScope()).toBeNull();
    expect(lastUpdate<{ kind: string }>(failed).kind).toBe("surfacePicker");
  });

  it("A8: /new <名字> 在绑定终端所属项目下新建 workspace；未绑定、名字为空给用法；Setup decision required 原样转告", async () => {
    const unbound = await setup();
    await unbound.session.handleText(text({ text: "/new demo" }));
    expect(sentTexts(unbound).at(-1)).toContain("未绑定终端");
    expect(unbound.orca.createdWorkspaces).toHaveLength(0);

    const fx = await bound();
    await fx.session.handleText(text({ text: "/new" }));
    expect(sentTexts(fx).at(-1)).toMatch(/^用法：\/new <名字>/);
    await fx.session.handleText(text({ text: "/new   demo  " }));
    expect(fx.orca.createdWorkspaces).toEqual([{ repoId: "r1", name: "demo" }]);
    expect(sentTexts(fx).at(-1)).toBe("已创建 workspace「demo」。发 /sessions 刷新后就能选它。");

    fx.orca.createWorkspaceResults.push({ ok: false, detail: "Setup decision required: configure this project before creating worktrees" });
    await fx.session.handleText(text({ text: "/new demo2" }));
    expect(sentTexts(fx).at(-1)).toBe("这个项目要求先决定是否运行 setup，命令行建不了。请到 Orca 桌面端创建这个 workspace。");
    fx.orca.createWorkspaceResults.push({ ok: false, detail: "worktree create failed: not a git repository" });
    await fx.session.handleText(text({ text: "/new demo3" }));
    expect(sentTexts(fx).at(-1)).toContain("not a git repository");
    expect(fx.orca.sends).toHaveLength(0);
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
  });

  it("A8: /close 关闭当前终端：解除绑定、清掉它的队列并说明丢了哪几条", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.orca.closed).toEqual([HANDLE]);
    expect(fx.session.currentScope()).toBeNull();
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    // 关闭之后适配层立即轮询，agent 行消失的那条通知先到：丢掉的排队消息由它说明。
    expect(sentTexts(fx).slice(-2)).toEqual([
      "终端的 agent 已退出，丢掉 1 条排队消息：排队的一条。",
      "已关闭当前终端，已解除绑定。请重新选择终端。",
    ]);
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
  });

  it.each([
    ["still_running", "terminal_stop_live: PTY is live", "仍在运行"],
    ["failed", "terminal_stop_unverifiable: could not confirm", "没能关闭这个终端"],
  ] as const)("/close 遇到 %s：如实转告，绑定和队列都保留", async (reason, detail, expected) => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    fx.orca.closeResults.push({ ok: false, reason, detail });
    await fx.session.handleText(text({ text: "/close" }));
    expect(fx.orca.closed).toEqual([HANDLE]);
    const last = sentTexts(fx).at(-1)!;
    expect(last).toContain(expected);
    expect(last).toContain(detail);
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect((await load(fx)).queue[PANE]).toHaveLength(1);
  });

  it("/close 遇到 not_found 就解除绑定；带多余参数、未绑定、Orca 未连接时各有提示", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ text: "/close now" }));
    expect(sentTexts(fx).at(-1)).toBe("用法：/close");
    fx.orca.ready = false;
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("Orca 未连接，关不了终端。");
    expect(fx.orca.closed).toHaveLength(0);

    fx.orca.ready = true;
    fx.orca.closeResults.push({ ok: false, reason: "not_found", detail: "terminal_handle_stale" });
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("要关闭的终端已经不存在，已解除绑定。请重新选择终端。");
    expect(fx.session.currentScope()).toBeNull();
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("当前未绑定终端，没有可关闭的终端。");
  });

  it("A8: 未绑定终端进入 waiting → 发来带切换按钮的卡；点按钮后绑定切换，这张卡改成「当前终端」", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    const before = fx.feishu.cards.length;
    fx.orca.setRow({ ...OTHER, state: "waiting", stateStartedAt: T0 + 300 });
    await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(before + 1));
    const card = lastCard<{ kind: string; ended: boolean; workspace: { id: string }; terminal: TerminalSummary }>(fx);
    expect(card).toMatchObject({ kind: "terminalEvent", ended: false, workspace: { id: WORKTREE }, terminal: { paneKey: OTHER_PANE, state: "waiting" } });

    const messageId = `m-${fx.feishu.seq}`;
    const click = () => fx.session.handleCardAction({ messageId, chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: OTHER_PANE }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(messageId);
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...REF2 });
    // 切到一个正在等人的终端：需要处理卡跟着到，可以直接按键。
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    expect(fx.orca.sends).toHaveLength(0);
    expect((await click()).toast.content).toContain("已是当前终端");
  });

  it("轮次已结束的短卡也能切过去；终端已经不在就 toast，绑定不变", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    fx.orca.setRow({ ...OTHER, state: "working", stateStartedAt: T0 + 200 });
    fx.orca.setRow({ ...OTHER, state: "done", stateStartedAt: T0 + 300, lastAssistantMessage: "做完了" });
    await vi.waitFor(() => expect(cardsOf(fx, "terminalEvent")).toHaveLength(1));
    expect(lastCard<{ ended: boolean }>(fx).ended).toBe(true);
    const click = () => fx.session.handleCardAction({ messageId: `m-${fx.feishu.seq}`, chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });

    // 这张卡放了一会儿，终端已经被关掉了。核对放到后台，回调先返回“正在切换”。
    fx.orca.freshScript.push(null);
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("这个终端已经不在了"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect(fx.orca.freshCalls.at(-1)).toEqual({ worktreeId: WORKTREE, paneKey: OTHER_PANE, handle: "" });

    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: OTHER_PANE }));
  });

  it("群聊里点被转发的短卡或选择卡：一律拒绝，绑定不变", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    // 短卡被转到群聊：evt.chatId 是群聊，不是绑定的那个聊天。
    const group = await fx.session.handleCardAction({
      messageId: "m-card", chatId: "chat_group", action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE },
    });
    expect(group.toast.content).toContain("无操作权限");
    expect(scopePane(fx.session.currentScope())).toBe(PANE);

    const picker = await openPicker(fx);
    const groupPicker = await fx.session.handleCardAction({
      messageId: picker.messageId, chatId: "chat_group", action: { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: picker.revision },
    });
    expect(groupPicker.toast.content).toContain("卡片已过期");
    expect(fx.orca.created).toHaveLength(0);
    expect((await load(fx)).binding?.chatId).toBe(CHAT);
  });

  it("/close 关 A 的等待期间切到 B：只报告 A 已关闭，不动 B 的绑定", async () => {
    const fx = await setup([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 500 }), OTHER]);
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "q1", text: "A 的排队消息" }));
    let release!: () => void;
    fx.orca.closeGate = new Promise<void>((r) => { release = r; });
    const closing = fx.session.handleText(text({ messageId: "c-close", text: "/close" }));
    await vi.waitFor(() => expect(fx.orca.closed).toEqual([HANDLE]));
    // 关闭还没返回，用户切到了 B。
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: `m-${fx.feishu.seq}`, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await closing;
    // B 还是当前绑定，队列（属于 B）没被动。
    expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE);
    expect(targetPaneKey(await load(fx))).toBe(OTHER_PANE);
    expect(sentTexts(fx).at(-1)).toContain("当前已绑定别的目标");
  });

  it("同一个 paneKey 换了新句柄：发送前刷新绑定，用新句柄发", async () => {
    const fx = await bound();
    fx.orca.setRow(terminal({ paneKey: PANE, handle: "term_new" }));
    await fx.session.handleText(text({ messageId: "m1", text: "用新句柄" }));
    expect(fx.orca.sends).toEqual([{ ref: { worktreeId: WORKTREE, paneKey: PANE, handle: "term_new" }, text: "用新句柄" }]);
    expect(targetHandle(await load(fx))).toBe("term_new");
  });

  it("选择卡上重新点同一个终端、句柄却换了：切过去刷新句柄，不回“已是当前终端”", async () => {
    const fx = await bound();
    const st = await load(fx);
    fx.orca.setRow(terminal({ paneKey: PANE, handle: "term_new" }));
    const res = await fx.session.handleCardAction({
      messageId: st.binding!.pickerMessageId!, chatId: CHAT,
      action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: st.binding!.pickerRevision },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(async () => expect(targetHandle(await load(fx))).toBe("term_new"));
    // 句柄一致时才是幂等的。
    const st2 = await load(fx);
    const again = await fx.session.handleCardAction({
      messageId: st2.binding!.pickerMessageId!, chatId: CHAT,
      action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: st2.binding!.pickerRevision },
    });
    expect(again.toast.content).toContain("已是当前终端");
  });
});

describe("session: 队列 (A3)", () => {
  it("A3: 忙时两条都进队列；轮次结束只发第一条；首条结果 unknown 时移出并通知，下一次 done 不再发它", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toContain("已排队（第 2 条）");
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第一件", "第二件"]);

    fx.orca.sendResults.push({ ok: false, reason: "unknown" });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一件"]));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("「第一件」不确定是否送达，请看终端"));
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第二件"]);
    // 轮次结束的提醒照样发了。
    expect(sentTexts(fx)).toContain("title-tab-1:leaf-1 · 已完成");

    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800, lastAssistantMessage: "又做完了" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一件", "第二件"]));
  });

  it("A3: 刚发出、快照还是 done 时发第二条也进队列；只看到 done→done 时仍有完成提醒", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    await fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一条"]);
    await fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    expect(fx.orca.sends).toHaveLength(1);
    expect(sentTexts(fx).at(-1)).toContain("已排队（第 1 条）");

    // 短轮次：两次轮询之间就结束了，快照只看到 done 换了时间。
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200, lastAssistantMessage: "短轮次的回答" }));
    await vi.waitFor(() => expect(cardsOf(fx, "reply").at(-1)?.text).toBe("短轮次的回答"));
    expect(sentTexts(fx)).toContain("title-tab-1:leaf-1 · 已完成");
    // 提醒之后才出队。
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一条", "第二条"]));
  });

  it("排队消息被拒（rejected / not_found）时移出队列并说明；队列满了会拒绝", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    for (let i = 0; i < 20; i++) await fx.session.handleText(text({ messageId: `q${i}`, text: `第 ${i} 条` }));
    await fx.session.handleText(text({ messageId: "q-over", text: "超了" }));
    expect(sentTexts(fx).at(-1)).toContain("队列已满");
    expect((await load(fx)).queue[PANE]).toHaveLength(20);

    fx.orca.sendResults.push({ ok: false, reason: "rejected" });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "完成" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("「第 0 条」没有发出（Orca 拒绝了它）"));
    expect((await load(fx)).queue[PANE]).toHaveLength(19);
  });

  it("出队前核对不了终端：消息还没发，留在队首，不当作结果不确定", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "别丢" }));
    fx.orca.freshScript.push("throw");
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect(fx.orca.sends).toHaveLength(0);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["别丢"]);
  });

  it("出队被拒（not_connected）：留在队首，下一次轮次结束再发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "留着" }));
    fx.orca.sendResults.push({ ok: false, reason: "not_connected" });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["留着"]);
    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800, lastAssistantMessage: "又做完了" }));
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["留着", "留着"]);
  });

  it("出队遇到 prompt_blocked：移出队列并说明（文本可能已经进了输入框），不再重发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "会被写进去" }));
    fx.orca.sendResults.push({ ok: false, reason: "prompt_blocked" });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("可能已写进输入框但没有提交"));
    expect((await load(fx)).queue).toEqual({});
    // 之后的轮次也不会把它再发一遍。
    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800, lastAssistantMessage: "又做完了" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["会被写进去"]);
  });

  it("/queue 查看与清空；/behavior 切换处置方式", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的内容" }));
    await fx.session.handleText(text({ messageId: "c1", text: "/queue" }));
    expect(sentTexts(fx).at(-1)).toContain("排队的内容");
    await fx.session.handleText(text({ messageId: "c2", text: "/queue clear" }));
    expect(sentTexts(fx).at(-1)).toBe("已清空 1 条排队消息。");

    await fx.session.handleText(text({ messageId: "c3", text: "/behavior steer" }));
    expect(sentTexts(fx).at(-1)).toContain("插入");
    await fx.session.handleText(text({ messageId: "q2", text: "插进去" }));
    expect(fx.orca.sends).toEqual([{ ref: REF, text: "插进去" }]);
    expect((await load(fx)).sendBehavior).toBe("steer");
  });

  it("/behavior interrupt：先发 Esc，轮次停下后再发消息；Esc 没送到也照发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "c1", text: "/behavior interrupt" }));
    fx.orca.keyResults.push({ ok: false, reason: "unknown" });
    // Esc 生效了：核对的时候这一轮已经停了（第一条给发送前的核对，第二条给 Esc 之后的核对）。
    const stopped = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "停了" });
    fx.orca.freshScript.push(stopped, stopped);
    await fx.session.handleText(text({ messageId: "q2", text: "打断它" }));
    expect(fx.orca.keys).toEqual([{ ref: REF, key: "esc" }]);
    expect(fx.orca.sends).toEqual([{ ref: REF, text: "打断它" }]);
    expect(sentTexts(fx).at(-1)).toBe("Orca 已受理（非任务完成），进展将在回复卡显示。");
  });

  it("/behavior interrupt：等了 3 个周期轮次还在跑 → 不发，排进队列并说明；轮次结束后再发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "c1", text: "/behavior interrupt" }));
    const sending = fx.session.handleText(text({ messageId: "q2", text: "打断它" }));
    // 每个周期核对一次，三次都还在 working；中间两次要等下一个轮询周期。
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 5));
      fx.orca.emit();
    }
    await sending;
    expect(fx.orca.keys).toEqual([{ ref: REF, key: "esc" }]);
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toBe("打断没有生效，已排队，本轮结束后发送。");
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["打断它"]);
    expect((await load(fx)).deliveries["q2"]?.state).toBe("accepted");

    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "自己跑完了" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["打断它"]));
  });

  it("出队的消息没被快照观察到（行一直是 done、时间不变，只有正文变了）：5 个周期后照常推进队列", async () => {
    const ended = Date.now() - 5_000;
    const fx = await bound({ state: "working", stateStartedAt: ended - 10_000 });
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: ended, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一件"]));
    const reminders = (): number => sentTexts(fx).filter((t) => t.includes("已完成")).length;
    await vi.waitFor(() => expect(reminders()).toBe(1));

    // 第一件的那一轮：Claude 答了，行却没经过 working，时间也没换。
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: ended, lastAssistantMessage: "第一件的回答" }));
    // 出队的 send 自己会推一个轮询周期，所以这里再等 2 个周期就到 5 个。
    for (let i = 0; i < 2; i++) {
      fx.orca.emit();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一件"]);
    expect(reminders()).toBe(1);

    // 第 5 个周期：按本轮结束收尾，提醒的正文是这次的回答，然后推进队列。
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一件", "第二件"]));
    expect(reminders()).toBe(2);
    expect(cardsOf(fx, "reply").some((c) => c.text === "第一件的回答")).toBe(true);
  });

  it("出队时核对不出结果：留在队首，之后每个空闲轮询周期自己再试", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "会重试的" }));
    fx.orca.freshScript.push("throw");
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect(fx.orca.sends).toHaveLength(0);
    // 终端一直空闲：下一个成功的轮询周期自己推进，这次核对成功，消息发出去。
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["会重试的"]));
    expect((await load(fx)).queue).toEqual({});
  });

  it("出队时绑定终端只剩 shell（agent 已退出）：不发，留在队首", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "留给 agent 的" }));
    const shell = terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, sessionId: null, title: "zsh" });
    fx.orca.freshScript.push(shell);
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("已经没有 agent"));
    expect(fx.orca.sends).toHaveLength(0);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["留给 agent 的"]);
  });

  it("核对期间队列被清空：不再发送", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "别发" }));
    let release!: () => void;
    fx.orca.freshGate = new Promise<void>((r) => { release = r; });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(fx.orca.freshCalls.length).toBeGreaterThan(0));
    await fx.session.handleText(text({ messageId: "c-clear", text: "/queue clear" }));
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.orca.sends).toHaveLength(0);
    expect((await load(fx)).queue).toEqual({});
  });

  it("空闲终端上两条消息几乎同时到达：第二条进队列，第一轮结束后才发", async () => {
    const fx = await bound();
    let release!: () => void;
    fx.orca.sendGate = new Promise<void>((r) => { release = r; });
    const first = fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.sends).toHaveLength(1));
    await fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一条"]);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第二条"]);
    release();
    await first;
    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800, lastAssistantMessage: "回答" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["第一条", "第二条"]));
  });

  it("出队进行中时新消息进队列，不会和出队同时发出", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的" }));
    let release!: () => void;
    fx.orca.sendGate = new Promise<void>((r) => { release = r; });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["排队的"]));
    await fx.session.handleText(text({ messageId: "m2", text: "新消息" }));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["排队的"]);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["新消息"]);
    release();
  });

  it("出队前先把队首移出队列记为在途并落盘：发送途中退出也不会重启后重发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "在途的一条" }));
    let release!: () => void;
    fx.orca.sendGate = new Promise<void>((r) => { release = r; });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600, lastAssistantMessage: "做完了" }));
    await vi.waitFor(async () => expect((await load(fx)).inFlight[PANE]?.text).toBe("在途的一条"));
    // 发送还没返回：队列里已经没有它了。
    expect((await load(fx)).queue[PANE] ?? []).toEqual([]);
    release();
    await vi.waitFor(async () => expect((await load(fx)).inFlight).toEqual({}));
    expect(fx.orca.sends.map((s) => s.text)).toEqual(["在途的一条"]);
  });
});

describe("session: 需要处理卡 (A5)", () => {
  const waiting = (stateStartedAt: number) => terminal({
    paneKey: PANE, state: "waiting", stateStartedAt, tool: { name: "AskUserQuestion", input: null },
  });
  const keyAction = (key: "2" | "enter" | "down", stateStartedAt: number) => ({
    messageId: "attention-card", chatId: CHAT as string, action: { action: "send_key" as const, paneKey: PANE, stateStartedAt, key },
  });

  it("A5: 注入 waiting → 收到带按键的卡；点 2 且核对一致 → 端口收到 sendKey('2')", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.screen = ["❯ 1. red", "  2. green", "Enter to select"];
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    const card = cardsOf(fx, "attention")[0] as unknown as AttentionCard;
    expect(card).toMatchObject({ expired: false, screen: ["❯ 1. red", "  2. green", "Enter to select"] });
    expect(card.terminal).toMatchObject({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 200 });

    const res = await fx.session.handleCardAction(keyAction("2", T0 + 200));
    expect(res.toast).toEqual({ type: "success", content: "已发送" });
    expect(fx.orca.keys).toEqual([{ ref: REF, key: "2" }]);
  });

  it("A5: 核对时 stateStartedAt 已经变了 → 不发键，回 toast", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.orca.freshScript.push(waiting(T0 + 300));
    const res = await fx.session.handleCardAction(keyAction("enter", T0 + 200));
    expect(res.toast.content).toBe("提示已变化，请看最新的卡");
    expect(fx.orca.keys).toHaveLength(0);
    // 终端不在了、或者已经不在等人，同样不发。
    fx.orca.freshScript.push(null);
    expect((await fx.session.handleCardAction(keyAction("enter", T0 + 200))).toast.content).toContain("提示已变化");
    fx.orca.freshScript.push(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 300 }));
    expect((await fx.session.handleCardAction(keyAction("enter", T0 + 200))).toast.content).toContain("提示已变化");
    expect(fx.orca.keys).toHaveLength(0);
  });

  it("别的终端的卡、过期的键名：不发", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    const res = await fx.session.handleCardAction({
      messageId: "attention-card", chatId: CHAT, action: { action: "send_key", paneKey: OTHER_PANE, stateStartedAt: T0 + 200, key: "enter" },
    });
    expect(res.toast.content).toContain("不是当前绑定");
    expect(fx.orca.keys).toHaveLength(0);
    expect(fx.orca.freshCalls).toHaveLength(1);
  });

  it("提示一变，旧的需要处理卡被置为过期", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.orca.setRow(waiting(T0 + 300));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(2))
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; expired: boolean }>(fx)).toMatchObject({ kind: "attention", expired: true }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe("m-" + (fx.feishu.seq - 1));
  });

  it("A5: waiting → working 是同一轮次的继续，不开新的回复卡", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 200 }));
    await vi.waitFor(() => expect(cardsOf(fx, "reply")).toHaveLength(1))
    fx.orca.setRow(waiting(T0 + 300));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 400 }));
    await vi.waitFor(() => expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(true));
    for (let i = 0; i < 3; i++) {
      fx.orca.emit();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(cardsOf(fx, "reply")).toHaveLength(1);
  });

  it("终端在等人时不忙：消息直接发，被 CLI 拒绝也不入队", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(false);
    fx.orca.sendResults.push({ ok: false, reason: "prompt_blocked" });
    await fx.session.handleText(text({ messageId: "m-w", text: "回答" }));
    expect(fx.orca.sends).toHaveLength(1);
    expect((await load(fx)).queue).toEqual({});
  });

  it("按下一个键之后重读画面，把卡片更新成新的 seq 和新画面", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.screen = ["❯ 1. red", "  2. green"];
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    const before = cardsOf(fx, "attention").length;

    fx.orca.screen = ["❯ 2. green", "moved down"];
    const res = await fx.session.handleCardAction(keyAction("down", T0 + 200));
    expect(res.toast.type).toBe("success");
    const updated = fx.feishu.updates.filter((u) => (u.card as { kind: string }).kind === "attention").at(-1)!.card as unknown as { screen: string[]; seq: number };
    expect(updated.screen).toEqual(["❯ 2. green", "moved down"]);
    expect(updated.seq).toBeGreaterThan(0);
    // 没有多开一张需要处理卡。
    expect(cardsOf(fx, "attention")).toHaveLength(before);
  });

  it("连着按两个键、第二个还在串行链里时切走：第二个键不会发到原终端", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.orca.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    expect((await fx.session.handleCardAction(keyAction("2", T0 + 200))).toast.type).toBe("success");
    expect(fx.orca.keys.map((k) => k.key)).toEqual(["2"]);

    // 第二个键排进串行链，核对被按住。
    let release!: () => void;
    fx.orca.freshGate = new Promise<void>((r) => { release = r; });
    const second = fx.session.handleCardAction(keyAction("2", T0 + 200));
    await vi.waitFor(() => expect(fx.orca.freshCalls.length).toBeGreaterThan(1));
    // 核对期间关掉这个终端：绑定没了。
    await fx.session.handleText(text({ messageId: "c-close2", text: "/close" }));
    expect(fx.session.currentScope()).toBeNull();
    release();
    expect((await second).toast.content).toContain("不是当前绑定");
    expect(fx.orca.keys.map((k) => k.key)).toEqual(["2"]);
  });
});

describe("session: /history、/overview、/shell (A6)", () => {
  it("A6: /history 读对话记录并分角色展示；/history more 在这 100 条里向前翻", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100, sessionId: "sess-1" });
    fx.orca.transcript = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}`, tools: [] }));
    type HistoryCard = { kind: string; messages: Array<{ text: string }>; hasOlder: boolean; screen: string[] | null; workspace: { id: string } };
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    const first = lastCard<HistoryCard>(fx);
    expect(first.kind).toBe("history");
    expect(first.messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 15}`));
    expect(first).toMatchObject({ hasOlder: true, screen: null, workspace: { id: WORKTREE } });
    await fx.session.handleText(text({ messageId: "h2", text: "/history more" }));
    expect(lastCard<HistoryCard>(fx).messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 5}`));
    await fx.session.handleText(text({ messageId: "h3", text: "/history more" }));
    expect(lastCard<HistoryCard>(fx)).toMatchObject({ hasOlder: false });
    expect(lastCard<HistoryCard>(fx).messages.map((m) => m.text)).toEqual(Array.from({ length: 5 }, (_, i) => `m${i}`));
    // 100 条只读一次。
    expect(fx.orca.transcriptCalls).toBe(1);
    expect(fx.orca.sends).toHaveLength(0);
  });

  it("历史卡片的翻页按钮只认发出来的那张卡", async () => {
    type HistoryCard = { messages: Array<{ text: string }> };
    const fx = await bound({ sessionId: "sess-1" });
    fx.orca.transcript = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `m${i}`, tools: [] }));
    await fx.session.handleText(text({ text: "/history" }));
    const messageId = `m-${fx.feishu.seq}`;
    const action = { action: "history_page" as const, latest: false };
    await fx.session.handleCardAction({ messageId: "another-message", chatId: CHAT, action });
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("历史卡片已过期"));
    const ok = await fx.session.handleCardAction({ messageId, chatId: CHAT, action });
    expect(ok.toast.type).toBe("loading");
    await vi.waitFor(() => expect(lastCard<HistoryCard>(fx).messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 5}`)));
    expect(fx.orca.transcriptCalls).toBe(1);
  });

  it("A6: agent read 报错或没有会话记录时，/history 回退到终端画面", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100, sessionId: "sess-1" });
    fx.orca.transcript = new Error("agent read failed");
    fx.orca.screen = ["❯ done", "❯ input line"];
    type HistoryCard = { kind: string; messages: unknown[]; screen: string[] | null };
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    expect(lastCard<HistoryCard>(fx)).toMatchObject({ kind: "history", messages: [], screen: ["❯ done", "❯ input line"] });
    await fx.session.handleText(text({ messageId: "h2", text: "/history more" }));
    expect(sentTexts(fx).at(-1)).toContain("没有更早的内容");

    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200, sessionId: null }));
    await fx.session.handleText(text({ messageId: "h3", text: "/history" }));
    expect(lastCard<HistoryCard>(fx).screen).toEqual(["❯ done", "❯ input line"]);
    expect(fx.orca.transcriptCalls).toBe(1);
  });

  it("A6: /overview 产出状态卡，不动绑定；状态读不到时也有回复", async () => {
    const fx = await bound();
    const before = (await load(fx)).binding;
    await fx.session.handleText(text({ messageId: "ov1", text: "/overview" }));
    const card = lastCard<Record<string, unknown>>(fx);
    expect(card).toMatchObject({
      kind: "overview", currentPaneKey: PANE, boundWorktreeId: WORKTREE, boundChatId: CHAT,
      status: { orca: { appVersion: "1.4.268", runtimeState: "ready" }, pollOk: true },
    });
    expect((await load(fx)).binding).toEqual(before);
    expect(fx.orca.sends).toHaveLength(0);

    fx.orca.statusBehavior = async () => { throw new Error("status boom"); };
    await fx.session.handleText(text({ messageId: "ov2", text: "/overview" }));
    expect(sentTexts(fx).at(-1)).toContain("状态读取失败");
  });

  it("A6: /shell pwd 的工作目录是绑定 workspace 的目录；未绑定时用默认目录", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "s1", text: "/shell pwd" }));
    expect(fx.shell.started[0]).toMatchObject({ command: "pwd", cwd: "/tmp/proj", chatId: CHAT });
    const unbound = await setup();
    await unbound.session.handleText(text({ messageId: "s2", text: "/shell pwd" }));
    expect(unbound.shell.started[0]?.cwd).toBe("/tmp");
  });

  it("危险命令先确认：取消不执行，确认后执行；命令里的引号和管道保持原样", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "s3", text: "/shell   git log --oneline | head -3  " }));
    expect(fx.shell.started[0]?.command).toBe("git log --oneline | head -3");

    await fx.session.handleText(text({ messageId: "s4", text: "/shell rm -rf build" }));
    expect(fx.shell.started).toHaveLength(1);
    const id = (await load(fx)).shellPending!.id;
    const cancel = await fx.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "shell_cancel", id } });
    expect(cancel.toast.type).toBe("success");
    expect(fx.shell.started).toHaveLength(1);

    await fx.session.handleText(text({ messageId: "s5", text: "/shell rm -rf build" }));
    const second = (await load(fx)).shellPending!.id;
    const ok = await fx.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "shell_confirm", id: second } });
    expect(ok.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.shell.started).toHaveLength(2));
    expect((await load(fx)).shellPending).toBeNull();
  });

  it("shell 任务结束时结果是一张卡片；结束后重启不重复报告；/shell 列出任务，/shell log 看输出", async () => {
    const fx = await bound();
    fx.shell.exit = { code: 2, output: "boom" };
    await fx.session.handleText(text({ messageId: "s6", text: "/shell ls" }));
    await vi.waitFor(() => expect(cardsOf(fx, "shellResult")).toHaveLength(1));
    expect(cardsOf(fx, "shellResult")[0]).toMatchObject({ job: { exitCode: 2 }, output: "boom" });
    // 先推结果再落盘：等记录本身落盘，再模拟重启。
    await vi.waitFor(async () => expect((await load(fx)).shellJobs.at(-1)?.notified).toBe(true));
    await fx.session.close();
    const before = fx.feishu.cards.length;
    const reopened = await fx.reopen();
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.feishu.cards.length).toBe(before);
    await reopened.handleText(text({ messageId: "s7", text: "/shell" }));
    expect(sentTexts(fx).at(-1)).toContain("ls");
    const id = fx.shell.started[0]!.id;
    await reopened.handleText(text({ messageId: "s8", text: `/shell log ${id}` }));
    expect(cardsOf(fx, "shellResult").at(-1)).toMatchObject({ output: "boom" });
  });
});

describe("session: 启动、持久化与收尾", () => {
  it("重启后恢复绑定并继续转发", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persisted());
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    await fx.session.handleText(text({ messageId: "m-after", text: "after restart" }));
    expect(fx.orca.sends).toEqual([{ ref: REF, text: "after restart" }]);
  });

  it("启动时上次绑定的终端已经不在：解除绑定、丢掉队列、回选择卡并说明原因", async () => {
    const fx = await setup([], persisted(["第一件排队消息比较长", "第二件"]));
    const notice = sentTexts(fx).find((t) => t.includes("已解除绑定"));
    expect(notice).toContain("上次绑定的终端已不在");
    expect(notice).toContain("丢掉 2 条排队消息：第一件排队消息比较长｜第二件");
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    expect(fx.feishu.cards.at(-1)?.card.kind).toBe("workspacePicker");
    expect(fx.orca.sends).toHaveLength(0);
  });

  it("启动时队列非空而绑定终端不忙：推进一次", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persisted(["上次没发出去的"]));
    await vi.waitFor(() => expect(fx.orca.sends.map((s) => s.text)).toEqual(["上次没发出去的"]));
    // 出队是发送成功之后才落盘的。
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
  });

  it("Orca 还没有快照时启动核对先不做，有了之后再做一次", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orca-session-"));
    const storePath = path.join(dir, "state.json");
    await createFileStore(storePath).save(persisted());
    const orca = new FakeOrca();
    orca.ready = false;
    const feishu = new FakeFeishu();
    const session = await createSession({
      ownerOpenId: OWNER, store: createFileStore(storePath), orca, feishu, cards: fakeCards, shell: fakeShell(), defaultCwd: "/tmp",
    });
    const fx: Fixture = { session, orca, feishu, shell: fakeShell(), storePath, sessions: [session], stops: [], beforeSave: null, reopen: async () => session };
    fixtures.push(fx);
    // 真实装配里由通知模块在每个轮询周期重试 startup()。
    fx.stops.push(registerNotifications(orca, { session: () => session, feishu, cards: fakeCards }));
    await session.startup();
    expect(feishu.texts).toEqual([]);
    orca.ready = true;
    orca.emit();
    await vi.waitFor(() => expect(feishu.texts.at(-1)?.text).toContain("已解除绑定"));
    orca.emit();
    await new Promise((r) => setTimeout(r, 10));
    expect(feishu.texts.filter((t) => t.text.includes("已解除绑定"))).toHaveLength(1);
  });

  it("agent 行消失：回复卡封口，队列清空并告诉用户丢了哪几条", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    fx.orca.setRow(null);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; phase: string; reason?: string }>(fx)).toMatchObject({ kind: "reply", phase: "已结束", reason: "agent 已退出" }));
    expect(sentTexts(fx).at(-1)).toBe("终端的 agent 已退出，丢掉 2 条排队消息：第一件｜第二件。");
    expect((await load(fx)).queue).toEqual({});
    expect(fx.orca.sends).toHaveLength(0);
  });

  it("markNotified 幂等；close 之后不再接收新事务", async () => {
    const fx = await bound();
    expect(await fx.session.markNotified(`${PANE}:done:1`)).toBe(true);
    expect(await fx.session.markNotified(`${PANE}:done:1`)).toBe(false);
    expect((await load(fx)).notified.map((n) => n.key)).toContain(`${PANE}:done:1`);
    await fx.session.close();
    await fx.session.handleText(text({ messageId: "m-late", text: "late" }));
    expect(fx.orca.sends).toHaveLength(0);
    expect(await fx.session.markNotified("x")).toBe(false);
  });

  it("重启时发现在途记录：不重发，只告诉用户去看终端", async () => {
    const state = persisted([]);
    state.inFlight[PANE] = { id: "q-x", text: "上次可能已经发出去的一条", at: 1 };
    const fx = await setup([terminal({ paneKey: PANE })], state);
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).join("\n")).toContain("可能已经发出");
    expect((await load(fx)).inFlight).toEqual({});
  });

  it("worktree 已被删除：发送前核对判终端不存在，解除绑定并回选择卡", async () => {
    const fx = await bound();
    fx.orca.workspaces = [];
    fx.orca.terminals.delete(WORKTREE);
    await fx.session.handleText(text({ messageId: "m-gone", text: "发不出去" }));
    expect(fx.orca.sends).toHaveLength(0);
    expect(sentTexts(fx).some((t) => t.includes("已解除绑定"))).toBe(true);
    expect((await load(fx)).binding?.target).toBeNull();
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
  });

  it("send 返回前快照就到了 done 和新正文：sentAt 发送前已登记，收尾只提醒一次且正文正确", async () => {
    const fx = await bound();
    let release!: () => void;
    fx.orca.sendGate = new Promise<void>((r) => { release = r; });
    const sending = fx.session.handleText(text({ messageId: "m1", text: "短轮次" }));
    await vi.waitFor(() => expect(fx.orca.sends).toHaveLength(1));
    // 发送还没返回，快照已经到 done 并带上新正文（“短轮次”）。
    fx.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 900, lastAssistantMessage: "短轮次的回答" }));
    release();
    await sending;
    await vi.waitFor(() => expect(cardsOf(fx, "reply").at(-1)?.text).toBe("短轮次的回答"));
    expect(sentTexts(fx).filter((t) => t.includes("已完成"))).toHaveLength(1);
    // 之后不会对同一轮再提醒一次。
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTexts(fx).filter((t) => t.includes("已完成"))).toHaveLength(1);
    expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(false);
  });
});

const chatTarget: Target = { kind: "chat", worktreeId: WORKTREE, sessionId: CHAT_SESSION };
const runningTurn = (turnId = "t1"): ChatTurnView => ({ working: true, actionablePromptIds: [], turn: { turnId, state: "running" }, items: [] });
const doneTurn = (turnId = "t1", text = "回答"): ChatTurnView =>
  ({ working: false, actionablePromptIds: [], turn: { turnId, state: "completed" }, items: [{ itemId: "a1", kind: "assistant", text }] });

/** 两层选择：展开 workspace，再点那个 Chat。firstView 是选中之后轮询读到的回合，默认在跑。 */
async function selectChat(fx: Fixture, firstView: ChatTurnView = runningTurn()): Promise<void> {
  fx.orca.workspaces[0]!.chats = [chat({ sessionId: CHAT_SESSION, title: "我的会话" })];
  fx.orca.chatTurns = [firstView];
  const picker = await openPicker(fx);
  await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision },
  });
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("sessionPicker"));
  expect(JSON.stringify(fx.feishu.updates.at(-1)?.card)).toContain("我的会话");
  const selected = await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_chat", worktreeId: WORKTREE, sessionId: CHAT_SESSION, pickerRevision: picker.revision },
  });
  expect(selected.toast.type).toBe("loading");
  await vi.waitFor(() => expect(fx.session.currentScope()?.target).toEqual(chatTarget));
  // 选择卡就地改成“当前 Chat”。
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("chatCurrent"));
}

/** 等一次轮询读完（pollChat 防重入：上一次没结束时会跳过紧跟着的那一次）。 */
const settlePoll = (): Promise<void> => new Promise((r) => setTimeout(r, 10));
/**
 * 选中 Chat 并让 live-replies 跟进一个正在跑的回合：打断要有可取消的那一轮（回复卡上的 token）。
 * 绑定后的第一次读取只作基线，所以先让它读到“上一轮已完成”，再让新回合开始。
 */
async function chatBusyInterrupt(): Promise<Fixture> {
  const st = emptyState();
  st.sendBehavior = "interrupt";
  const fx = await setup([terminal({ paneKey: PANE })], st);
  await selectChat(fx, finishedChat());
  fx.orca.emit();
  await settlePoll();
  fx.orca.chatTurns = [runningTurn()];
  fx.orca.emit();
  await vi.waitFor(() => expect(fx.session.liveReplies.chatTurnId(fx.session.currentScope())).toBe("t1"));
  return fx;
}

describe("session: Chat (C3)", () => {
  it("C3: 选中 Chat → 文本走 sendChat；忙时第二条进队列，回合结束后自动发出", async () => {
    const fx = await setup();
    await selectChat(fx, finishedChat());
    // 选中之后先让一次轮询读到基线（空闲）：绑定后第一次读取之前忙闲未知，消息会先进队列。
    fx.orca.emit();
    await settlePoll();
    expect(targetOf(await load(fx))).toEqual(chatTarget);

    // 第一条：空闲直发。
    await fx.session.handleText(text({ messageId: "c1", text: "第一句" }));
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一句" }]));
    expect(sentTexts(fx).at(-1)).toContain("已受理");

    // 这一轮被观察到在跑：开了回复卡。
    fx.orca.chatTurns = [runningTurn("t1")];
    fx.orca.emit();
    await vi.waitFor(() => expect(cardsOf(fx, "reply")).toHaveLength(1));

    // 第二条：这一轮还在跑 → 进队列，不直发。
    await fx.session.handleText(text({ messageId: "c2", text: "第二句" }));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("已排队"))).toBe(true));
    expect(fx.orca.sentChats).toHaveLength(1);

    // 回合结束：发完成提醒，并推进队列（第二条发出）。
    fx.orca.chatTurns = [doneTurn("t1", "最终回答")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([
      { sessionId: CHAT_SESSION, text: "第一句" },
      { sessionId: CHAT_SESSION, text: "第二句" },
    ]));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("已完成"))).toBe(true));
    expect(JSON.stringify(fx.feishu.updates.map((u) => u.card))).toContain("最终回答");
  });

  it("C3: 会话不在了（readChatTurn 返回 null）→ 解绑并回选择卡", async () => {
    const fx = await setup();
    await selectChat(fx);
    fx.orca.chatTurns = [null];
    fx.orca.emit();
    await vi.waitFor(async () => expect(targetOf(await load(fx))).toBeNull());
    expect(sentTexts(fx).some((t) => t.includes("Chat 会话已不在"))).toBe(true);
    expect(fx.feishu.cards.at(-1)?.card.kind).toBe("workspacePicker");
  });
});

describe("session: Chat interrupt (C5)", () => {
  const interruptedTurn = (turnId: string): ChatTurnView => ({ working: false, actionablePromptIds: [], turn: { turnId, state: "interrupted" }, items: [] });

  it("C5: Chat 忙时 interrupt：取消当前回合、等它进终态再发", async () => {
    const fx = await chatBusyInterrupt();
    fx.orca.chatTurns = [interruptedTurn("t1")];
    await fx.session.handleText(text({ messageId: "i1", text: "打断它" }));
    expect(fx.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "打断它" }]));
    expect(sentTexts(fx).some((t) => t.includes("已受理"))).toBe(true);
  });

  it("C5: Chat 忙时 interrupt：cancel 没生效就入队并提示", async () => {
    const fx = await chatBusyInterrupt();
    fx.orca.cancelResults = [{ ok: true, cancelled: false }];
    await fx.session.handleText(text({ messageId: "i2", text: "打断不了" }));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("打断没有生效，已排队"))).toBe(true));
    expect(fx.orca.sentChats).toHaveLength(0);
    expect(fx.orca.cancels).toHaveLength(1);
  });
});

describe("session: Chat 审批 (C4)", () => {
  it("C4: 审批卡经 session 点击 → respondApproval；别的聊天点击被拒", async () => {
    const fx = await setup();
    await selectChat(fx);
    fx.orca.chatTurns = [{ working: true, actionablePromptIds: ["p1"], turn: { turnId: "t1", state: "running" }, items: [] }];
    fx.orca.chatRequestScripts = [[{
      itemId: "ap-1", revision: 1, kind: "approval", toolName: "Bash", description: "Create file", detail: "{}",
      options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
    }]];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "chatApproval")).toBe(true));
    const card = fx.feishu.cards.find((c) => c.card.kind === "chatApproval")!;
    const buttons = (card.card as unknown as { buttons: Array<{ token: string; label: string }> }).buttons;
    expect(buttons.map((b) => b.label)).toEqual(["Allow", "Deny"]);

    // 来源校验：别的聊天点不动。
    const denied = await fx.session.handleCardAction({ messageId: "x", chatId: "other-chat", action: { action: "chat_option", t: buttons[0]!.token } });
    expect(denied.toast.type).toBe("info");
    expect(fx.orca.approvals).toHaveLength(0);

    const res = await fx.session.handleCardAction({ messageId: "x", chatId: CHAT, action: { action: "chat_option", t: buttons[1]!.token } });
    expect(res.toast).toEqual({ type: "success", content: "已拒绝" });
    expect(fx.orca.approvals).toEqual([{ sessionId: CHAT_SESSION, itemId: "ap-1", revision: 1, optionId: "deny" }]);
  });
});

// ───────── Chat：启动、关闭、历史、提醒、可用性 (C6) ─────────

const CHAT_KEY = `chat:${CHAT_SESSION}`;
const idleChat = (): ChatTurnView => ({ working: false, actionablePromptIds: [], turn: null, items: [] });
/** 选中 Chat，并让 live-replies 看到这一轮在跑（忙：新消息进队列）。 */
async function busyChat(agents: TerminalSummary[] = [terminal({ paneKey: PANE })]): Promise<Fixture> {
  const fx = await setup(agents);
  await selectChat(fx);
  fx.orca.emit();
  await vi.waitFor(() => expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(true));
  return fx;
}
type ChatHistoryCard = {
  kind: string; chat: { sessionId: string; title: string }; hasOlder: boolean; via: string;
  messages: Array<{ role: string; text: string; tools: string[] }>;
};

/** 上次进程留下的是 Chat 绑定，可能还带着队列。 */
function persistedChat(queue: string[] = []): PersistedState {
  const state = emptyState();
  state.binding = {
    chatId: CHAT, openId: OWNER, target: chatTarget, bindingRevision: 1, pickerMessageId: null, pickerRevision: 0, pickerWorkspaceId: null,
  };
  if (queue.length > 0) state.queue[CHAT_KEY] = queue.map((q, i) => ({ id: `q-${i}`, text: q, at: 1 }));
  return state;
}

describe("session: Chat 启动 (C6)", () => {
  const LAUNCHED_CHAT = { kind: "chat", worktreeId: WORKTREE, sessionId: "sess-chat" };

  it("C6: 「启动 agent」→ claude → Chat：launchChat 后自动绑定；新 Chat 还没进快照也不解绑，消息照发", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], undefined, (orca) => { orca.chatTurns = [idleChat()]; });
    const picker = await agentChosen(fx, "claude");
    expect(lastUpdate<{ workspace: { id: string } }>(fx)).toMatchObject({ workspace: { id: WORKTREE } });
    expect(fx.orca.launchChats).toHaveLength(0);
    expect((await onPicker(fx, picker, pickSurface("chat", "claude", picker.revision - 1))).toast.content).toContain("卡片已过期");
    expect(fx.orca.launchChats).toHaveLength(0);

    expect((await onPicker(fx, picker, pickSurface("chat", "claude", picker.revision))).toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.session.currentScope()?.target).toEqual(LAUNCHED_CHAT));
    expect(fx.orca.launchChats).toEqual([{ worktreeId: WORKTREE, agent: "claude" }]);
    expect(fx.orca.launched).toHaveLength(0);
    await vi.waitFor(() => expect(lastUpdate(fx)).toMatchObject({
      kind: "chatCurrent", chat: { sessionId: "sess-chat", agent: "claude", title: "claude", state: "done" }, availability: "available",
    }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(picker.messageId);
    expect(targetOf(await load(fx))).toEqual(LAUNCHED_CHAT);
    // 这张卡上的按钮随 revision 作废：再点不会开出第二个 Chat。
    expect((await onPicker(fx, picker, pickSurface("chat", "claude", picker.revision))).toast.content).toContain("卡片已过期");
    expect(fx.orca.launchChats).toHaveLength(1);

    // 新 Chat 发出第一条消息之前不进快照：轮询几次也不当成消失，绑定不动。
    fx.orca.emit();
    fx.orca.emit();
    expect(targetOf(await load(fx))).toEqual(LAUNCHED_CHAT);
    expect(sentTexts(fx).some((t) => t.includes("已不在"))).toBe(false);
    await fx.session.handleText(text({ messageId: "m1", text: "你好" }));
    expect(fx.orca.sentChats).toEqual([{ sessionId: "sess-chat", text: "你好" }]);
    // 发出之后行才出现：出现、变化都不影响绑定。
    const row = chat({ sessionId: "sess-chat", title: "你好", state: "working", stateStartedAt: T0 + 100 });
    fx.orca.workspaces[0]!.chats = [row];
    fx.orca.emit(chatChange(null, row));
    expect(targetOf(await load(fx))).toEqual(LAUNCHED_CHAT);
  });

  it("C6: agent 不支持 Chat：提示选终端，不自动改开终端；形态卡留着，再点“终端”照常启动", async () => {
    const fx = await setup();
    fx.orca.launchChatResults.push({ ok: false, reason: "unsupported", detail: "cline can't open as a chat here" });
    const picker = await agentChosen(fx, "cline");
    expect((await onPicker(fx, picker, pickSurface("chat", "cline", picker.revision))).toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("这个 agent 不支持 Chat，请选终端。"));
    expect(fx.orca.launched).toHaveLength(0);
    expect(fx.session.currentScope()).toBeNull();
    // 没有自动回退，也没有另发选择卡：形态卡还在。
    expect(fx.feishu.cards).toHaveLength(1);
    expect(lastUpdate<{ kind: string; agent: string }>(fx)).toMatchObject({ kind: "surfacePicker", agent: "cline" });
    await onPicker(fx, picker, pickSurface("terminal", "cline", picker.revision));
    await vi.waitFor(() => expect(fx.session.currentScope()?.target.kind).toBe("terminal"));
    expect(fx.orca.launched).toEqual([{ worktreeId: WORKTREE, agent: "cline" }]);
  });

  it("C6: Chat 开不出来：如实转告原因，不切换；CLI 没返回也一样", async () => {
    const fx = await setup();
    fx.orca.launchChatResults.push({ ok: false, reason: "failed", detail: "runtime_timeout: no answer" });
    const picker = await agentChosen(fx, "claude");
    await onPicker(fx, picker, pickSurface("chat", "claude", picker.revision));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("没能把 claude 开成 Chat（runtime_timeout: no answer），请稍后再试。"));
    expect(fx.session.currentScope()).toBeNull();
    fx.orca.launchChatResults.push("throw");
    await onPicker(fx, picker, pickSurface("chat", "claude", picker.revision));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("没能把 claude 开成 Chat（agent launch 没有返回），请稍后再试。"));
    expect(fx.session.currentScope()).toBeNull();
  });
});

describe("session: Chat /close (C6)", () => {
  it("C6: Chat 的 /close：closeChat 成功后解除绑定、清掉队列，之后不再往它发任何东西", async () => {
    const fx = await busyChat();
    const row = fx.orca.workspaces[0]!.chats[0]!;
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("已排队"))).toBe(true));
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.orca.closedChats).toEqual([CHAT_SESSION]);
    expect(fx.session.currentScope()).toBeNull();
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    expect(st.inFlight).toEqual({});
    expect(sentTexts(fx).at(-1)).toBe("已关闭当前 Chat，已解除绑定，丢掉 1 条排队消息：排队的一条。请重新选择终端。");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
    // 解绑之后：行消失（关闭后的那一次轮询）、回合结束都不再提醒；新的文字也不会再发给它（对已关闭的会话 send 会把它拉起来）。
    const cards = fx.feishu.cards.length;
    fx.orca.chatTurns = [doneTurn()];
    fx.orca.emit(chatChange(row, null));
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.feishu.cards.length).toBe(cards);
    await fx.session.handleText(text({ messageId: "m-after", text: "还会发吗" }));
    expect(fx.orca.sentChats).toHaveLength(0);
  });

  it("C6: /close 等待期间队列不出队；等待期间切到别的目标时只报告，不动新绑定", async () => {
    const fx = await busyChat([terminal({ paneKey: PANE }), OTHER]);
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    // 这一轮在关闭返回前结束：队列本来该推进，但关闭期间不能发（可能落在关闭之后，把会话拉起来）。
    fx.orca.chatTurns = [doneTurn()];
    let release!: () => void;
    fx.orca.closeChatGate = new Promise<void>((r) => { release = r; });
    const closing = fx.session.handleText(text({ messageId: "c-close", text: "/close" }));
    await vi.waitFor(() => expect(fx.orca.closedChats).toEqual([CHAT_SESSION]));
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.orca.sentChats).toHaveLength(0);

    // 关闭还没返回，用户切到了别的终端。
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: `m-${fx.feishu.seq}`, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({ messageId: cur.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: cur.revision } });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string }>(fx).kind).toBe("sessionPicker"));
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await closing;
    expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE);
    expect(sentTexts(fx).slice(-2)).toEqual([
      "Chat 已关闭，丢掉 1 条排队消息：排队的一条。",
      "已关闭当前 Chat；当前已绑定别的目标，没有改动它。",
    ]);
    expect(fx.orca.sentChats).toHaveLength(0);
  });

  it.each([
    [{ ok: false, reason: "not_connected", detail: "连不上 Orca 运行时" }, "暂时连不上 Orca 的 Chat 接口，请稍后再试"],
    [{ ok: false, reason: "incompatible", detail: "method_not_found" }, "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作"],
    [{ ok: false, reason: "unknown", detail: "runtime_timeout: Orca 运行时没有响应" }, "runtime_timeout: Orca 运行时没有响应"],
    [{ ok: false, reason: "rejected", detail: "agent_session_operation_invalid" }, "agent_session_operation_invalid"],
  ] as const)("C6: /close 关不掉（%j）：如实转告，绑定和队列都保留", async (result, expected) => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    fx.orca.closeChatResults.push(result);
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.orca.closedChats).toEqual([CHAT_SESSION]);
    const last = sentTexts(fx).at(-1)!;
    expect(last).toContain(expected);
    expect(last).toContain("绑定保留");
    expect(targetOf(await load(fx))).toEqual(chatTarget);
    expect((await load(fx)).queue[CHAT_KEY]).toHaveLength(1);
  });

  it("C6: Chat 接口不可用时 /close 不发 RPC，回固定文案；有消息在发送时先不关；未绑定时有提示", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "c0", text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("当前未绑定终端，没有可关闭的终端。");
    await selectChat(fx);
    for (const [state, expected] of [["unreachable", "暂时连不上"], ["incompatible", "不兼容"]] as const) {
      fx.orca.chatAvailabilityState = state;
      await fx.session.handleText(text({ messageId: `c-${state}`, text: "/close" }));
      expect(sentTexts(fx).at(-1)).toContain(expected);
      expect(sentTexts(fx).at(-1)).toContain("绑定保留");
    }
    expect(fx.orca.closedChats).toHaveLength(0);

    // 一条消息还在发送：这时关，它可能落在关闭之后把会话拉起来。
    fx.orca.chatAvailabilityState = "available";
    fx.orca.chatTurns = [idleChat()];
    fx.orca.emit();
    let release!: () => void;
    fx.orca.chatSendGate = new Promise<void>((r) => { release = r; });
    const sending = fx.session.handleText(text({ messageId: "m1", text: "正在发" }));
    await vi.waitFor(() => expect(fx.orca.sentChats).toHaveLength(1));
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("这个 Chat 还有一条消息没发完，请稍后再发 /close。");
    expect(fx.orca.closedChats).toHaveLength(0);
    release();
    await sending;
    await fx.session.handleText(text({ messageId: "c2", text: "/close" }));
    expect(fx.orca.closedChats).toEqual([CHAT_SESSION]);
    expect(fx.session.currentScope()).toBeNull();
  });
});

describe("session: Chat /history (C6)", () => {
  it("C6: Chat 接口可用时走 RPC 分页：/history more 带上一页的 olderCursor；翻页按钮只认发出来的那张卡", async () => {
    const fx = await setup();
    await selectChat(fx);
    const tool: ChatItem = { itemId: "t1", kind: "tool", name: "Bash", input: "{\"command\":\"ls\"}", status: "completed" };
    fx.orca.chatHistory = [
      { items: [{ itemId: "u2", kind: "user", text: "第二问" }, { itemId: "a2", kind: "assistant", text: "第二答" }, tool], olderCursor: "12@epoch-1" },
      { items: [{ itemId: "a0", kind: "assistant", text: "   " }, { itemId: "u1", kind: "user", text: "第一问" }], olderCursor: null },
    ];
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    const first = lastCard<ChatHistoryCard>(fx);
    expect(first).toMatchObject({ kind: "chatHistory", hasOlder: true, via: "rpc", chat: { sessionId: CHAT_SESSION, title: "我的会话" } });
    expect(first.messages).toEqual([
      { role: "user", tools: [], text: "第二问" },
      { role: "assistant", tools: [], text: "第二答" },
      { role: "assistant", tools: ["Bash（completed）"], text: "{\"command\":\"ls\"}" },
    ]);
    expect(fx.orca.chatHistoryCalls).toEqual([{ sessionId: CHAT_SESSION, before: null, limit: 10 }]);
    expect(fx.orca.transcriptCalls).toBe(0);

    const action = { action: "history_page" as const, latest: false };
    await fx.session.handleCardAction({ messageId: "another-message", chatId: CHAT, action });
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("历史卡片已过期"));
    const count = fx.feishu.cards.length;
    expect((await fx.session.handleCardAction({ messageId: `m-${fx.feishu.seq}`, chatId: CHAT, action })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(count + 1));
    const second = lastCard<ChatHistoryCard>(fx);
    expect(second).toMatchObject({ hasOlder: false, via: "rpc" });
    // 空消息不显示。
    expect(second.messages).toEqual([{ role: "user", tools: [], text: "第一问" }]);
    expect(fx.orca.chatHistoryCalls.at(-1)).toEqual({ sessionId: CHAT_SESSION, before: "12@epoch-1", limit: 10 });
    await fx.session.handleText(text({ messageId: "h3", text: "/history more" }));
    expect(sentTexts(fx).at(-1)).toBe("没有更早的内容了。");
    expect(fx.orca.chatHistoryCalls).toHaveLength(2);
  });

  it("C6: Chat 接口不可用时回退 agent read，在最近 100 条里向前翻，卡片注明来源", async () => {
    const fx = await setup();
    await selectChat(fx);
    fx.orca.chatAvailabilityState = "unreachable";
    fx.orca.transcript = Array.from({ length: 25 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, text: `m${i}`, tools: [] }));
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    expect(lastCard<ChatHistoryCard>(fx)).toMatchObject({ kind: "chatHistory", via: "cli", hasOlder: true });
    expect(lastCard<ChatHistoryCard>(fx).messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 15}`));
    expect(fx.orca.transcriptCalls).toBe(1);
    expect(fx.orca.chatHistoryCalls).toHaveLength(0);
    await fx.session.handleText(text({ messageId: "h2", text: "/history more" }));
    expect(lastCard<ChatHistoryCard>(fx).messages.map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 5}`));
    // 接口恢复不影响这一轮翻页：还是在这 100 条里，不重新读。
    fx.orca.chatAvailabilityState = "available";
    await fx.session.handleText(text({ messageId: "h3", text: "/history more" }));
    expect(lastCard<ChatHistoryCard>(fx)).toMatchObject({ via: "cli", hasOlder: false });
    expect(lastCard<ChatHistoryCard>(fx).messages.map((m) => m.text)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(fx.orca.transcriptCalls).toBe(1);
    await fx.session.handleText(text({ messageId: "h4", text: "/history more" }));
    expect(sentTexts(fx).at(-1)).toBe("没有更早的内容了。");
  });

  it("C6: 用 RPC 翻到一半接口不可用：位置不动并说明；恢复后接着翻", async () => {
    const fx = await setup();
    await selectChat(fx);
    fx.orca.chatHistory = [{ items: [{ itemId: "u2", kind: "user", text: "第二问" }], olderCursor: "12@epoch-1" }];
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    expect(lastCard<ChatHistoryCard>(fx).hasOlder).toBe(true);
    fx.orca.chatAvailabilityState = "unreachable";
    await fx.session.handleText(text({ messageId: "h2", text: "/history more" }));
    expect(sentTexts(fx).at(-1)).toContain("Chat 接口现在不可用");
    expect(fx.orca.transcriptCalls).toBe(0);
    fx.orca.chatAvailabilityState = "available";
    await fx.session.handleText(text({ messageId: "h3", text: "/history more" }));
    expect(fx.orca.chatHistoryCalls.at(-1)).toEqual({ sessionId: CHAT_SESSION, before: "12@epoch-1", limit: 10 });
  });
});

describe("session: Chat 提醒与切换 (C6)", () => {
  const CHAT_2 = { kind: "chat", worktreeId: WORKTREE, sessionId: "chat-2" };

  it("C6: 未绑定的 Chat 回合结束 → 带“切到这个会话”的短卡；点击后切换绑定，这张卡改成当前 Chat；同一次只提醒一次", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], undefined, (orca) => { orca.chatTurns = [idleChat()]; });
    await selectTerminal(fx);
    const working = chat({ sessionId: "chat-2", title: "另一个会话", state: "working", stateStartedAt: T0 + 100 });
    const ended = chat({ sessionId: "chat-2", title: "另一个会话", state: "done", stateStartedAt: T0 + 200, lastAssistantMessage: "好了" });
    fx.orca.workspaces[0]!.chats = [working];
    fx.orca.emit(chatChange(null, working));
    await new Promise((r) => setTimeout(r, 20));
    expect(cardsOf(fx, "chatEvent")).toHaveLength(0);
    fx.orca.workspaces[0]!.chats = [ended];
    fx.orca.emit(chatChange(working, ended));
    await vi.waitFor(() => expect(cardsOf(fx, "chatEvent")).toHaveLength(1));
    expect(lastCard(fx)).toMatchObject({
      kind: "chatEvent", ended: true, chat: { sessionId: "chat-2", state: "done" }, workspace: { id: WORKTREE, name: "master" },
    });
    // 同一次结束再投递一遍也不会再提醒。
    fx.orca.emit(chatChange(working, ended));
    await new Promise((r) => setTimeout(r, 20));
    expect(cardsOf(fx, "chatEvent")).toHaveLength(1);

    const messageId = `m-${fx.feishu.seq}`;
    const click = () => fx.session.handleCardAction({ messageId, chatId: CHAT, action: { action: "switch_chat", worktreeId: WORKTREE, sessionId: "chat-2" } });
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.session.currentScope()?.target).toEqual(CHAT_2));
    await vi.waitFor(() => expect(lastUpdate(fx)).toMatchObject({ kind: "chatCurrent", chat: { sessionId: "chat-2", title: "另一个会话" } }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(messageId);
    expect(targetOf(await load(fx))).toEqual(CHAT_2);
    expect((await click()).toast.content).toContain("已是当前会话");
  });

  it("C6: 会话已经不在就拒绝切换；快照里没有这一行时用 RPC 核对，隐藏的 Chat 也能切", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], undefined, (orca) => { orca.chatTurns = [idleChat()]; });
    await selectTerminal(fx);
    const click = () => fx.session.handleCardAction({ messageId: "m-x", chatId: CHAT, action: { action: "switch_chat", worktreeId: WORKTREE, sessionId: "chat-2" } });

    // 记录已经不在（recordMissing）。
    fx.orca.chatTurns = [null];
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("未切换：找不到这个 Chat 会话，保留原绑定。"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);

    // 不在快照里（隐藏）、接口又不可用：核对不了，不切换。
    fx.orca.chatAvailabilityState = "unreachable";
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("未切换：Chat 接口不可用，核对不了这个会话，保留原绑定。"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);

    // 接口可用：读得到回合就切过去（快照里没有它的行，卡上只有 workspace 和“Chat”）。
    fx.orca.chatAvailabilityState = "available";
    fx.orca.chatTurns = [idleChat()];
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.session.currentScope()?.target).toEqual(CHAT_2));
    await vi.waitFor(() => expect(lastUpdate(fx)).toMatchObject({ kind: "chatCurrent", chat: { sessionId: "chat-2", agent: null, title: "Chat", state: "done" } }));
  });

  it("C6: 群聊里点被转发的短卡：拒绝，绑定不变", async () => {
    const fx = await setup([terminal({ paneKey: PANE })]);
    await selectTerminal(fx);
    const group = await fx.session.handleCardAction({
      messageId: "m-card", chatId: "chat_group", action: { action: "switch_chat", worktreeId: WORKTREE, sessionId: "chat-2" },
    });
    expect(group.toast.content).toContain("无操作权限");
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect(fx.orca.chatTurnCalls).toBe(0);
  });

  it("C6: 隐藏导致的行消失不解绑：绑定和队列都保留，也不发提醒", async () => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    const row = fx.orca.workspaces[0]!.chats[0]!;
    fx.orca.workspaces[0]!.chats = [];
    const cards = fx.feishu.cards.length;
    fx.orca.emit(chatChange(row, null));
    await new Promise((r) => setTimeout(r, 20));
    expect(targetOf(await load(fx))).toEqual(chatTarget);
    expect((await load(fx)).queue[CHAT_KEY]).toHaveLength(1);
    expect(fx.feishu.cards.length).toBe(cards);
    expect(sentTexts(fx).some((t) => t.includes("已不在"))).toBe(false);
  });
});

describe("session: Chat 可用性 (C6)", () => {
  it("C6: Chat 接口不可用时写操作回固定文案，都不发出：发消息、审批、取消、关闭", async () => {
    const fx = await setup();
    await selectChat(fx, finishedChat());
    fx.orca.emit();
    await settlePoll();
    fx.orca.chatTurns = [{ working: true, actionablePromptIds: ["p1"], turn: { turnId: "t1", state: "running" }, items: [] }];
    fx.orca.chatRequestScripts = [[{
      itemId: "ap-1", revision: 1, kind: "approval", toolName: "Bash", description: "Create file", detail: "{}",
      options: [{ id: "allow", label: "Allow" }, { id: "deny", label: "Deny" }],
    }]];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.feishu.cards.some((c) => c.card.kind === "chatApproval")).toBe(true));
    await vi.waitFor(() => expect((cardsOf(fx, "reply").at(-1) as { cancelToken?: string }).cancelToken).toBeDefined());
    const tokens = (fx.feishu.cards.find((c) => c.card.kind === "chatApproval")!.card as unknown as { buttons: Array<{ token: string }> }).buttons;
    const cancelToken = (cardsOf(fx, "reply").at(-1) as { cancelToken?: string }).cancelToken!;

    for (const [state, expected] of [
      ["unreachable", "暂时连不上 Orca 的 Chat 接口，请稍后再试"],
      ["incompatible", "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作"],
    ] as const) {
      fx.orca.chatAvailabilityState = state;
      await fx.session.handleText(text({ messageId: `m-${state}`, text: "发一条" }));
      expect(sentTexts(fx).at(-1)).toBe(`${expected}。`);
      const approve = await fx.session.handleCardAction({ messageId: "x", chatId: CHAT, action: { action: "chat_option", t: tokens[0]!.token } });
      expect(approve.toast).toEqual({ type: "error", content: `${expected}。` });
      const cancel = await fx.session.handleCardAction({ messageId: "x", chatId: CHAT, action: { action: "chat_cancel", t: cancelToken } });
      expect(cancel.toast).toEqual({ type: "error", content: `${expected}。` });
      await fx.session.handleText(text({ messageId: `c-${state}`, text: "/close" }));
      expect(sentTexts(fx).at(-1)).toBe(`没能关闭这个 Chat：${expected}。绑定保留。`);
    }
    expect(fx.orca.sentChats).toHaveLength(0);
    expect(fx.orca.approvals).toHaveLength(0);
    expect(fx.orca.cancels).toHaveLength(0);
    expect(fx.orca.closedChats).toHaveLength(0);
  });

  it("C6: /overview 带着 Chat 接口状态", async () => {
    const fx = await setup();
    fx.orca.chatAvailabilityState = "incompatible";
    await fx.session.handleText(text({ messageId: "ov1", text: "/overview" }));
    expect(lastCard(fx)).toMatchObject({ kind: "overview", chatAvailability: "incompatible" });
  });

  it("C6: 启动时绑定的是 Chat：接口可用就按 RPC 核对（在就保留，记录不在才解绑）", async () => {
    const kept = await setup([terminal({ paneKey: PANE })], persistedChat(), (orca) => { orca.chatTurns = [idleChat()]; });
    expect(kept.session.currentScope()?.target).toEqual(chatTarget);
    expect(kept.orca.availabilityProbes).toBe(1);
    expect(kept.orca.chatTurnCalls).toBe(1);
    expect(sentTexts(kept).some((t) => t.includes("只读"))).toBe(false);

    const gone = await setup([terminal({ paneKey: PANE })], persistedChat(), (orca) => { orca.chatTurns = [null]; });
    expect(gone.session.currentScope()).toBeNull();
    expect(sentTexts(gone).some((t) => t.includes("上次绑定的 Chat 会话已不在"))).toBe(true);
  });

  it.each([
    ["unreachable", "暂时连不上 Orca 的 Chat 接口，请稍后再试"],
    ["incompatible", "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作"],
  ] as const)("C6: 启动时 Chat 接口不可用（%s）：保留绑定、提示只读、不出队；恢复后自动发出", async (state, expected) => {
    const fx = await setup([terminal({ paneKey: PANE })], persistedChat(["排队的一条"]), (orca) => {
      orca.chatTurns = [idleChat()];
      orca.chatAvailabilityState = state;
    });
    expect(fx.session.currentScope()?.target).toEqual(chatTarget);
    // 不可用时不做“会话还在不在”的判定。
    expect(fx.orca.chatTurnCalls).toBe(0);
    expect(sentTexts(fx)).toContain(`上次绑定的 Chat 现在只读：${expected}。仍可以选中它、看 /history；发消息、审批、取消、关闭现在都用不了。`);
    expect(fx.orca.sentChats).toHaveLength(0);
    expect((await load(fx)).queue[CHAT_KEY]).toHaveLength(1);
    // 忙闲未知（读不到回合，接口也不可用）：不推进队列，也不反复提示（只有真正尝试出队时才提示）。
    expect(sentTexts(fx).some((t) => t.includes("仍保留在队列中"))).toBe(false);
    fx.orca.emit();
    await settlePoll();
    expect(fx.orca.sentChats).toHaveLength(0);
    expect((await load(fx)).queue[CHAT_KEY]).toHaveLength(1);
    // 恢复后：第一次可用轮询建立基线，之后的轮询推进队列。
    fx.orca.chatAvailabilityState = "available";
    fx.orca.emit();
    await settlePoll();
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "排队的一条" }]));
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
  });
});

// ───────── Chat：代码审阅修复（第二轮） ─────────

/** 空闲的 Chat：history-turn-completed.json 经适配层投影后的样子，latestTurn 是一个已经完成的回合。 */
const FINISHED_TURN = "18a32c3f-90ba-4d65-871a-a8e6194a9c0f";
const finishedChat = (answer = "PONG1"): ChatTurnView => ({
  working: false, actionablePromptIds: [], turn: { turnId: FINISHED_TURN, state: "completed", outcome: "success" },
  items: [{ itemId: "claude:e3ef2db4", kind: "assistant", text: answer }],
});
const INCOMPATIBLE_TEXT = "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作";
const settledTexts = (fx: Fixture): string[] => sentTexts(fx).filter((t) => /^[^·]+ · (已完成|失败|已取消)$/.test(t));

describe("session: Chat 绑定基线与重启（审阅修复）", () => {
  it("选中一个上一轮早已完成的 Chat：不收到回复卡和“已完成”提醒；之后发的一条消息，回复卡和提醒都属于新回合", async () => {
    const fx = await setup();
    await selectChat(fx, finishedChat("旧回答"));
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(cardsOf(fx, "reply")).toEqual([]);
    expect(settledTexts(fx)).toEqual([]);

    await fx.session.handleText(text({ messageId: "m1", text: "新问题" }));
    expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "新问题" }]);
    fx.orca.chatTurns = [runningTurn("t2")];
    fx.orca.emit();
    await vi.waitFor(() => expect(cardsOf(fx, "reply")).toHaveLength(1));
    fx.orca.chatTurns = [doneTurn("t2", "新回答")];
    fx.orca.emit();
    await vi.waitFor(() => expect(settledTexts(fx)).toEqual(["我的会话 · 已完成"]));
    expect(JSON.stringify(cardsOf(fx, "reply"))).not.toContain("旧回答");
    expect(JSON.stringify(fx.feishu.updates.map((u) => u.card))).toContain("新回答");
  });

  it("选中后立刻连发两条（第一次读取之前）：忙闲未知，两条都进队列；基线读到旧回合也只作基线", async () => {
    const fx = await setup();
    await selectChat(fx, finishedChat("旧回答"));
    await fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    // 绑定后的第一次读取还没回来：忙闲未知，两条都不直发。
    expect(fx.orca.sentChats).toEqual([]);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["第一条", "第二条"]);
    expect(sentTexts(fx).at(-1)).toBe("正在读取会话状态，消息已排队，读取完成后本轮结束后发送。");
    // 第一次读取读到的还是发送前的那一轮（已完成）：只作基线，不提醒。
    fx.orca.emit();
    await settlePoll();
    expect(fx.orca.sentChats).toEqual([]);
    expect(settledTexts(fx)).toEqual([]);
    expect(cardsOf(fx, "reply")).toEqual([]);

    // 基线是空闲：下个周期推进队列，第一条发出，第二条还留在队列里。
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]));
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["第二条"]);

    // 新回合开始、结束：只提醒这一次，然后才发第二条。
    fx.orca.chatTurns = [runningTurn("t2")];
    fx.orca.emit();
    await vi.waitFor(() => expect(cardsOf(fx, "reply")).toHaveLength(1));
    fx.orca.chatTurns = [doneTurn("t2", "新回答")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["第一条", "第二条"]));
    expect(settledTexts(fx)).toEqual(["我的会话 · 已完成"]);
  });

  it("选中一个正在跑的 Chat 后立刻发消息：忙闲未知，进队列、不注入当前回合；这一轮结束后才发出", async () => {
    const fx = await setup();
    await selectChat(fx, runningTurn("t1"));
    await fx.session.handleText(text({ messageId: "m1", text: "别插队" }));
    // 修复前：绑定后第一次读取之前被当成空闲，这条会直接发进正在跑的 t1。
    expect(fx.orca.sentChats).toEqual([]);
    expect(sentTexts(fx).at(-1)).toBe("正在读取会话状态，消息已排队，读取完成后本轮结束后发送。");
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["别插队"]);
    // 第一次读取读到的是绑定前就在跑的 t1：只作基线，不开卡、不提醒、也不出队。
    fx.orca.emit();
    await settlePoll();
    expect(fx.orca.sentChats).toEqual([]);
    expect(cardsOf(fx, "reply")).toEqual([]);
    expect(settledTexts(fx)).toEqual([]);
    // 这一轮结束：提醒一次，然后才发出排队的消息。
    fx.orca.chatTurns = [doneTurn("t1", "旧回合完成")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "别插队" }]));
    expect(settledTexts(fx)).toEqual(["我的会话 · 已完成"]);
  });

  it("重启时 Chat 正在跑（启动核对读到 working）：队列不出队，这一轮结束后才发出", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persistedChat(["排队的一条"]), (orca) => { orca.chatTurns = [runningTurn("t1")]; });
    expect(fx.session.currentScope()?.target).toEqual(chatTarget);
    await new Promise((r) => setTimeout(r, 20));
    // 修复前：启动核对一过就把队首发进了正在跑的这一轮。
    expect(fx.orca.sentChats).toEqual([]);
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.orca.sentChats).toEqual([]);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["排队的一条"]);
    expect(settledTexts(fx)).toEqual([]);

    fx.orca.chatTurns = [doneTurn("t1", "做完了")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "排队的一条" }]));
    expect(settledTexts(fx)).toEqual(["Chat · 已完成"]);
  });

  it("重启时 Chat 已空闲（启动核对读到 working 为假）：上次留下的队列照常推进", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persistedChat(["上次没发出去的"]), (orca) => { orca.chatTurns = [finishedChat()]; });
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "上次没发出去的" }]));
    expect(settledTexts(fx)).toEqual([]);
  });
});

describe("session: Chat 发送结果不兼容（审阅修复）", () => {
  it("出队时接口不兼容（sendChat → incompatible）：消息留在队首、提示不兼容的固定文案，不丢；运行时恢复后发出", async () => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "q1", text: "留着" }));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("已排队"))).toBe(true));
    fx.orca.chatSendResults.push({ ok: false, reason: "incompatible", detail: "method_not_found: Unknown method" });
    fx.orca.chatTurns = [doneTurn()];
    fx.orca.emit();
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe(`排队的消息还没发出：${INCOMPATIBLE_TEXT}。仍保留在队列中，稍后自动再试；/queue 可查看或清空。`));
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["留着"]);
    // 适配层此时已把缓存降成 incompatible：之后的轮询也不再试，提示不重复。
    fx.orca.chatAvailabilityState = "incompatible";
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "留着" }]);
    expect(sentTexts(fx).filter((t) => t.includes("仍保留在队列中"))).toHaveLength(1);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["留着"]);

    fx.orca.chatAvailabilityState = "available";
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["留着", "留着"]));
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
  });

  it("直发时接口不兼容：回不兼容的固定文案（消息未发送），不说“Orca 拒绝了这条消息”", async () => {
    const fx = await setup();
    await selectChat(fx, finishedChat());
    // 先读到基线（空闲），这条才会直发；忙闲未知时是进队列的。
    fx.orca.emit();
    await settlePoll();
    fx.orca.chatSendResults.push({ ok: false, reason: "incompatible", detail: "method_not_found: Unknown method" });
    await fx.session.handleText(text({ messageId: "m1", text: "发一条" }));
    expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "发一条" }]);
    expect(sentTexts(fx).at(-1)).toBe(`${INCOMPATIBLE_TEXT}。这条消息未发送。`);
    expect((await load(fx)).deliveries["m1"]?.state).toBe("rejected");
    expect((await load(fx)).queue).toEqual({});
    expect(targetOf(await load(fx))).toEqual(chatTarget);
  });
});

describe("session: Chat interrupt 等待（审阅修复）", () => {
  const interruptedTurn = (turnId: string): ChatTurnView => ({ working: false, actionablePromptIds: [], turn: { turnId, state: "interrupted" }, items: [] });

  it("取消之后另一个回合已经开始：不把消息发进新回合，入队并提示打断没有生效", async () => {
    const fx = await chatBusyInterrupt();
    fx.orca.chatTurns = [runningTurn("t2")];
    await fx.session.handleText(text({ messageId: "i3", text: "别插队" }));
    expect(fx.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    expect(fx.orca.sentChats).toEqual([]);
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("打断没有生效，已排队"))).toBe(true));
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["别插队"]);
  });

  it("A 已结束、只是 working 还没落下（latestTurn 仍是 A、working 为真）：不当成已停下，入队并提示", async () => {
    const fx = await chatBusyInterrupt();
    fx.orca.chatTurns = [{ working: true, actionablePromptIds: [], turn: { turnId: "t1", state: "interrupted" }, items: [] }];
    await fx.session.handleText(text({ messageId: "i6", text: "接着说" }));
    expect(fx.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    expect(fx.orca.sentChats).toEqual([]);
    expect(sentTexts(fx).at(-1)).toBe("打断没有生效，已排队，本轮结束后发送。");
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["接着说"]);
  });

  it("绑定到一个回合正在跑的 Chat（按规则不开回复卡）：忙时 interrupt 仍然能取消这一轮，等它结束再发", async () => {
    const st = emptyState();
    st.sendBehavior = "interrupt";
    const fx = await setup([terminal({ paneKey: PANE })], st);
    await selectChat(fx);
    fx.orca.emit();
    await settlePoll();
    expect(cardsOf(fx, "reply")).toEqual([]);
    expect(fx.session.liveReplies.chatTurnId(fx.session.currentScope())).toBe("t1");
    fx.orca.chatTurns = [interruptedTurn("t1")];
    await fx.session.handleText(text({ messageId: "i7", text: "打断它" }));
    expect(fx.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "打断它" }]);
  });

  it("interrupt 等待期间又来一条：第二条直接进队列，不并发第二次取消", async () => {
    const fx = await chatBusyInterrupt();
    let release!: () => void;
    fx.orca.chatCancelGate = new Promise<void>((r) => { release = r; });
    const first = fx.session.handleText(text({ messageId: "i1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.cancels).toHaveLength(1));
    const second = fx.session.handleText(text({ messageId: "i2", text: "第二条" }));
    await new Promise((r) => setTimeout(r, 20));
    // 修复前：第二条也走 interrupt，排着队等第二次 cancelChat。
    expect(sentTexts(fx).at(-1)).toBe("已排队（第 1 条），本轮结束后发送。发 /queue 可查看。");
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["第二条"]);
    fx.orca.chatTurns = [interruptedTurn("t1")];
    release();
    await Promise.all([first, second]);
    expect(fx.orca.cancels).toEqual([{ sessionId: CHAT_SESSION, turnId: "t1" }]);
    expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]);
  });

  it.each([
    ["readChatTurn 返回 null", (fx: Fixture) => { fx.orca.chatTurns = [null]; }],
    ["cancelChat 返回 gone", (fx: Fixture) => { fx.orca.cancelResults = [{ ok: false, reason: "gone" }]; }],
  ] as const)("等待中会话不在了（%s）：拒发、解绑、回选择卡，不把消息排进死会话", async (_label, arrange) => {
    const fx = await chatBusyInterrupt();
    arrange(fx);
    await fx.session.handleText(text({ messageId: "i4", text: "别排进去" }));
    expect(fx.orca.sentChats).toEqual([]);
    expect(sentTexts(fx).some((t) => t.includes("打断没有生效，已排队"))).toBe(false);
    expect(sentTexts(fx)).toContain("这个 Chat 会话已不在，消息未发送。");
    expect(targetOf(await load(fx))).toBeNull();
    expect((await load(fx)).queue).toEqual({});
    expect((await load(fx)).deliveries["i4"]?.state).toBe("rejected");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("workspacePicker");
  });

  it("等待中接口变得不兼容（cancelChat → incompatible）：入队并提示不兼容，不丢消息", async () => {
    const fx = await chatBusyInterrupt();
    fx.orca.cancelResults = [{ ok: false, reason: "incompatible", detail: "method_not_found: Unknown method" }];
    await fx.session.handleText(text({ messageId: "i5", text: "先留着" }));
    expect(fx.orca.sentChats).toEqual([]);
    expect(sentTexts(fx).at(-1)).toBe(`打断没有生效，已排队：${INCOMPATIBLE_TEXT}。接口恢复且本轮结束后发送。`);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["先留着"]);
    expect((await load(fx)).deliveries["i5"]?.state).toBe("accepted");
    expect(targetOf(await load(fx))).toEqual(chatTarget);
  });
});

describe("session: Chat /close 进行中（审阅修复）", () => {
  it.each(["queue", "steer", "interrupt"] as const)("/close 结果未回时发文字（忙时处置 %s）：不送达；关闭成功后解绑，会话没有被拉起", async (behavior) => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "beh", text: `/behavior ${behavior}` }));
    let release!: () => void;
    fx.orca.closeChatGate = new Promise<void>((r) => { release = r; });
    // 先发 /close，紧跟着发文字：关闭刚开始、结果还没回。
    const closing = fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    await fx.session.handleText(text({ messageId: "m1", text: "关闭期间发的" }));
    await vi.waitFor(() => expect(fx.orca.closedChats).toEqual([CHAT_SESSION]));
    expect(sentTexts(fx).at(-1)).toBe("这个 Chat 正在关闭，消息未发送。");
    // 等结果期间再发一条，也一样。
    await fx.session.handleText(text({ messageId: "m2", text: "还在等关闭结果" }));
    expect(sentTexts(fx).at(-1)).toBe("这个 Chat 正在关闭，消息未发送。");
    expect(fx.orca.sentChats).toEqual([]);
    expect(fx.orca.cancels).toEqual([]);
    expect((await load(fx)).queue).toEqual({});
    expect((await load(fx)).deliveries["m1"]?.state).toBe("rejected");
    expect((await load(fx)).deliveries["m2"]?.state).toBe("rejected");
    // 这时再发一次 /close：说明正在关，不重复关。
    await fx.session.handleText(text({ messageId: "c2", text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("这个 Chat 正在关闭，请稍候。");
    expect(fx.orca.closedChats).toEqual([CHAT_SESSION]);

    release();
    await closing;
    expect(fx.session.currentScope()).toBeNull();
    expect(sentTexts(fx).at(-1)).toBe("已关闭当前 Chat，已解除绑定。请重新选择终端。");
    // 关闭之后：轮询、队列都不会再碰这个会话（对已关闭的会话 send 会把它拉起来）。
    fx.orca.emit();
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 20));
    expect(fx.orca.sentChats).toEqual([]);
    expect(targetOf(await load(fx))).toBeNull();
  });

  it("/close 等待写盘期间切到别的目标：关闭的是受理时的 Chat，不是切换后的目标", async () => {
    const fx = await busyChat([terminal({ paneKey: PANE }), OTHER]);
    // 受理 /close 之后的第一次落盘（consume）被按住。
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let armed = true;
    fx.beforeSave = () => { if (!armed) return; armed = false; return gate; };
    const closing = fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    await vi.waitFor(() => expect(armed).toBe(false));
    // 关闭还在等写盘，用户从短卡切到了别的终端（切绑定本身不需要落盘）。
    await fx.session.handleCardAction({ messageId: "m-x", chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await closing;
    // 修复前：handleClose 会再读一次绑定，把切换后的终端关掉。
    expect(fx.orca.closedChats).toEqual([CHAT_SESSION]);
    expect(fx.orca.closed).toEqual([]);
    expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE);
  });

  it("steer 下消息受理后在落盘处被按住、期间绑定切走：这条不再发进原来的会话", async () => {
    const fx = await busyChat([terminal({ paneKey: PANE }), OTHER]);
    await fx.session.handleText(text({ messageId: "beh", text: "/behavior steer" }));
    // 第一条直发并完成（发送位空出来）。
    await fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]));
    // 第二条受理后在落盘处被按住。
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => { releaseSave = r; });
    let armed = true;
    fx.beforeSave = () => { if (!armed) return; armed = false; return saveGate; };
    const second = fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    await vi.waitFor(() => expect(armed).toBe(false));
    // 期间切到别的终端。
    await fx.session.handleCardAction({ messageId: "m-x", chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    releaseSave();
    await second;
    // 修复前：第二条不复查绑定，直接 sendChat 到原会话。
    expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["第一条"]);
  });
});

describe("session: 终端 interrupt 等待期间的第二条（审阅修复）", () => {
  it("第二条进队列，不再发第二个 Esc", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "c1", text: "/behavior interrupt" }));
    const first = fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.keys).toHaveLength(1));
    // Esc 之后还在等轮次停下（最多 3 个周期）：这时又来一条。
    const second = fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toBe("已排队（第 1 条），本轮结束后发送。发 /queue 可查看。"));
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 5));
      fx.orca.emit();
    }
    await Promise.all([first, second]);
    expect(fx.orca.keys).toEqual([{ ref: REF, key: "esc" }]);
    // 第一条等满 3 个周期才入队，所以排在第二条后面。
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第二条", "第一条"]);
    expect(fx.orca.sends).toEqual([]);
  });
});

// ───────── Chat：代码审阅修复（第四轮） ─────────

/**
 * 手工建一个停在“启动核对还没完成”的 session：不 await startup()，由用例在核对期间操作。
 * configure 在 createSession 之前改替身；返回的 starting 是那次 startup() 的 Promise。
 */
async function startupPending(
  state: PersistedState,
  configure?: (orca: FakeOrca) => void,
): Promise<{ fx: Fixture; starting: Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orca-session-"));
  const storePath = path.join(dir, "state.json");
  await createFileStore(storePath).save(state);
  const orca = new FakeOrca();
  orca.workspaces = [workspace([terminal({ paneKey: PANE })])];
  configure?.(orca);
  const feishu = new FakeFeishu();
  const shell = fakeShell();
  const realStore = createFileStore(storePath);
  const fx: Fixture = { session: null as unknown as SessionController, orca, feishu, shell, storePath, sessions: [], stops: [], beforeSave: null, reopen: null as unknown as Fixture["reopen"] };
  const store: Store = {
    load: () => realStore.load(),
    save: async (s) => {
      if (fx.beforeSave) await fx.beforeSave();
      await realStore.save(s);
    },
  };
  const session = await createSession({
    ownerOpenId: OWNER, store, orca, feishu, cards: fakeCards, shell, defaultCwd: "/tmp", shellPollMs: 5,
  });
  fx.stops.push(registerNotifications(orca, { session: () => session, feishu, cards: fakeCards }));
  fx.sessions.push(session);
  fx.session = session;
  fx.reopen = async () => session;
  fixtures.push(fx);
  const starting = session.startup();
  return { fx, starting };
}

describe("session: Chat 审阅修复（第四轮）", () => {
  it("忙时排队：受理后在落盘处被按住、期间绑定切走：这条不会静默留在旧会话的队列里", async () => {
    const fx = await busyChat([terminal({ paneKey: PANE }), OTHER]);
    // 受理之后的第 2 次落盘（enqueueMessage 里那次）被按住：消息已经进队列、回复还没发。
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((r) => { releaseSave = r; });
    let saves = 0;
    fx.beforeSave = () => { saves += 1; if (saves === 2) return saveGate; };
    const sending = fx.session.handleText(text({ messageId: "m1", text: "忙时发的" }));
    await vi.waitFor(() => expect(saves).toBe(2));
    // 期间切到别的终端。
    await fx.session.handleCardAction({ messageId: "m-x", chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    releaseSave();
    await sending;
    // 修复前：没有回复，消息静默留在旧 Chat 的队列里。
    expect(sentTexts(fx).at(-1)).toBe("会话已切换，这条消息未发送。");
    expect((await load(fx)).queue[CHAT_KEY] ?? []).toEqual([]);
  });

  it("出队写盘期间会话又变忙（新回合开跑）：队首放回队列，不并进新的回合", async () => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    await vi.waitFor(() => expect(sentTexts(fx).some((t) => t.includes("已排队"))).toBe(true));
    // 这一轮结束会触发一次出队；出队写盘被按住。
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let armed = false;
    fx.beforeSave = () => { if (armed) return gate; };
    armed = true;
    fx.orca.chatTurns = [doneTurn("t1", "做完了")];
    fx.orca.emit();
    await vi.waitFor(() => expect(armed).toBe(true));
    // 还没发出去：会话又忙了（另一个回合在跑）。
    fx.orca.chatTurns = [runningTurn("t2")];
    fx.orca.emit();
    await settlePoll();
    armed = false;
    release();
    await new Promise((r) => setTimeout(r, 30));
    // 修复前：不复查忙闲，队首直接发进 t2。
    expect(fx.orca.sentChats).toEqual([]);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["排队的一条"]);
  });

  it("启动核对还没读完（绑定 Chat）时发消息与出队：忙闲未知，进队列、不出队；核对完成后按视图处理", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { fx, starting } = await startupPending(persistedChat(["上次留下的"]), (orca) => {
      orca.chatTurns = [runningTurn("t1")];
      orca.chatReadGate = gate;
    });
    await vi.waitFor(() => expect(fx.orca.chatTurnCalls).toBe(1));
    // 启动还没核对完：这时发一条文字，忙闲未知 → 进队列，不直发。
    await fx.session.handleText(text({ messageId: "m1", text: "窗口内发的" }));
    expect(fx.orca.sentChats).toEqual([]);
    expect(sentTexts(fx).at(-1)).toBe("正在读取会话状态，消息已排队，读取完成后本轮结束后发送。");
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["上次留下的", "窗口内发的"]);
    // 一个成功轮询周期也不会把上次留下的队首发出去（忙闲未知）。
    fx.orca.emit();
    await new Promise((r) => setTimeout(r, 10));
    expect(fx.orca.sentChats).toEqual([]);
    release();
    await starting;
    // 核对读到的是正在跑的 t1：只作基线，队列仍不出队。
    expect(fx.session.currentScope()?.target).toEqual(chatTarget);
    expect(fx.orca.sentChats).toEqual([]);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["上次留下的", "窗口内发的"]);
    // 这一轮结束：提醒一次，然后才发出队首。
    fx.orca.chatTurns = [doneTurn("t1", "做完了")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["上次留下的"]));
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["窗口内发的"]);
  });

  it("启动核对读到的是 A、期间用户切到了 B：迟到的结果不装到 B 上（B 的视图保留）", async () => {
    const B_CHAT: Target = { kind: "chat", worktreeId: WORKTREE, sessionId: "chat-sess-2" };
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { fx, starting } = await startupPending(persistedChat(), (orca) => {
      // 先给 B 的读取（切换时），再给 A 的读取（启动核对，被门按住）。
      orca.chatTurns = [runningTurn("tB"), runningTurn("tA")];
      orca.chatReadGate = gate;
    });
    await vi.waitFor(() => expect(fx.orca.chatTurnCalls).toBe(1));
    // A 的读取被按住；用户切到 B，B 的读取不再等门。
    fx.orca.chatReadGate = null;
    const res = await fx.session.handleCardAction({ messageId: "m", chatId: CHAT, action: { action: "switch_chat", worktreeId: WORKTREE, sessionId: "chat-sess-2" } });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.session.currentScope()?.target).toEqual(B_CHAT));
    await vi.waitFor(() => expect(fx.session.liveReplies.chatTurnId(fx.session.currentScope())).toBe("tB"));
    release();
    await starting;
    // 修复前：A 的迟到视图盖到 B 上，之后打断 B 会拿 A 的 turnId 去 cancelChat。
    expect(fx.session.currentScope()?.target).toEqual(B_CHAT);
    expect(fx.session.liveReplies.chatTurnId(fx.session.currentScope())).toBe("tB");
  });

  it("interrupt 的 turnId 取受理时的那个：受理时还没有可取消的回合，之后新回合出现也不取消它", async () => {
    const st = emptyState();
    st.sendBehavior = "interrupt";
    const fx = await setup([terminal({ paneKey: PANE })], st);
    await selectChat(fx, finishedChat());
    fx.orca.emit();
    await settlePoll();
    expect(fx.session.liveReplies.chatTurnId(fx.session.currentScope())).toBeNull();
    // 第一条直发；发送返回后忙闲来自“已发出未观察到”，当前回合还不知道。
    await fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]));
    const second = fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    // 等 m2 走到受理点（此时当前回合仍是未知），再让新回合出现。
    await new Promise((r) => setTimeout(r, 50));
    fx.orca.chatTurns = [runningTurn("tB")];
    fx.orca.emit();
    await second;
    // 修复前：写队列里重新解析到 tB，cancelChat(tB)。
    expect(fx.orca.cancels).toEqual([]);
    expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["第一条"]);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["第二条"]);
    expect(sentTexts(fx).some((t) => t.includes("打断没有生效，已排队"))).toBe(true);
  });

  it("steer：第一条在途、第二条并发、再 /close：关闭被挡下（还有一条在发），两条都发出，没有在关闭之后再落地", async () => {
    const fx = await busyChat();
    await fx.session.handleText(text({ messageId: "beh", text: "/behavior steer" }));
    let releaseSend!: () => void;
    fx.orca.chatSendGate = new Promise<void>((r) => { releaseSend = r; });
    const first = fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "第一条" }]));
    // 第二条并发：抢不到发送位，排在这一条后面（steer 会并入同一轮）。
    const second = fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    await settlePoll();
    // /close：还有一条没发完，被挡下。
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.orca.closedChats).toEqual([]);
    expect(sentTexts(fx).at(-1)).toBe("这个 Chat 还有一条消息没发完，请稍后再发 /close。");
    releaseSend();
    await Promise.all([first, second]);
    expect(fx.orca.sentChats.map((s) => s.text)).toEqual(["第一条", "第二条"]);
    expect(fx.session.currentScope()?.target).toEqual(chatTarget);
  });

  it("启动时 RPC 不可达、恢复后 Chat 正在跑：恢复后首个周期不当成空闲出队，等这一轮结束才发", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persistedChat(["排队的一条"]), (orca) => {
      orca.chatTurns = [runningTurn("t1")];
      orca.chatAvailabilityState = "unreachable";
    });
    expect(fx.session.currentScope()?.target).toEqual(chatTarget);
    expect(fx.orca.sentChats).toHaveLength(0);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["排队的一条"]);
    fx.orca.chatAvailabilityState = "available";
    fx.orca.emit();
    await settlePoll();
    // 恢复后的第一次读取读到正在跑的 t1：只作基线，不出队。
    expect(fx.orca.sentChats).toHaveLength(0);
    expect((await load(fx)).queue[CHAT_KEY]?.map((q) => q.text)).toEqual(["排队的一条"]);
    fx.orca.chatTurns = [doneTurn("t1", "做完了")];
    fx.orca.emit();
    await vi.waitFor(() => expect(fx.orca.sentChats).toEqual([{ sessionId: CHAT_SESSION, text: "排队的一条" }]));
  });
});
