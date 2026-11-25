import { describe, expect, it, vi } from "vitest";
import { registerNotifications } from "../server/notifications.js";
import type { CardBuilders, ChatSummary, FeishuCard, NotificationDeps, SessionController, TerminalSummary } from "../server/contracts.js";
import { PANE, T0, WORKTREE, FakeOrca, chat, chatChange, terminal, workspace } from "./fake-orca.js";

const OTHER = "tab-2:leaf-2";
const other = (state: TerminalSummary["state"], n: number) =>
  terminal({ paneKey: OTHER, handle: "term_2", title: "别的终端", state, stateStartedAt: T0 + n });

async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

function setup(boundTargetKey: string | null = PANE) {
  const orca = new FakeOrca();
  orca.workspaces = [workspace([terminal({ paneKey: PANE }), other("done", 0)], { name: "api" })];
  const notified = new Set<string>();
  const apply = vi.fn();
  const poll = vi.fn(async () => {});
  const startup = vi.fn(async () => {});
  const pumpQueue = vi.fn();
  let session: SessionController | null = {
    boundTargetKey: () => boundTargetKey,
    boundChatId: () => "chat-1",
    markNotified: async (key: string) => { if (notified.has(key)) return false; notified.add(key); return true; },
    liveReplies: { apply, poll },
    startup,
    pumpQueue,
  } as unknown as SessionController;
  const feishu = {
    sendText: vi.fn(async () => {}),
    sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => "msg-1"),
    updateCard: vi.fn(async () => {}),
  };
  const cards = {
    terminalEvent: (input: Record<string, unknown>) => ({ kind: "terminalEvent", ...input }),
    chatEvent: (input: Record<string, unknown>) => ({ kind: "chatEvent", ...input }),
  } as unknown as CardBuilders;
  const stop = registerNotifications(orca, { session: () => session, feishu, cards } satisfies NotificationDeps);
  return { orca, feishu, apply, poll, startup, pumpQueue, stop, notified, setSession: (s: SessionController | null) => { session = s; } };
}

describe("registerNotifications: 未绑定终端", () => {
  it("轮次结束时发一张短卡，带 workspace 名和终端标题；同一次结束只提醒一次", async () => {
    const t = setup();
    t.orca.setRow(other("working", 50));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.orca.setRow(other("done", 100));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    // 卡片的构造器只拿到展示要用的字段：workspace 的 id 和名字，加上这一行快照。
    expect(t.feishu.sendCard).toHaveBeenCalledWith("chat-1", {
      kind: "terminalEvent", workspace: { id: WORKTREE, name: "api" }, terminal: other("done", 100), ended: true,
    });
    // 去重键带 stateStartedAt：同一次结束再投递一遍也不会再提醒。
    t.orca.emit({ key: OTHER, previous: other("working", 0), next: other("done", 100), worktreeId: WORKTREE });
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect([...t.notified]).toEqual([`${OTHER}:done:${T0 + 100}`]);
    t.stop();
  });

  it("进入 waiting 或 blocked 时发需要处理的短卡；回到 working 不提醒", async () => {
    const t = setup();
    t.orca.setRow(other("waiting", 100));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenLastCalledWith("chat-1", {
      kind: "terminalEvent", workspace: { id: WORKTREE, name: "api" }, terminal: other("waiting", 100), ended: false,
    });
    t.orca.setRow(other("working", 200));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    t.orca.setRow(other("blocked", 300));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    t.stop();
  });

  it("done 只是换了时间（例如桌面端 /clear）：没有本进程的发送，不算轮次结束", async () => {
    // 夹具里这个终端本来就是 done。
    const t = setup();
    t.orca.setRow(other("done", 100));
    await flush();
    t.orca.setRow(other("done", 200));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });
});

describe("registerNotifications: 绑定终端与轮询", () => {
  it("绑定终端的变化交给 live-replies，不发短卡", async () => {
    const t = setup();
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 100 }));
    await flush();
    expect(t.apply).toHaveBeenCalledTimes(1);
    expect(t.apply.mock.calls[0]![0]).toMatchObject({ key: PANE, next: { state: "working" }, worktreeId: WORKTREE });
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });

  it("每个轮询周期调用一次 live-replies.poll、session.startup 与 session.pumpQueue；取消订阅后不再收到", async () => {
    const t = setup();
    t.orca.emit();
    expect(t.poll).toHaveBeenCalledTimes(1);
    expect(t.startup).toHaveBeenCalledTimes(1);
    expect(t.pumpQueue).toHaveBeenCalledTimes(1);
    t.stop();
    t.orca.emit();
    t.orca.setRow(other("done", 100));
    await flush();
    expect(t.poll).toHaveBeenCalledTimes(1);
    expect(t.startup).toHaveBeenCalledTimes(1);
    expect(t.pumpQueue).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
  });

  it("workspace 已经不在快照里时，卡片用 worktreeId 顶上，照样能切", async () => {
    const t = setup();
    t.orca.workspaces[0]!.name = "api";
    const otherRow = other("waiting", 100);
    t.orca.emit({ key: OTHER, previous: other("done", 0), next: otherRow, worktreeId: "r1::/tmp/gone" });
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledWith("chat-1", {
      kind: "terminalEvent", workspace: { id: "r1::/tmp/gone", name: "r1::/tmp/gone" }, terminal: otherRow, ended: false,
    });
    t.stop();
  });

  it("session 为 null 时忽略", async () => {
    const t = setup();
    t.setSession(null);
    t.orca.emit();
    t.orca.setRow(other("done", 100));
    await flush();
    expect(t.poll).not.toHaveBeenCalled();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });
});

describe("registerNotifications: 未绑定 Chat", () => {
  const S = "chat-9";
  const row = (state: ChatSummary["state"], n: number) => chat({ sessionId: S, title: "Chat 会话", state, stateStartedAt: T0 + n });

  it("回合结束时发带“切到这个会话”的短卡；进入 blocked（等人审批或回答）时发需要处理的短卡；同一次只提醒一次", async () => {
    const t = setup();
    t.orca.emit(chatChange(null, row("working", 50)));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.orca.emit(chatChange(row("working", 50), row("blocked", 100)));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenLastCalledWith("chat-1", {
      kind: "chatEvent", workspace: { id: WORKTREE, name: "api" }, chat: row("blocked", 100), ended: false,
    });
    t.orca.emit(chatChange(row("blocked", 100), row("working", 150)));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    t.orca.emit(chatChange(row("working", 150), row("done", 200)));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenLastCalledWith("chat-1", {
      kind: "chatEvent", workspace: { id: WORKTREE, name: "api" }, chat: row("done", 200), ended: true,
    });
    // 同一次结束再投递一遍也不会再提醒。
    t.orca.emit(chatChange(row("working", 150), row("done", 200)));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(2);
    expect([...t.notified]).toEqual([`chat:${S}:blocked:${T0 + 100}`, `chat:${S}:done:${T0 + 200}`]);
    t.stop();
  });

  it("行消失（关闭或隐藏）不是轮次结束：不发短卡", async () => {
    const t = setup();
    t.orca.emit(chatChange(row("working", 50), null));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });

  it("绑定的 Chat 的变化交给 live-replies，不发短卡", async () => {
    const t = setup(`chat:${S}`);
    t.orca.emit(chatChange(row("working", 50), row("done", 100)));
    await flush();
    expect(t.apply).toHaveBeenCalledTimes(1);
    expect(t.apply.mock.calls[0]![0]).toMatchObject({ key: `chat:${S}`, next: { state: "done" } });
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });
});
