import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createOrcaPort, orcaChildEnv } from "../server/orca.js";
import type { Exec, ExecResult } from "../server/orca.js";
import type { StatusChange, TerminalRef } from "../server/contracts.js";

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
  port.onChange((c) => changes.push(c));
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

    // 轮询通过公开的 getTerminalFresh 触发（定时器的周期设得很长）。
    for (let i = 0; i < 6; i++) await port.getTerminalFresh(REF);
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
    expect(port.isReady()).toBe(false);
    expect(port.listWorkspaces()[0]!.agents[0]!.state).toBe("working");
    expect(changes).toEqual([]);
    await port.getTerminalFresh(REF);
    expect(port.isReady()).toBe(true);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ previous: { state: "working" }, next: { state: "done", lastAssistantMessage: "ALPHA" } });
    await port.close();
  });

  it("onPoll 只在成功的轮询周期调用，先于这个周期的变化事件；失败的轮询不计数", async () => {
    const { port } = harness([
      ps("ps-idle"), // 基线
      working(), // done -> working
      { stdout: "", stderr: "connect ECONNREFUSED", failure: "other" }, // 失败
      ps("ps-idle", (a) => [{ ...a[0], stateStartedAt: 2000 }]), // working -> done
    ]);
    const log: string[] = [];
    port.onChange(() => log.push("change"));
    port.onPoll(() => log.push("poll"));
    await port.start();
    expect(log).toEqual(["poll"]);
    await port.getTerminalFresh(REF);
    expect(log).toEqual(["poll", "poll", "change"]);
    // 失败的轮询不触发 onPoll：回复卡的收尾计数、中断核对都不能被失败周期推着走。
    await port.getTerminalFresh(REF).catch(() => undefined);
    expect(log).toEqual(["poll", "poll", "change"]);
    await port.getTerminalFresh(REF);
    expect(log).toEqual(["poll", "poll", "change", "poll", "change"]);
    await port.close();
  });

  it("第一次轮询失败：不抛、isReady 为 false，之后第一份成功快照是基线", async () => {
    const { port, changes } = harness([{ stdout: "", stderr: "", failure: "spawn" }, ps("ps-working")]);
    await port.start();
    expect(port.isReady()).toBe(false);
    await port.getTerminalFresh(REF);
    expect(port.isReady()).toBe(true);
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
