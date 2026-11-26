import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrcaPort, orcaChildEnv } from "../server/orca.js";
import type { Exec, ExecResult } from "../server/orca.js";
import type { OrcaPort, StatusChange, TerminalRef } from "../server/contracts.js";
import { FakeRelay, deadUserDataPath, metadataFile } from "./fake-relay.js";

function fixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`./fixtures/orca/${name}.json`, import.meta.url), "utf8"));
}
const out = (json: unknown): ExecResult => ({ stdout: JSON.stringify(json), stderr: "" });
const cliError = (code: string, message = code, data?: unknown): ExecResult =>
  out({ id: "x", ok: false, error: { code, message, ...(data === undefined ? {} : { data }) } });

const WORKTREE = "99c60c7b-83e5-44e5-970e-3d3714e59d93::/tmp/orca-feishu-spike/repo";
const PANE = "4fccc568-ada6-4537-9463-56d62622cf89:8cec0b9f-2f97-4430-bf65-dcb3a684313c";
const HANDLE = "term_e33376eb-fe5b-4cec-8684-2c320c647687";
const REF: TerminalRef = { worktreeId: WORKTREE, paneKey: PANE, handle: HANDLE };

/** 复制一份 ps 夹具并改它的 agent 行。 */
function ps(name: string, edit?: (agents: any[]) => any[]): ExecResult {
  const json = fixture(name);
  if (edit) json.result.worktrees[0].agents = edit(json.result.worktrees[0].agents);
  return out(json);
}

/** 按顺序喂 ps 输出（用完后重复最后一条）；其余命令交给 other。 */
function harness(psOutputs: ExecResult[], other: (args: string[]) => ExecResult = () => ({ stdout: "", stderr: "", failure: "other" })) {
  const calls: string[][] = [];
  let psIndex = 0;
  const exec: Exec = async (args) => {
    calls.push(args);
    if (args[0] === "worktree" && args[1] === "ps") return psOutputs[Math.min(psIndex++, psOutputs.length - 1)]!;
    return other(args);
  };
  const port = createOrcaPort({ cli: "orca-ide", pollMs: 3_600_000, exec });
  const changes: StatusChange[] = [];
  port.onTick((tick) => { if (tick.ok) changes.push(...(tick.changes ?? [])); });
  return { port, calls, changes };
}

describe("快照解析", () => {
  it("把录制的 ps 输出变成 workspace 与终端摘要", async () => {
    const { port, calls } = harness([ps("ps-working")]);
    await port.start();
    await port.close();
    expect(port.isReady()).toBe(true);
    expect(calls[0]).toEqual(["worktree", "ps", "--limit=100000", "--json"]);
    const [ws] = port.listWorkspaces();
    expect(ws).toMatchObject({ id: WORKTREE, name: "master", projectName: "repo", directory: "/tmp/orca-feishu-spike/repo", terminalCount: 1 });
    expect(ws!.agents).toEqual([{
      paneKey: PANE, handle: HANDLE, title: "claude", agent: "claude", state: "working",
      stateStartedAt: 1795501795667, sessionId: "64696f17-74c6-4234-b45f-c18d5e47fea5",
      // 录到的真实输出：轮次进行中也可能带着本轮前面的助手文本，不是总为 null。
      lastAssistantMessage: "Waiting for the background command to finish.", tool: { name: "Bash", input: "sleep 25; echo T1-LONG" },
    }]);
  });

  it("waiting 与 done 的摘要；空字符串的 lastAssistantMessage 视为没有", async () => {
    const waiting = harness([ps("ps-waiting")]);
    await waiting.port.start();
    await waiting.port.close();
    expect(waiting.port.listWorkspaces()[0]!.status).toBe("permission");
    expect(waiting.port.listWorkspaces()[0]!.agents[0]).toMatchObject({ state: "waiting", tool: { name: "AskUserQuestion" } });

    const done = harness([ps("ps-done", (a) => [{ ...a[0], lastAssistantMessage: "" }])]);
    await done.port.start();
    await done.port.close();
    expect(done.port.listWorkspaces()[0]!.agents[0]).toMatchObject({ state: "done", lastAssistantMessage: null });
  });

  it("滤掉 Chat 行；缺 address 的行不使解析失败，句柄用 terminal list 补上", async () => {
    const chat = { paneKey: undefined, address: "orca_session_id:abc", structuredHostOwned: true, state: "working" };
    const chatWithPane = { ...chat, paneKey: "t:chat" };
    // 空闲 Chat 会话：structuredHost 为 held，没有 structuredHostOwned，但 address 是会话地址。
    const heldChat = { paneKey: "t:held-chat", address: "orca_session_id:def", state: "done", stateStartedAt: 1 };
    const { port } = harness(
      [ps("ps-working", (a) => [chat, chatWithPane, heldChat, { ...a[0], address: undefined }])],
      (args) => (args[0] === "terminal" && args[1] === "list" ? out(fixture("terminal-list")) : { stdout: "", stderr: "", failure: "other" }),
    );
    await port.start();
    await port.close();
    expect(port.isReady()).toBe(true);
    const agents = port.listWorkspaces()[0]!.agents;
    expect(agents.map((a) => a.paneKey)).toEqual([PANE]);
    expect(agents[0]!.handle).toBe(HANDLE);
  });

  it("truncated 来自 ps 输出", async () => {
    const json = fixture("ps-idle");
    json.result.truncated = true;
    const { port } = harness([out(json)]);
    await port.start();
    await port.close();
    expect(port.truncated()).toBe(true);
  });
});

describe("事件", () => {
  const working = () => ps("ps-working", (a) => [{ ...a[0], lastAssistantMessage: null }]);

  it("第一份快照只作基线；状态变化、回填、消失、出现各发一次", async () => {
    const { port, changes } = harness([
      ps("ps-idle"), // 基线 done
      working(), // done -> working
      working(), // 无变化
      ps("ps-done", (a) => [{ ...a[0], lastAssistantMessage: null, stateStartedAt: 2000 }]), // working -> done，正文还没回填
      ps("ps-done", (a) => [{ ...a[0], lastAssistantMessage: "ALPHA", stateStartedAt: 2000 }]), // 回填
      ps("ps-done", () => []), // 行消失
      working(), // 行出现
    ], () => out(fixture("terminal-list")));
    await port.start();
    expect(changes).toEqual([]);

    // 轮询通过公开的 getTerminalFresh 触发（定时器的周期设得很长）；触发的轮询在后台串行，
    // 每个周期消费一份脚本输出，等它们排完再断言。
    for (let i = 0; i < 6; i++) await port.getTerminalFresh(REF);
    await vi.waitFor(() => expect(changes).toHaveLength(5));
    expect(changes.map((c) => [c.previous?.state ?? null, c.next?.state ?? null, c.previous?.lastAssistantMessage ?? null, c.next?.lastAssistantMessage ?? null])).toEqual([
      ["done", "working", null, null],
      ["working", "done", null, null],
      ["done", "done", null, "ALPHA"],
      ["done", null, "ALPHA", null],
      [null, "working", null, null],
    ]);
    expect(changes.every((c) => c.key === PANE && c.worktreeId === WORKTREE)).toBe(true);
    await port.close();
  });

  it("轮询失败后保留上一份成功快照，恢复后仍发出 done，且 isReady 随之变化", async () => {
    const { port, changes } = harness([
      ps("ps-working"), // 基线
      { stdout: "", stderr: "connect ECONNREFUSED", failure: "other" }, // 失败
      ps("ps-done", (a) => [{ ...a[0], lastAssistantMessage: "ALPHA" }]), // 恢复
    ]);
    await port.start();
    expect(port.isReady()).toBe(true);
    await port.getTerminalFresh(REF).catch(() => undefined);
    await vi.waitFor(() => expect(port.isReady()).toBe(false));
    expect(port.listWorkspaces()[0]!.agents[0]!.state).toBe("working");
    expect(changes).toEqual([]);
    await port.getTerminalFresh(REF);
    await vi.waitFor(() => expect(port.isReady()).toBe(true));
    await vi.waitFor(() => expect(changes).toHaveLength(1));
    expect(changes[0]).toMatchObject({ previous: { state: "working" }, next: { state: "done", lastAssistantMessage: "ALPHA" } });
    await port.close();
  });

  it("onTick 把周期与变化合成一个事件：成功带变化与可用性，失败只有 seq；修改类调用触发的轮询照常投递", async () => {
    const { port } = harness([
      ps("ps-idle"), // 基线
      working(), // done -> working
      { stdout: "", stderr: "connect ECONNREFUSED", failure: "other" }, // 失败
      ps("ps-idle", (a) => [{ ...a[0], stateStartedAt: 2000 }]), // working -> done
    ]);
    const ticks: Array<{ seq: number; ok: boolean; changes: number }> = [];
    port.onTick((tick) => ticks.push({ seq: tick.seq, ok: tick.ok, changes: tick.changes?.length ?? 0 }));
    await port.start();
    expect(ticks).toEqual([{ seq: 1, ok: true, changes: 0 }]);
    await port.getTerminalFresh(REF);
    await vi.waitFor(() => expect(ticks).toHaveLength(2));
    expect(ticks[1]).toEqual({ seq: 2, ok: true, changes: 1 });
    // 失败的轮询投递 { ok: false }：执行器按它把 CLI 判成未连接。
    await port.getTerminalFresh(REF).catch(() => undefined);
    await vi.waitFor(() => expect(ticks).toHaveLength(3));
    expect(ticks[2]!.ok).toBe(false);
    await port.getTerminalFresh(REF);
    await vi.waitFor(() => expect(ticks).toHaveLength(4));
    expect(ticks[3]).toEqual({ seq: 4, ok: true, changes: 1 });
    // seq 在周期开始时分配、单调递增。
    expect(ticks.map((t) => t.seq)).toEqual([1, 2, 3, 4]);
    await port.close();
  });

  it("第一次轮询失败：不抛、isReady 为 false，之后第一份成功快照是基线", async () => {
    const { port, changes } = harness([{ stdout: "", stderr: "", failure: "spawn" }, ps("ps-working")]);
    await port.start();
    expect(port.isReady()).toBe(false);
    await port.getTerminalFresh(REF);
    await vi.waitFor(() => expect(port.isReady()).toBe(true));
    expect(changes).toEqual([]);
    await port.close();
  });
});

describe("send", () => {
  async function sendWith(response: ExecResult | ((args: string[]) => ExecResult), text = "hello") {
    const { port, calls } = harness([ps("ps-done")], (args) => (typeof response === "function" ? response(args) : response));
    await port.start();
    const result = await port.send(REF, text);
    const sendArgs = calls.find((a) => a[1] === "send");
    // 修改类调用返回前立即轮询一次：启动一次，发送后一次。
    expect(calls.filter((a) => a[1] === "ps")).toHaveLength(2);
    await port.close();
    return { result, sendArgs };
  }

  it("成功；用户文本是单个 --text= 参数，以 -- 开头也原样放进去", async () => {
    const { result, sendArgs } = await sendWith(out(fixture("send-ok")), "--help reply with ALPHA");
    expect(result).toEqual({ ok: true });
    expect(sendArgs).toEqual(["terminal", "send", `--terminal=${HANDLE}`, "--text=--help reply with ALPHA", "--enter", "--json"]);
    expect(sendArgs).not.toContain("--text");
  });

  it("agent_prompt_blocked -> prompt_blocked", async () => {
    const { result } = await sendWith(out(fixture("send-blocked")));
    expect(result).toMatchObject({ ok: false, reason: "prompt_blocked" });
  });

  it("退出码为 1 但 stdout 是 ok:true 且 accepted:false -> rejected", async () => {
    const { result } = await sendWith({
      stdout: JSON.stringify({ id: "x", ok: true, result: { send: { handle: HANDLE, accepted: false, bytesWritten: 0, refusedReason: "permission" } } }),
      stderr: "", failure: "other",
    });
    expect(result).toEqual({ ok: false, reason: "rejected", detail: "permission" });
  });

  it("终端不存在 -> not_found（句柄未知与终端已关闭两种）", async () => {
    expect((await sendWith(cliError("terminal_handle_stale"))).result).toMatchObject({ ok: false, reason: "not_found" });
    expect((await sendWith(out(fixture("send-not-writable")))).result).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("CLI 不存在 -> not_connected；本地拒绝（例如 RPC 字节上限）-> rejected", async () => {
    expect((await sendWith({ stdout: "", stderr: "spawn orca-ide ENOENT", failure: "spawn" })).result).toMatchObject({ ok: false, reason: "not_connected" });
    // requestSent:false 单独不够：invalid_argument 是本地的字节上限拒绝，重试也不会变（`transport.ts:249-254`）。
    expect((await sendWith(cliError("invalid_argument", "too big", { effectsApplied: false, requestSent: false }))).result)
      .toMatchObject({ ok: false, reason: "rejected" });
    // 传输层报告请求没发出去：确定没送达，可以重试。
    expect((await sendWith(cliError("runtime_unavailable", "no transport", { requestSent: false }))).result)
      .toMatchObject({ ok: false, reason: "not_connected" });
  });

  it("不能证明没送达的一律 unknown：runtime_timeout、进程超时、传输中断、输出不是 JSON、结构不符", async () => {
    for (const response of [
      cliError("runtime_timeout", "Timed out waiting for the Orca runtime to respond."),
      { stdout: "", stderr: "", failure: "timeout" as const },
      cliError("runtime_unavailable", "Orca closed the connection before responding."),
      { stdout: "not json", stderr: "boom", failure: "other" as const },
      out({ id: "x", ok: true, result: { nothing: true } }),
    ]) {
      expect((await sendWith(response)).result).toMatchObject({ ok: false, reason: "unknown" });
    }
  });

  it("空文本不发出", async () => {
    const { port, calls } = harness([ps("ps-done")]);
    await port.start();
    expect(await port.send(REF, "")).toMatchObject({ ok: false, reason: "rejected" });
    expect(calls.some((a) => a[1] === "send")).toBe(false);
    await port.close();
  });

  it("sendKey 发字节，不带 --enter", async () => {
    const { port, calls } = harness([ps("ps-waiting")], () => out(fixture("send-key")));
    await port.start();
    expect(await port.sendKey(REF, "esc")).toEqual({ ok: true });
    await port.sendKey(REF, "down");
    await port.sendKey(REF, "2");
    const sends = calls.filter((a) => a[1] === "send");
    expect(sends.map((a) => a[3])).toEqual(["--text=\x1b", "--text=\x1b[B", "--text=2"]);
    expect(sends.every((a) => !a.includes("--enter"))).toBe(true);
    await port.close();
  });
});

describe("其余调用", () => {
  it("closeTerminal 的错误码映射", async () => {
    const run = async (response: ExecResult) => {
      const { port } = harness([ps("ps-done")], () => response);
      await port.start();
      const r = await port.closeTerminal(HANDLE);
      await port.close();
      return r;
    };
    expect(await run(out(fixture("terminal-close-ok")))).toEqual({ ok: true });
    expect(await run(cliError("terminal_handle_stale"))).toMatchObject({ ok: false, reason: "not_found" });
    expect(await run(cliError("terminal_stop_live", "PTY is live"))).toMatchObject({ ok: false, reason: "still_running" });
    expect(await run(cliError("terminal_stop_unverifiable"))).toMatchObject({ ok: false, reason: "failed" });
    expect(await run({ stdout: "", stderr: "", failure: "timeout" })).toMatchObject({ ok: false, reason: "failed" });
  });

  it("listTerminals 合并 agent 行与 shell 终端", async () => {
    const { port } = harness([ps("ps-done")], () => out(fixture("terminal-list")));
    await port.start();
    const list = await port.listTerminals(WORKTREE);
    await port.close();
    expect(list.map((t) => [t.handle, t.agent, t.state])).toEqual([
      [HANDLE, "claude", "done"],
      ["term_6592fa28-46b3-4cfd-8c29-9d0c1b6fe1a6", null, null],
    ]);
    expect(list[0]!.title).toBe("Help flag output ALPHA");
  });

  it("readScreen、readTranscript、listInstalledAgents、launchAgent、createTerminal、readStatus", async () => {
    const { port, calls } = harness([ps("ps-done")], (args) => {
      switch (`${args[0]} ${args[1]}`) {
        case "terminal read": return out(fixture("read-screen"));
        case "agent read": return out(fixture("agent-read"));
        case "agent installed": return out(fixture("agent-installed"));
        case "agent launch": return out(fixture("launch"));
        case "terminal create": return out(fixture("terminal-create"));
        case "status --json": return out(fixture("status"));
        default: return { stdout: "", stderr: "", failure: "other" };
      }
    });
    await port.start();
    const screen = await port.readScreen(HANDLE, 3);
    expect(screen).toHaveLength(3);
    expect(screen.at(-1)).toContain("Esc to cancel");

    const transcript = await port.readTranscript("64696f17-74c6-4234-b45f-c18d5e47fea5", 500);
    expect(transcript[0]).toEqual({ role: "user", text: "--help reply with exactly the word ALPHA and nothing else", tools: [] });
    expect(transcript.some((e) => e.tools.includes("AskUserQuestion"))).toBe(true);
    expect(transcript.every((e) => e.role === "user" || e.role === "assistant")).toBe(true);
    expect(calls.find((a) => a[1] === "read" && a[0] === "agent")).toContain("--limit=100");

    expect((await port.listInstalledAgents())[0]).toEqual({ id: "claude", name: "Claude" });
    expect(await port.launchAgent(WORKTREE, "claude")).toEqual({ worktreeId: WORKTREE, paneKey: PANE, handle: "term_e33376eb-fe5b-4cec-8684-2c320c647687" });
    expect(calls.find((a) => a[1] === "launch")).toEqual(["agent", "launch", "--agent=claude", "--surface=terminal", `--worktree=id:${WORKTREE}`, "--json"]);
    expect((await port.createTerminal(WORKTREE)).handle).toBe("term_6592fa28-46b3-4cfd-8c29-9d0c1b6fe1a6");

    const status = await port.readStatus();
    expect(status).toMatchObject({ orca: { appVersion: "1.4.268", runtimeState: "ready" }, orcaError: null, pollOk: true });
    await port.close();
  });
});

describe("getTerminalFresh 与子进程环境", () => {
  it("worktree 已从快照里消失：直接判终端不存在，不再调 terminal list（对已删除的 worktree 会抛错）", async () => {
    const gone = "deadbeef-0000-0000-0000-000000000000::/tmp/gone";
    const { port, calls } = harness([ps("ps-idle")], (args) => {
      if (args[0] === "terminal" && args[1] === "list") throw new Error("worktree not found");
      return { stdout: "", stderr: "", failure: "other" };
    });
    await port.start();
    expect(await port.getTerminalFresh({ worktreeId: gone, paneKey: "tab-x:leaf-x", handle: "term_x" })).toBeNull();
    expect(calls.some((a) => a[0] === "terminal" && a[1] === "list")).toBe(false);
    await port.close();
  });

  it("子进程环境里摘掉选择运行时的变量，只连本机", () => {
    const child = orcaChildEnv({
      PATH: "/bin",
      ORCA_ENVIRONMENT: "corp",
      ORCA_PAIRING_CODE: "orca://pair?code=x",
      ORCA_REMOTE_PAIRING: "orca://pair?code=y",
    });
    expect(child).toEqual({ PATH: "/bin" });
  });
});

function chatFixture(name: string): any {
  return JSON.parse(readFileSync(new URL(`./fixtures/orca/chat/${name}.json`, import.meta.url), "utf8"));
}
// ───────── Chat：适配层的 RPC 投影与结果映射 ─────────

const chatRelays: FakeRelay[] = [];
const chatCleanups: Array<() => void> = [];
afterEach(async () => {
  for (const cleanup of chatCleanups.splice(0)) cleanup();
  for (const relay of chatRelays.splice(0)) await relay.close();
});

/** 一个走假 orcad socket 的端口；CLI 交给 exec。 */
async function chatPort(exec: Exec = async () => ({ stdout: "", stderr: "", failure: "other" })) {
  const relay = new FakeRelay();
  chatRelays.push(relay);
  await relay.ready();
  const port = createOrcaPort({ cli: "orca-ide", pollMs: 3_600_000, exec, userDataPath: relay.userDataPath });
  return { port, relay };
}
function writeResult(label: string): any {
  const writes = chatFixture("rpc-writes") as Array<{ label: string; response: any }>;
  return writes.find((w) => w.label === label)!.response.result;
}
const errorReply = (code: string) => ({ kind: "error" as const, code, message: `${code} message` });

describe("Chat：readChatTurn 投影", () => {
  it("完成的回合：只留本回合的根条目，用户消息（thread 作用域）不算", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("history-turn-completed").result });
    const view = await port.readChatTurn("9dac9f41-5b44-4ad8-b5e5-898f3ea29657");
    // 回合结束后带上 outcome：failure / cancellation 靠它和“已完成”区分。
    expect(view).toEqual({
      working: false, actionablePromptIds: [], turn: { turnId: "18a32c3f-90ba-4d65-871a-a8e6194a9c0f", state: "completed", outcome: "success" },
      items: [{ itemId: "claude:e3ef2db4-4b78-406e-bc2a-a3bf6821552d:block%3Amsg_011ChPM3w3varW4fDUEqdrt6%3A0", kind: "assistant", text: "PONG1" }],
    });
    expect(relay.requests[0]!.params).toEqual({ sessionId: "9dac9f41-5b44-4ad8-b5e5-898f3ea29657", direction: "tail", limit: 200 });
  });

  it("等审批：working 为真、actionable 非空、条目里有工具，审批/提问条目本身不算 ChatItem", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("history-approval-wait").result });
    const view = await port.readChatTurn("a11546c7-71b6-4225-81b9-270dfbbf740b");
    expect(view).toMatchObject({ working: true, turn: { state: "running" } });
    expect(view!.actionablePromptIds).toHaveLength(1);
    expect(view!.items).toEqual([{
      itemId: "orca:claude-tool%3A87122ec3-a00d-480f-8abb-b60a818a2a1a%3Atoolu_01Vet25A3UgW7fwJtxpcH7PB",
      kind: "tool", name: "Bash", input: expect.any(String), status: "running",
    }]);
  });

  it("回合刚开、还没有本回合条目：items 为空；turn 为 null 时（/clear）也为空", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("history-turn-running").result });
    const running = await port.readChatTurn("s");
    // 进行中没有 outcome。
    expect(running!.turn).toEqual({ turnId: "a3baa2a7-7348-45a0-b1a9-3bb9ae627139", state: "running" });
    expect(running!.items).toEqual([]);
    relay.enqueue({ kind: "result", result: chatFixture("history-turn-interrupted").result });
    expect((await port.readChatTurn("s"))!.turn).toEqual({ turnId: "a3baa2a7-7348-45a0-b1a9-3bb9ae627139", state: "interrupted", outcome: "cancellation" });
    relay.enqueue({ kind: "result", result: chatFixture("history-after-clear").result });
    expect((await port.readChatTurn("s"))!.items).toEqual([]);
  });

  it("去掉子 agent 条目；同一 itemId 只留最高 revision；按首次出现排序", async () => {
    const { port, relay } = await chatPort();
    const message = (text: string, revision: number, over: Record<string, unknown> = {}) => ({
      itemId: "a", revision, turnScope: { kind: "turn", turnItemId: "turn-1" },
      body: { kind: "message", role: "assistant", blocks: [{ type: "text", text }] }, ...over,
    });
    relay.enqueue({ kind: "result", result: { page: {
      working: false, actionablePromptIds: [], latestTurn: { itemId: "turn-1", turn: { turnId: "t1", state: "completed" } },
      items: [
        message("old", 1), message("sub", 9, { itemId: "b", agentId: "sub-1" }),
        { itemId: "u", revision: 1, turnScope: { kind: "thread" }, body: { kind: "message", role: "user", blocks: [{ type: "text", text: "prompt" }] } },
        message("new", 2),
      ],
    } } });
    const view = await port.readChatTurn("s");
    expect(view!.items).toEqual([{ itemId: "a", kind: "assistant", text: "new" }]);
  });

  it("两轮之间（history-between-turns）：working 为真，latestTurn 还是已结束的旧回合", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("history-between-turns").result });
    const view = await port.readChatTurn("s");
    // 上一条消息刚发出、新回合还没开：working 为真，但 latestTurn 仍是已结束的 A。
    expect(view!.working).toBe(true);
    expect(view!.turn!.state).not.toBe("running");
  });

  it("会话不存在（recordMissing）返回 null；其他失败抛错", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue(errorReply("agent_session_identity_required"));
    expect(await port.readChatTurn("s")).toBeNull();
    relay.enqueue(errorReply("runtime_timeout"));
    await expect(port.readChatTurn("s")).rejects.toThrow(/runtime_timeout/);
  });
});

describe("Chat：readChatHistory 与 pendingChatRequests", () => {
  it("history 一页：根条目全留，hasOlder 时给出不透明 cursor；翻页带 direction=before 与 cursor", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("history-turn-completed").result });
    const page = await port.readChatHistory("s", null, 50);
    expect(page.olderCursor).toBeNull();
    expect(page.items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(relay.requests[0]!.params).toEqual({ sessionId: "s", direction: "tail", limit: 50 });

    relay.enqueue({ kind: "result", result: { page: {
      working: false, actionablePromptIds: [], latestTurn: null, hasOlder: true,
      window: { nextCursor: { epoch: "epoch-1", sequence: 10 } },
      items: [{ itemId: "x", revision: 1, turnScope: { kind: "thread" }, body: { kind: "message", role: "assistant", blocks: [{ type: "text", text: "older" }] } }],
    } } });
    const older = await port.readChatHistory("s", "12@epoch-1", 200);
    expect(older.olderCursor).toBe("10@epoch-1");
    expect(relay.requests[1]!.params).toEqual({ sessionId: "s", direction: "before", cursor: { epoch: "epoch-1", sequence: 12 }, limit: 200 });
  });

  it("currentRequests：随机 version 起步 restart，换 marker.version 重读并拼接", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("current-requests-restart").result });
    relay.enqueue({ kind: "result", result: chatFixture("current-requests-approval").result });
    const requests = await port.pendingChatRequests("a11546c7-71b6-4225-81b9-270dfbbf740b");
    expect(requests).toEqual([{
      itemId: "orca:claude-prompt%3Aa11546c7-71b6-4225-81b9-270dfbbf740b%3A5860abb9-810c-4540-94b4-f1e0785d2f9c",
      revision: 1, kind: "approval", toolName: "Bash", description: "Create empty file t0-approved.txt",
      detail: "{\n  \"command\": \"touch t0-approved.txt\",\n  \"description\": \"Create empty file t0-approved.txt\"\n}",
      options: [{ id: "allow", label: "Allow" }, { id: "allowForSession", label: "Allow for this session" }, { id: "deny", label: "Deny" }],
    }]);
    expect(relay.requests[1]!.params.version).toBe("a24d1e70-90c4-4958-8d12-09d07dd7e376");
    expect(relay.requests[1]!.params.cursor).toBeUndefined();
  });

  it("currentRequests：多片按 nextCursor 拼接", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("current-requests-big-restart").result });
    relay.enqueue({ kind: "result", result: chatFixture("current-requests-big-piece-1").result });
    relay.enqueue({ kind: "result", result: chatFixture("current-requests-big-piece-2").result });
    const requests = await port.pendingChatRequests("s");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ kind: "approval", toolName: "Bash" });
    expect(relay.requests[2]!.params.cursor).toBe(24576);
  });

  it("审批条目的 toolName、description、detail 可以是 null（Orca 契约是 string | null）：当作没有，条目不被丢掉", async () => {
    const { port, relay } = await chatPort();
    // T0 录下的审批条目，把 Orca 契约里可为 null 的三个字段改成 null。
    const recorded = JSON.parse(chatFixture("current-requests-approval").result.json);
    const item = recorded[0];
    relay.enqueue({ kind: "result", result: { json: JSON.stringify([{ ...item, body: { ...item.body, toolName: null, description: null, detail: null } }]), nextCursor: null } });
    expect(await port.pendingChatRequests("s")).toEqual([{
      itemId: item.itemId, revision: 1, kind: "approval", toolName: "", description: "", detail: "",
      options: [{ id: "allow", label: "Allow" }, { id: "allowForSession", label: "Allow for this session" }, { id: "deny", label: "Deny" }],
    }]);
  });

  it("currentRequests：解析不了的条目不静默跳过，作为 unreadable 返回（带 itemId），并记日志", async () => {
    const { port, relay } = await chatPort();
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      relay.enqueue({ kind: "result", result: { json: JSON.stringify([
        { itemId: "ap-null", revision: 1, body: { kind: "approval", toolName: "Bash", options: null } },
        { itemId: "new-kind", revision: 2, body: { kind: "permission", title: "Allow everything?" } },
        { revision: 3, body: { kind: "approval", toolName: "Bash", options: [] } },
        { itemId: "ok", revision: 1, body: { kind: "approval", toolName: "Bash", description: null, detail: null, options: [{ id: "allow", label: "Allow" }] } },
      ]), nextCursor: null } });
      const requests = await port.pendingChatRequests("s");
      expect(requests.slice(0, 2)).toEqual([{ itemId: "ap-null", kind: "unreadable" }, { itemId: "new-kind", kind: "unreadable" }]);
      // 连 itemId 都读不出来的条目也有一个稳定的键：同一个条目每次都是它，上层才只提醒一次。
      expect(requests[2]).toMatchObject({ kind: "unreadable" });
      expect(typeof requests[2]!.itemId).toBe("string");
      expect(requests[3]).toEqual({ itemId: "ok", revision: 1, kind: "approval", toolName: "Bash", description: "", detail: "", options: [{ id: "allow", label: "Allow" }] });
      const logged = logs.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("orca.chat.request.unreadable"));
      expect(logged).toHaveLength(3);
      expect(logged.every((line) => !line.includes("Allow everything"))).toBe(true);
      // 每个轮询周期都会重读这份列表：同一条目同一种对不上只记一次。
      relay.enqueue({ kind: "result", result: { json: JSON.stringify([{ itemId: "new-kind", revision: 2, body: { kind: "permission" } }]), nextCursor: null } });
      expect(await port.pendingChatRequests("s")).toEqual([{ itemId: "new-kind", kind: "unreadable" }]);
      expect(logs.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("orca.chat.request.unreadable"))).toHaveLength(3);
    } finally {
      logs.mockRestore();
    }
  });

  it("currentRequests：一直 restart 就放弃（最多 3 次）", async () => {
    const { port, relay } = await chatPort();
    for (let i = 0; i < 4; i++) relay.enqueue({ kind: "result", result: chatFixture("current-requests-restart").result });
    await expect(port.pendingChatRequests("s")).rejects.toThrow(/restart/);
  });
});

describe("Chat：写操作与结果映射", () => {
  it("sendChat 成功；参数与指纹是单个 body", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: writeResult("p2/turn1-send") });
    expect(await port.sendChat("s", "Reply with exactly the word PONG1 and nothing else.")).toEqual({ ok: true });
    expect(relay.requests[0]!.method).toBe("agentSession.send");
    expect(relay.requests[0]!.params).toMatchObject({ body: { kind: "message", role: "user", blocks: [{ type: "text", text: "Reply with exactly the word PONG1 and nothing else." }] } });
  });

  it("内层拒绝：stale / resolved / ownership_unknown / 指纹不匹配", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: writeResult("p3/approval-respond-stale-revision-ahead") });
    expect(await port.respondApproval("s", "item", 6, "allow")).toMatchObject({ ok: false, reason: "stale" });
    relay.enqueue({ kind: "result", result: writeResult("p3/approval-respond-already-resolved") });
    expect(await port.respondApproval("s", "item", 2, "deny")).toMatchObject({ ok: false, reason: "resolved" });
    relay.enqueue({ kind: "result", result: writeResult("p1/missing-send") });
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "not_found" });
    relay.enqueue({ kind: "result", result: writeResult("p1/invalid-send-op-id-format") });
    expect(await port.respondApproval("s", "item", 1, "allow")).toMatchObject({ ok: false, reason: "incompatible" });
  });

  it("提问应答带单一 answers，指纹域名为 agentSession.respondTo:question", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: { ok: true, value: { revision: 2 } } });
    expect(await port.respondQuestion("s", "item", 1, "q1", "q1:choice-3")).toEqual({ ok: true });
    expect(relay.requests[0]!.method).toBe("agentSession.respondToQuestion");
    expect(relay.requests[0]!.params).toMatchObject({ itemId: "item", expectedRevision: 1, answers: [{ questionId: "q1", optionIds: ["q1:choice-3"] }] });
  });

  it("cancelChat 带 turnId，读回 cancelled", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: writeResult("p2/cancel-current-turn") });
    expect(await port.cancelChat("s", "a3baa2a7-7348-45a0-b1a9-3bb9ae627139")).toEqual({ ok: true, cancelled: true });
    relay.enqueue({ kind: "result", result: writeResult("p2/cancel-unknown-turn") });
    expect(await port.cancelChat("s", "11111111-1111-4111-8111-111111111111")).toEqual({ ok: true, cancelled: false });
    expect(relay.requests[0]!.params).toMatchObject({ turnId: "a3baa2a7-7348-45a0-b1a9-3bb9ae627139" });
  });

  it("外层失败：method_not_found -> incompatible；invalid_argument -> rejected；写出后断开 -> unknown", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue(errorReply("method_not_found"));
    expect(await port.cancelChat("s", "t")).toMatchObject({ ok: false, reason: "incompatible" });
    relay.enqueue(errorReply("invalid_argument"));
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "rejected" });
    relay.enqueue({ kind: "close" });
    expect(await port.respondApproval("s", "item", 1, "allow")).toMatchObject({ ok: false, reason: "unknown" });
  });

  it("连不上运行时：sendChat -> not_connected，确定没送出去", async () => {
    const dead = deadUserDataPath();
    chatCleanups.push(dead.cleanup);
    const port = createOrcaPort({ cli: "orca-ide", pollMs: 3_600_000, userDataPath: dead.userDataPath });
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "not_connected" });
  });

  it("close 参数只有 sessionId；closeChat 成功", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: { ok: true } });
    expect(await port.closeChat("sess-9")).toEqual({ ok: true });
    expect(relay.requests[0]!.params).toEqual({ sessionId: "sess-9" });
  });
});

describe("Chat：可用性与启动", () => {
  it("chatAvailability：agents 成功即可用；method_not_found 不兼容；连接失败/其他错误不可达", async () => {
    const { port, relay } = await chatPort();
    relay.enqueue({ kind: "result", result: chatFixture("rpc-agents").result });
    expect(await port.chatAvailability()).toBe("available");
    expect(relay.requests[0]!.method).toBe("agentSession.agents");
    relay.enqueue(errorReply("method_not_found"));
    expect(await port.chatAvailability()).toBe("incompatible");
    relay.enqueue(errorReply("runtime_timeout"));
    expect(await port.chatAvailability()).toBe("unreachable");
  });

  it("launchChat：不带 --prompt 也能开；不支持 Chat 时 unsupported", async () => {
    const exec: Exec = async (args) => {
      if (args[1] === "launch" && args.includes("--agent=claude")) return out(chatFixture("launch-chat-no-prompt"));
      return out(chatFixture("launch-chat-unsupported"));
    };
    const { port } = await chatPort(exec);
    expect(await port.launchChat(WORKTREE, "claude")).toEqual({
      ok: true, target: { kind: "chat", worktreeId: WORKTREE, sessionId: "9dac9f41-5b44-4ad8-b5e5-898f3ea29657" },
    });
    expect(await port.launchChat(WORKTREE, "cline")).toMatchObject({ ok: false, reason: "unsupported" });
  });

  it("launchChat 用 --flag=值 单参数形式", async () => {
    const calls: string[][] = [];
    const { port } = await chatPort(async (args) => { calls.push(args); return out(chatFixture("launch-chat-no-prompt")); });
    await port.launchChat(WORKTREE, "claude");
    expect(calls[0]).toEqual(["agent", "launch", "--agent=claude", "--surface=chat", `--worktree=id:${WORKTREE}`, "--json"]);
  });
});


describe("Chat：可用性的保持与重探 (C6)", () => {
  const psExec: Exec = async (args) => (args[0] === "worktree" && args[1] === "ps" ? ps("chat/ps-no-chats") : { stdout: "", stderr: "", failure: "other" });
  const AGENTS = chatFixture("rpc-agents").result;
  const probes = (relay: FakeRelay): number => relay.requests.filter((r) => r.method === "agentSession.agents").length;
  /** 轮询一次（getTerminalFresh 会先轮询）；它读不到终端，报错不管。 */
  const poll = (port: OrcaPort): Promise<unknown> => port.getTerminalFresh(REF).catch(() => undefined);
  /** 探测在后台：等它落地再数。 */
  const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 20)); };
  const restartRuntime = (relay: FakeRelay, runtimeId: string): void =>
    metadataFile(relay.userDataPath, { runtimeId, transports: [{ kind: "unix", endpoint: relay.socketPath }] });

  it("unreachable 每个成功轮询重探，恢复后自动 available；available 之后同一个运行时不重探", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "close" });
    await port.start();
    await vi.waitFor(() => expect(probes(relay)).toBe(1));
    await settle();
    expect(port.chatAvailabilityCached()).toBe("unreachable");
    relay.enqueue({ kind: "result", result: AGENTS });
    await poll(port);
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    expect(probes(relay)).toBe(2);
    await poll(port);
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(2);
    await port.close();
  });

  it("incompatible 保持到 runtimeId 变化：同一个运行时不重探；变了（orcad 重启）就重探，结果可能是 available 也可能是 incompatible", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue(errorReply("method_not_found"));
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("incompatible"));
    await settle();
    await poll(port);
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(1);

    restartRuntime(relay, "runtime-2");
    relay.enqueue({ kind: "result", result: AGENTS });
    await poll(port);
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    expect(probes(relay)).toBe(2);

    // available 也只对探测时的那个运行时成立：换成不兼容的运行时后，下一次成功轮询降级。
    await settle();
    restartRuntime(relay, "runtime-3");
    relay.enqueue(errorReply("method_not_found"));
    await poll(port);
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("incompatible"));
    expect(probes(relay)).toBe(3);
    await port.close();
  });

  it("写操作得到 incompatible（method_not_found、指纹不匹配）→ 降级并保持：runtimeId 不变时不重探", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();

    relay.enqueue(errorReply("method_not_found"));
    // 协议层对不上不是“Orca 拒绝了这条消息”：要能分开，队列才知道该留着等恢复。
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "incompatible" });
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    relay.enqueue({ kind: "result", result: writeResult("p1/invalid-send-op-id-format") });
    expect(await port.respondApproval("s", "item", 1, "allow")).toMatchObject({ ok: false, reason: "incompatible" });
    relay.enqueue({ kind: "result", result: writeResult("p1/invalid-send-op-id-format") });
    expect(await port.respondQuestion("s", "item", 1, "q1", "a")).toMatchObject({ ok: false, reason: "incompatible" });
    relay.enqueue(errorReply("invalid_argument"));
    expect(await port.cancelChat("s", "t")).toMatchObject({ ok: false, reason: "incompatible" });
    relay.enqueue(errorReply("method_not_found"));
    expect(await port.closeChat("s")).toMatchObject({ ok: false, reason: "incompatible" });
    await poll(port);
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(1);
    expect(port.chatAvailabilityCached()).toBe("incompatible");

    // 运行时换了才重探；这次兼容，自动恢复。
    restartRuntime(relay, "runtime-2");
    relay.enqueue({ kind: "result", result: AGENTS });
    await poll(port);
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await port.close();
  });

  it("带用户内容的写操作得到 invalid_argument（例如正文太长）：只拒绝这一次，可用性不变", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    // T0 录下的真实响应：30 万字符的正文 → invalid_argument "Message is too large"。
    const tooLarge = chatFixture("rpc-edge-calls").find((e: { label: string }) => e.label === "p6/send-body-300kb").response.error;
    expect(tooLarge.code).toBe("invalid_argument");
    relay.enqueue({ kind: "error", code: tooLarge.code, message: tooLarge.message });
    expect(await port.sendChat("s", "长".repeat(300_000))).toEqual({ ok: false, reason: "rejected", detail: `${tooLarge.code}: ${tooLarge.message}` });
    relay.enqueue(errorReply("invalid_argument"));
    expect(await port.respondApproval("s", "item", 0, "allow")).toMatchObject({ ok: false, reason: "rejected" });
    relay.enqueue(errorReply("request_too_large"));
    expect(await port.respondQuestion("s", "item", 1, "q1", "a")).toMatchObject({ ok: false, reason: "rejected" });
    expect(port.chatAvailabilityCached()).toBe("available");
    // 之后的写操作照常发出；协议层的问题（方法不存在）才降级。
    relay.enqueue({ kind: "result", result: writeResult("p2/turn1-send") });
    expect(await port.sendChat("s", "hi")).toEqual({ ok: true });
    relay.enqueue(errorReply("method_not_found"));
    expect(await port.respondApproval("s", "item", 1, "allow")).toMatchObject({ ok: false, reason: "incompatible" });
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    await port.close();
  });

  it("写操作的其他失败（not_connected、unknown、业务拒绝）不改变可用性", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    relay.enqueue({ kind: "close" });
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "unknown" });
    relay.enqueue({ kind: "result", result: writeResult("p1/missing-send") });
    expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "not_found" });
    relay.enqueue({ kind: "result", result: writeResult("p3/approval-respond-already-resolved") });
    expect(await port.respondApproval("s", "item", 2, "deny")).toMatchObject({ ok: false, reason: "resolved" });
    expect(port.chatAvailabilityCached()).toBe("available");
    await port.close();
  });

  it("sendChat 的协议层不兼容（方法不存在、鉴权失败、指纹不匹配）→ incompatible；用户内容问题（invalid_argument、request_too_large）仍是 rejected", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    // 用户内容问题：只拒绝这一次，可用性不变。
    for (const reply of [errorReply("invalid_argument"), errorReply("request_too_large")]) {
      relay.enqueue(reply);
      expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "rejected" });
    }
    expect(port.chatAvailabilityCached()).toBe("available");
    // 协议层对不上：incompatible，并降级。
    for (const reply of [errorReply("method_not_found"), errorReply("unauthorized"), { kind: "result" as const, result: writeResult("p1/invalid-send-op-id-format") }]) {
      relay.enqueue(reply);
      expect(await port.sendChat("s", "hi")).toMatchObject({ ok: false, reason: "incompatible" });
    }
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    await port.close();
  });

  it("读方法外层成功但结构变了（zod 解析失败）：报错的同时降级为 incompatible，同一个运行时不重探", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    // working 应该是 boolean，这里给个字符串：形状对不上。
    relay.enqueue({ kind: "result", result: { page: { working: "not-a-boolean", actionablePromptIds: [], latestTurn: null } } });
    await expect(port.readChatTurn("s")).rejects.toThrow(/unexpected shape/);
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(1);
    await port.close();
  });

  it("旧运行时发出的请求在新运行时才回来报错：不把健康的运行时降级（只有当前运行时的失败才算）", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    // 请求在 runtime-1 上发出，响应被按住；期间 orcad 重启成 runtime-2。
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    relay.enqueue({ kind: "gated", gate, reply: errorReply("method_not_found") });
    const pending = port.readChatTurn("s");
    await vi.waitFor(() => expect(relay.requests.some((r) => r.method === "agentSession.history")).toBe(true));
    restartRuntime(relay, "runtime-2");
    release();
    await expect(pending).rejects.toThrow(/method_not_found/);
    // 旧运行时的失败不影响新运行时：缓存仍是 available，也不锁成只读。
    expect(port.chatAvailabilityCached()).toBe("available");
    await port.close();
  });

  it("读操作（history、currentRequests）得到 method_not_found：报错的同时降级为 incompatible，同一个运行时不再重探", async () => {
    const { port, relay } = await chatPort(psExec);
    relay.enqueue({ kind: "result", result: AGENTS });
    await port.start();
    await vi.waitFor(() => expect(port.chatAvailabilityCached()).toBe("available"));
    await settle();
    relay.enqueue(errorReply("method_not_found"));
    await expect(port.readChatTurn("s")).rejects.toThrow(/method_not_found/);
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    relay.enqueue(errorReply("method_not_found"));
    await expect(port.readChatHistory("s", null, 10)).rejects.toThrow(/method_not_found/);
    relay.enqueue(errorReply("method_not_found"));
    await expect(port.pendingChatRequests("s")).rejects.toThrow(/method_not_found/);
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(1);
    expect(port.chatAvailabilityCached()).toBe("incompatible");
    await port.close();
  });

  it("chatAvailability() 的结果回写缓存：启动核对说可用之后，紧接着出队读到的也是 available", async () => {
    const { port, relay } = await chatPort(psExec);
    // 每个成功轮询的后台探测连不上……
    relay.enqueue({ kind: "close" });
    await port.start();
    await vi.waitFor(() => expect(probes(relay)).toBe(1));
    await settle();
    expect(port.chatAvailabilityCached()).toBe("unreachable");
    // ……而主动探测连上了：缓存跟着变，并记下探测时的运行时（同一个运行时不再重复探测）。
    relay.enqueue({ kind: "result", result: AGENTS });
    expect(await port.chatAvailability()).toBe("available");
    expect(port.chatAvailabilityCached()).toBe("available");
    await poll(port);
    await settle();
    expect(probes(relay)).toBe(2);
    expect(port.chatAvailabilityCached()).toBe("available");
    // 运行时换了才重探。
    restartRuntime(relay, "runtime-2");
    relay.enqueue({ kind: "result", result: AGENTS });
    await poll(port);
    await vi.waitFor(() => expect(probes(relay)).toBe(3));
    await settle();
    expect(port.chatAvailabilityCached()).toBe("available");
    await port.close();
  });
});

describe("Chat 快照", () => {
  it("保留 Chat 行：workspace.chats 是会话摘要；变化事件的 key 是 chat:<sessionId>", async () => {
    const { port, changes } = harness(
      [ps("chat/ps-chat-working"), ps("chat/ps-chat-done")],
      (args) => (args[0] === "terminal" && args[1] === "list" ? out(fixture("terminal-list")) : { stdout: "", stderr: "", failure: "other" }),
    );
    await port.start();
    const ws = port.listWorkspaces()[0]!;
    expect(ws.agents).toEqual([]);
    expect(ws.chats).toEqual([{
      sessionId: "9dac9f41-5b44-4ad8-b5e5-898f3ea29657",
      worktreeId: WORKTREE,
      agent: "claude",
      title: "Reply with PONG1 only",
      state: "working",
      stateStartedAt: 1795596026021,
      lastAssistantMessage: null,
    }]);
    // 再轮询一次触发行变化。
    await port.getTerminalFresh(REF).catch(() => undefined);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      key: "chat:9dac9f41-5b44-4ad8-b5e5-898f3ea29657",
      previous: { state: "working" },
      next: { state: "done" },
    });
    await port.close();
  });
});
