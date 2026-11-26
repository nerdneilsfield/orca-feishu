import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliUsage, parseCliArgs, readConfig, runCli, startBridge } from "../index.server.js";
import type { BridgeConfig, FeishuCard, FeishuPort, SessionController, Store, TerminalSummary } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { fakeShell } from "./fake-shell.js";
import { FakeOrca, PANE, REF, T0, terminal, workspace } from "./fake-orca.js";

// 真实装配：真的 session、真的通知模块，只有 Orca、飞书和存储是假的。

const config: BridgeConfig = {
  feishuAppId: "test-app", feishuAppSecret: "test-secret", ownerOpenId: "owner", orcaCli: "orca-ide", stateFile: "/tmp/orca-feishu-test/state.json",
};

function fakeFeishu(events: string[] = []): { port: FeishuPort; feishu: { sendText: ReturnType<typeof vi.fn>; sendCard: ReturnType<typeof vi.fn>; updateCard: ReturnType<typeof vi.fn> } } {
  const sendText = vi.fn(async (_chatId: string, _text: string) => { events.push("text"); });
  const sendCard = vi.fn(async (_chatId: string, _card: FeishuCard) => { events.push("card"); return "reply-1"; });
  const updateCard = vi.fn(async (_messageId: string, _card: FeishuCard) => {});
  return { port: { sendText, sendCard, updateCard }, feishu: { sendText, sendCard, updateCard } };
}

function stateWithBinding() {
  const state = emptyState();
  state.binding = { chatId: "c", openId: "owner", target: { kind: "terminal", ...REF }, bindingRevision: 1, pickerMessageId: null, pickerRevision: 0, pickerWorkspaceId: null };
  return state;
}

/** 可控的启动：记录 channel.start 与首条消息的先后。 */
function harness(agents: TerminalSummary[], events: string[] = []) {
  const orca = new FakeOrca();
  orca.workspaces = [workspace(agents)];
  const { port, feishu } = fakeFeishu(events);
  let session: SessionController | undefined;
  const channel = {
    port,
    start: vi.fn(async (created: SessionController) => { events.push("channel.start"); session = created; }),
    stop: vi.fn(async () => {}),
  };
  const store: Store = { load: async () => stateWithBinding(), save: vi.fn(async () => {}) };
  return { orca, feishu, channel, store, session: () => session };
}

const shutdowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  vi.unstubAllEnvs();
});

describe("startup assembly with a restored binding", () => {
  it("follows a running bound terminal without user input; a turn end finalizes and reminds exactly once", async () => {
    const t = harness([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })]);
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(t.channel.start).toHaveBeenCalledTimes(1);
    expect(t.session()).toBeDefined();
    // 上次绑定的终端正在跑：回复卡直接开出来。
    await vi.waitFor(() => expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("处理中"));
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("选择 workspace");

    t.orca.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "final answer" }));
    await vi.waitFor(() => expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "title-tab-1:leaf-1 · 已完成"));
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1)?.[1])).toContain("final answer");
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1)?.[1])).toContain("已完成");
    // 多出来的轮询不会重复提醒。
    t.orca.emit();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);

    await shutdown();
    await shutdown();
    expect(t.channel.stop).toHaveBeenCalledTimes(1);
    // 关掉之后 Orca 的变化不再产生任何卡片。
    const cards = t.feishu.sendCard.mock.calls.length;
    t.orca.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 200 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.feishu.sendCard.mock.calls.length).toBe(cards);
  });

  it("checks the restored binding only after Feishu is connected, and drops a stale one with a picker", async () => {
    const events: string[] = [];
    const t = harness([], events);
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(events[0]).toBe("channel.start");
    // startup 事件在执行器里跑：核对（效果）回来才发文字与选择卡。
    await vi.waitFor(() => expect(events).toEqual(["channel.start", "text", "card"]));
    expect(t.feishu.sendText.mock.calls[0]![1]).toContain("上次绑定的终端已不在");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls[0]![1])).toContain("选择 workspace");
  });

  it("with no Orca snapshot yet, waits for the first successful poll before checking the binding", async () => {
    const events: string[] = [];
    const t = harness([], events);
    t.orca.ready = false;
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(events).toEqual(["channel.start"]);
    t.orca.ready = true;
    t.orca.emit();
    await vi.waitFor(() => expect(events).toEqual(["channel.start", "text", "card"]));
  });

});

describe("readConfig", () => {
  beforeEach(() => {
    vi.stubEnv("ORCA_FEISHU_APP_ID", "test-app");
    vi.stubEnv("ORCA_FEISHU_APP_SECRET", "test-secret");
    vi.stubEnv("ORCA_FEISHU_OWNER_OPEN_ID", "owner");
    vi.stubEnv("HOME", "/home/someone");
    vi.stubEnv("ORCA_FEISHU_ORCA_CLI", "");
    vi.stubEnv("ORCA_USER_DATA_PATH", "");
    vi.stubEnv("ORCA_FEISHU_STATE_FILE", "");
    vi.stubEnv("ORCA_FEISHU_DOMAIN", "");
  });

  it("requires the three Feishu variables", () => {
    vi.stubEnv("ORCA_FEISHU_OWNER_OPEN_ID", "");
    expect(() => readConfig(process.env)).toThrow(/missing required env: ORCA_FEISHU_OWNER_OPEN_ID/);
  });

  it("defaults: orcad's own CLI location and a state file next to it", () => {
    expect(readConfig(process.env)).toEqual({
      feishuAppId: "test-app",
      feishuAppSecret: "test-secret",
      ownerOpenId: "owner",
      orcaCli: "/home/someone/.orca/cli/bin/orca-ide",
      stateFile: "/home/someone/.orca-feishu/state.json",
    });
    vi.stubEnv("ORCA_FEISHU_ORCA_CLI", "/opt/bin/orca");
    vi.stubEnv("ORCA_FEISHU_STATE_FILE", "/var/lib/bridge/state.json");
    expect(readConfig(process.env)).toMatchObject({ orcaCli: "/opt/bin/orca", stateFile: "/var/lib/bridge/state.json" });
  });

  it.each([
    ["lark", "https://open.larksuite.com"],
    ["https://open.example.corp", "https://open.example.corp"],
  ])("passes ORCA_FEISHU_DOMAIN=%s through to the SDK", (value, expected) => {
    vi.stubEnv("ORCA_FEISHU_DOMAIN", value);
    expect(readConfig(process.env).feishuDomain).toBe(expected);
  });

  it("omits the domain for the default (China) Feishu", () => {
    for (const value of ["", "feishu", " "]) {
      vi.stubEnv("ORCA_FEISHU_DOMAIN", value);
      expect(readConfig(process.env)).not.toHaveProperty("feishuDomain");
    }
  });

  it("passes ORCA_USER_DATA_PATH through only when set", () => {
    expect(readConfig(process.env)).not.toHaveProperty("orcaUserDataPath");
    vi.stubEnv("ORCA_USER_DATA_PATH", "/tmp/orca-user-data");
    expect(readConfig(process.env)).toMatchObject({ orcaUserDataPath: "/tmp/orca-user-data" });
  });
});

describe("cli", () => {
  it("parseCliArgs reads the options and rejects unknown or positional args", () => {
    expect(parseCliArgs(["--env-file", "/tmp/x.env"])).toEqual({ envFile: "/tmp/x.env" });
    expect(parseCliArgs(["--help"])).toEqual({ help: true });
    expect(parseCliArgs(["--version"])).toEqual({ version: true });
    expect(() => parseCliArgs(["--nope"])).toThrow();
    expect(() => parseCliArgs(["extra"])).toThrow();
  });

  it("--help lists every env var and the two default paths", () => {
    const text = cliUsage();
    for (const name of [
      "ORCA_FEISHU_APP_ID", "ORCA_FEISHU_APP_SECRET", "ORCA_FEISHU_OWNER_OPEN_ID",
      "ORCA_FEISHU_DOMAIN", "ORCA_FEISHU_ORCA_CLI", "ORCA_USER_DATA_PATH", "ORCA_FEISHU_STATE_FILE",
    ]) {
      expect(text).toContain(name);
    }
    expect(text).toContain(".orca/cli/bin/orca-ide");
    expect(text).toContain(".orca-feishu/state.json");
  });

  it("--help and --version print and return 0", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await runCli(["--help"])).toBe(0);
      expect(String(stdout.mock.calls[0]![0])).toContain("Usage: orca-feishu");
      stdout.mockClear();
      expect(await runCli(["--version"])).toBe(0);
      expect(String(stdout.mock.calls[0]![0])).toMatch(/^\S+\n$/);
    } finally {
      stdout.mockRestore();
    }
  });

  it("an unknown arg or an unreadable --env-file returns non-zero with a message", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await runCli(["--nope"])).toBe(1);
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("Usage: orca-feishu");
      stderr.mockClear();
      expect(await runCli(["--env-file", "/nonexistent/orca-feishu-missing.env"])).toBe(1);
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("--env-file");
    } finally {
      stderr.mockRestore();
    }
  });

  it("with no config, startup fails with a non-zero code and names the required vars", async () => {
    vi.stubEnv("ORCA_FEISHU_APP_ID", "");
    vi.stubEnv("ORCA_FEISHU_APP_SECRET", "");
    vi.stubEnv("ORCA_FEISHU_OWNER_OPEN_ID", "");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.map(String).join(" ")); });
    try {
      expect(await runCli([])).toBe(1);
      expect(errors.join("\n")).toContain("missing required env");
    } finally {
      spy.mockRestore();
    }
  });
});
