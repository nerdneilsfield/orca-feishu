import { execFile } from "node:child_process";
import * as os from "node:os";
import { z } from "zod";
import type {
  AgentState,
  HostStatus,
  OrcaPort,
  SendResult,
  StatusChange,
  StatusSnapshot,
  TerminalKey,
  TerminalRef,
  TerminalSummary,
  TranscriptEntry,
  WorkspaceSummary,
} from "./contracts.js";
import { logError, logInfo } from "./log.js";

/** 一次 CLI 调用的原始结果。failure 只描述进程层面：没起来、被超时杀掉、或其他。退出码不参与判定。 */
export interface ExecResult { stdout: string; stderr: string; failure?: "spawn" | "timeout" | "other" }
export type Exec = (args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface OrcaPortOptions { cli: string; pollMs: number; exec?: Exec }

const READ_TIMEOUT_MS = 15_000;
/** 开终端、启动 agent、建 workspace（要跑 git）都可能比读操作慢。 */
const WRITE_TIMEOUT_MS = 60_000;
/**
 * worktree ps 的 --limit 没有上限：CLI 只要求正整数，主进程只比较 rows.length > limit
 * （orca src/cli/arguments/flags.ts:120-132、src/main/runtime/workspaces/catalog/worktree-listing-host-scope.ts:10-31）。
 * 它按 workspace 计数，不按 agent 计数。
 */
const PS_LIMIT = 100_000;
const SPAWN_ERRORS = new Set(["ENOENT", "EACCES"]);

/**
 * CLI 从环境里读“连哪个 Orca”的变量；本项目只连本机运行时，这些继承来的值必须摘掉，
 * 否则会连到别的 Orca。清单取自 Orca 源码
 * `src/main/ipc/pty/host-env/inherited-orca-identity-env.ts` 的 REMOTE_RUNTIME_SELECTOR_ENV_KEYS
 * （`src/cli/runtime/client.ts:76-77` 读 ORCA_PAIRING_CODE / ORCA_REMOTE_PAIRING / ORCA_ENVIRONMENT）。
 */
const RUNTIME_SELECTOR_ENV_KEYS = ["ORCA_ENVIRONMENT", "ORCA_PAIRING_CODE", "ORCA_REMOTE_PAIRING"] as const;

/** 子进程环境：本进程的环境减掉运行期选择变量。 */
export function orcaChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...env };
  for (const key of RUNTIME_SELECTOR_ENV_KEYS) delete child[key];
  return child;
}

function defaultExec(cli: string): Exec {
  return (args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(
        cli,
        args,
        { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", env: orcaChildEnv(process.env) },
        (err, stdout, stderr) => {
          if (!err) return resolve({ stdout, stderr });
          const e = err as NodeJS.ErrnoException & { killed?: boolean };
          // 非零退出码时 code 是数字；起不来的进程 code 是 "ENOENT" 之类的字符串。
          const failure = typeof e.code === "string" && SPAWN_ERRORS.has(e.code) ? "spawn" : e.killed ? "timeout" : "other";
          resolve({ stdout, stderr, failure });
        },
      );
    });
}

const envelopeSchema = z.looseObject({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.string().optional(), message: z.string().optional(), data: z.unknown().optional() }).optional(),
});

type Call =
  | { ok: true; result: unknown }
  | { ok: false; kind: "cli"; code: string; message: string; requestSent: boolean | undefined }
  /** 没拿到可解析的 JSON：进程没起来、超时、输出不是 JSON。 */
  | { ok: false; kind: "spawn" | "timeout" | "unparsed"; message: string };

function describeFailure(r: ExecResult): string {
  const text = (r.stderr.trim() || r.stdout.trim()).slice(0, 300);
  return text || (r.failure === "timeout" ? "CLI timed out" : "CLI produced no JSON");
}

function pickRequestSent(data: unknown): boolean | undefined {
  return typeof data === "object" && data !== null && "requestSent" in data && typeof data.requestSent === "boolean"
    ? data.requestSent
    : undefined;
}

// 终端句柄解析不到：请求在写入之前就被拒了。
// terminal_handle_stale：句柄未知（例如 orcad 重启后），本机实测；terminal_not_writable：终端已关闭，本机实测；
// terminal_not_found、terminal_gone、terminal_exited：源码里的同类错误码。
const NOT_FOUND_CODES = new Set([
  "terminal_handle_stale",
  "terminal_not_found",
  "terminal_gone",
  "terminal_not_writable",
  "terminal_exited",
]);

// 传输类错误码：请求根本没到达运行时。清单取自 Orca 源码
// `src/cli/runtime/connection/transport.ts`（runtime_unavailable、runtime_access_denied）。
// 还要 CLI 明确报告 requestSent:false：runtime_unavailable 也可能是“连上之后断开”，那时请求
// 已经发出去了，重试会重复送达。runtime_timeout、invalid_runtime_response 同样归 unknown。
const TRANSPORT_CODES = new Set(["runtime_unavailable", "runtime_access_denied"]);

const KEY_BYTES: Record<TerminalKey, string> = {
  enter: "\r", esc: "\x1b", up: "\x1b[A", down: "\x1b[B", tab: "\t",
  "1": "1", "2": "2", "3": "3", "4": "4", y: "y", n: "n",
};

const AGENT_STATES = ["working", "waiting", "blocked", "done"] as const satisfies readonly AgentState[];
/**
 * Chat 会话也在 agents[] 里。它的 address 是 `orca_session_id:<id>`；`structuredHost` 为 'held'
 * 时没有 structuredHostOwned 可以过滤（`src/shared/agent-hook-listener/listener-event.ts:81,91`、
 * `src/main/runtime/workspaces/process-listing/runtime-worktree-agent-rows.ts:39-46`）。
 * 终端 agent 的 address 是终端句柄，形如 `term_<uuid>`；不带这个前缀的行一律滤掉。
 */
const TERMINAL_ADDRESS_PREFIX = "term_";
const gateSchema = z.looseObject({ paneKey: z.string().optional(), structuredHostOwned: z.boolean().optional() });
const nullableString = z.string().nullish();
const agentRowSchema = z.looseObject({
  paneKey: z.string(),
  address: z.string().optional(),
  orcaSessionId: z.string().optional(),
  state: z.enum(AGENT_STATES),
  agentType: nullableString,
  displayName: nullableString,
  taskTitle: nullableString,
  lastAssistantMessage: nullableString,
  toolName: nullableString,
  toolInput: nullableString,
  stateStartedAt: z.number(),
});
const psSchema = z.looseObject({
  worktrees: z.array(z.looseObject({
    worktreeId: z.string(),
    repoId: z.string(),
    repo: z.string(),
    path: z.string(),
    displayName: z.string(),
    status: z.string(),
    liveTerminalCount: z.number().optional(),
    agents: z.array(z.unknown()),
  })),
  truncated: z.boolean().optional(),
});
const terminalListSchema = z.looseObject({
  terminals: z.array(z.looseObject({
    handle: z.string(),
    tabId: z.string(),
    leafId: z.string(),
    title: nullableString,
  })),
});
const readScreenSchema = z.looseObject({ terminal: z.looseObject({ tail: z.array(z.string()) }) });
const agentReadSchema = z.looseObject({
  entries: z.array(z.looseObject({
    kind: z.string(),
    role: z.string().optional(),
    text: z.string().optional(),
    tools: z.array(z.looseObject({ name: z.string() })).optional(),
  })),
});
const installedSchema = z.looseObject({ agents: z.array(z.looseObject({ id: z.string(), name: z.string() })) });
const statusSchema = z.looseObject({ runtime: z.looseObject({ appVersion: z.string(), state: z.string() }) });
const sendSchema = z.looseObject({ send: z.looseObject({ accepted: z.boolean(), refusedReason: z.string().optional() }) });
const createdTerminalSchema = z.looseObject({ terminal: z.looseObject({ handle: z.string(), paneKey: z.string() }) });
const launchSchema = z.looseObject({ outcome: z.looseObject({ kind: z.string(), handle: z.string().optional(), paneKey: z.string().optional() }) });
const createdWorktreeSchema = z.looseObject({ worktree: z.looseObject({ id: z.string() }) });

interface Entry { worktreeId: string; summary: TerminalSummary }

function sameTurn(a: TerminalSummary, b: TerminalSummary): boolean {
  return a.state === b.state && a.stateStartedAt === b.stateStartedAt && a.lastAssistantMessage === b.lastAssistantMessage;
}

export function createOrcaPort(options: OrcaPortOptions): OrcaPort {
  const exec = options.exec ?? defaultExec(options.cli);

  async function call(args: string[], timeoutMs: number): Promise<Call> {
    const r = await exec(args, timeoutMs);
    if (r.failure === "spawn") return { ok: false, kind: "spawn", message: describeFailure(r) };
    let json: unknown;
    try { json = JSON.parse(r.stdout); } catch { json = undefined; }
    const env = envelopeSchema.safeParse(json);
    if (!env.success) {
      return { ok: false, kind: r.failure === "timeout" ? "timeout" : "unparsed", message: describeFailure(r) };
    }
    if (env.data.ok) return { ok: true, result: env.data.result };
    const error = env.data.error;
    return {
      ok: false,
      kind: "cli",
      code: error?.code ?? "unknown",
      message: error?.message ?? error?.code ?? "CLI reported an error",
      requestSent: pickRequestSent(error?.data),
    };
  }

  function failureText(c: Extract<Call, { ok: false }>): string {
    return c.kind === "cli" ? `${c.code}: ${c.message}` : `${c.kind}: ${c.message}`;
  }

  /** 读取类调用：失败就抛，成功就按 schema 解析。 */
  async function read<S extends z.ZodType>(args: string[], schema: S, timeoutMs = READ_TIMEOUT_MS): Promise<z.output<S>> {
    const c = await call(args, timeoutMs);
    if (!c.ok) throw new Error(failureText(c));
    return schema.parse(c.result);
  }

  // ---- 轮询与快照 ----
  let entries: Map<string, Entry> | null = null; // 最近一份成功的快照；null 表示还没有基线
  let workspaces: WorkspaceSummary[] = [];
  let pollOk = false;
  let lastPollAt: number | null = null;
  let isTruncated = false;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<void> = Promise.resolve();
  const handlers = new Set<(change: StatusChange) => void>();
  const pollHandlers = new Set<() => void>();
  /** address 缺失的行，用 terminal list 补上的句柄。 */
  const handleByPane = new Map<string, string>();

  function toSummary(row: z.output<typeof agentRowSchema>): TerminalSummary {
    return {
      paneKey: row.paneKey,
      handle: row.address ?? handleByPane.get(row.paneKey) ?? null,
      title: row.displayName ?? row.taskTitle ?? row.agentType ?? "agent",
      agent: row.agentType ?? null,
      state: row.state,
      stateStartedAt: row.stateStartedAt,
      sessionId: row.orcaSessionId ?? null,
      lastAssistantMessage: row.lastAssistantMessage || null,
      tool: row.toolName ? { name: row.toolName, input: row.toolInput ?? null } : null,
    };
  }

  function emit(change: StatusChange): void {
    for (const handler of handlers) {
      try { handler(change); } catch (err) { logError("orca.handler.failed", err); }
    }
  }

  /** 每个轮询周期一次，失败的轮询也算；成功的周期里先于这一周期的变化事件。 */
  function notifyPoll(): void {
    for (const handler of pollHandlers) {
      try { handler(); } catch (err) { logError("orca.poll.handler.failed", err); }
    }
  }

  function diff(prev: Map<string, Entry>, next: Map<string, Entry>): void {
    for (const [key, e] of next) {
      const before = prev.get(key);
      if (!before) emit({ key, previous: null, next: e.summary, worktreeId: e.worktreeId });
      else if (!sameTurn(before.summary, e.summary)) emit({ key, previous: before.summary, next: e.summary, worktreeId: e.worktreeId });
    }
    for (const [key, e] of prev) {
      if (!next.has(key)) emit({ key, previous: e.summary, next: null, worktreeId: e.worktreeId });
    }
  }

  async function doPoll(): Promise<void> {
    if (closed) return;
    let parsed: z.output<typeof psSchema>;
    try {
      parsed = await read(["worktree", "ps", `--limit=${PS_LIMIT}`, "--json"], psSchema);
    } catch (err) {
      if (pollOk) logError("orca.poll.failed", err);
      pollOk = false;
      return;
    }
    const next = new Map<string, Entry>();
    const list: WorkspaceSummary[] = [];
    try {
      for (const w of parsed.worktrees) {
        const agents: TerminalSummary[] = [];
        for (const raw of w.agents) {
          const gate = gateSchema.parse(raw);
          // Chat 会话也在 agents[] 里；只留终端 agent 行（见 TERMINAL_ADDRESS_PREFIX）。
          if (gate.structuredHostOwned === true || !gate.paneKey) continue;
          const row = agentRowSchema.parse(raw);
          if (row.address && !row.address.startsWith(TERMINAL_ADDRESS_PREFIX)) continue;
          const summary = toSummary(row);
          agents.push(summary);
          next.set(summary.paneKey, { worktreeId: w.worktreeId, summary });
        }
        list.push({
          id: w.worktreeId, name: w.displayName, projectName: w.repo, repoId: w.repoId, directory: w.path,
          status: w.status, terminalCount: w.liveTerminalCount ?? 0, agents,
        });
      }
    } catch (err) {
      if (pollOk) logError("orca.poll.failed", err);
      pollOk = false;
      return;
    }
    for (const key of handleByPane.keys()) if (!next.has(key)) handleByPane.delete(key);
    const truncatedNow = parsed.truncated === true;
    if (truncatedNow && !isTruncated) logInfo("orca.ps.truncated");
    isTruncated = truncatedNow;
    pollOk = true;
    lastPollAt = Date.now();
    workspaces = list;
    const previous = entries;
    entries = next;
    notifyPoll();
    // 只有进程里的第一份成功快照是基线；失败期间保留的旧快照，恢复后照常比较。
    if (previous) diff(previous, next);
  }

  /** 串行轮询：修改类调用在自己完成之后再排一次，不会被一次更早开始的轮询顶替。 */
  function pollOnce(): Promise<void> {
    chain = chain.then(doPoll, doPoll);
    return chain;
  }

  function schedule(): void {
    if (closed) return;
    timer = setTimeout(() => { void pollOnce().finally(schedule); }, options.pollMs);
    timer.unref();
  }

  async function fillHandles(worktreeId?: string): Promise<z.output<typeof terminalListSchema>["terminals"]> {
    const args = ["terminal", "list", ...(worktreeId ? [`--worktree=id:${worktreeId}`] : []), "--json"];
    const { terminals } = await read(args, terminalListSchema);
    for (const t of terminals) handleByPane.set(`${t.tabId}:${t.leafId}`, t.handle);
    return terminals;
  }

  function rowsFromSnapshot(worktreeId: string): TerminalSummary[] {
    return workspaces.find((w) => w.id === worktreeId)?.agents ?? [];
  }

  function shellSummary(paneKey: string, handle: string, title: string | null | undefined): TerminalSummary {
    return {
      paneKey, handle, title: title || "shell", agent: null, state: null, stateStartedAt: null,
      sessionId: null, lastAssistantMessage: null, tool: null,
    };
  }

  // ---- 发送 ----
  function classifySend(c: Call): SendResult {
    if (c.ok) {
      const parsed = sendSchema.safeParse(c.result);
      if (!parsed.success) return { ok: false, reason: "unknown", detail: "unexpected send result" };
      const send = parsed.data.send;
      return send.accepted
        ? { ok: true }
        : { ok: false, reason: "rejected", ...(send.refusedReason ? { detail: send.refusedReason } : {}) };
    }
    if (c.kind === "spawn") return { ok: false, reason: "not_connected", detail: c.message };
    if (c.kind !== "cli") return { ok: false, reason: "unknown", detail: c.message };
    // 只有“传输层报告请求没发出去”才算确定没送达。单看 requestSent 不够：invalid_argument
    // （本地 RPC 字节上限，`transport.ts:249-254`）也带 requestSent:false，但那是本地拒绝，重试无用。
    if (c.requestSent === false && TRANSPORT_CODES.has(c.code)) return { ok: false, reason: "not_connected", detail: c.message };
    if (c.code === "agent_prompt_blocked") return { ok: false, reason: "prompt_blocked", detail: c.message };
    if (NOT_FOUND_CODES.has(c.code)) return { ok: false, reason: "not_found", detail: c.message };
    if (c.code === "invalid_argument") return { ok: false, reason: "rejected", detail: c.message };
    // 包括 runtime_timeout：请求发出后超时，不能证明没有送达。
    return { ok: false, reason: "unknown", detail: `${c.code}: ${c.message}` };
  }

  async function sendArgs(ref: TerminalRef, text: string, enter: boolean): Promise<SendResult> {
    // 空字符串会被 CLI 当成缺省，这里先拦下。
    if (text === "") return { ok: false, reason: "rejected", detail: "empty text" };
    const args = ["terminal", "send", `--terminal=${ref.handle}`, `--text=${text}`, ...(enter ? ["--enter"] : []), "--json"];
    const result = classifySend(await call(args, WRITE_TIMEOUT_MS));
    await pollOnce();
    return result;
  }

  /** 创建类调用的公共部分：失败抛错，成功后立即轮询。 */
  async function mutate<S extends z.ZodType>(args: string[], schema: S): Promise<z.output<S>> {
    const out = await read(args, schema, WRITE_TIMEOUT_MS);
    await pollOnce();
    return out;
  }

  return {
    async start() {
      await pollOnce();
      if (pollOk && [...(entries?.values() ?? [])].some((e) => e.summary.handle === null)) {
        try { await fillHandles(); } catch (err) { logError("orca.terminals.failed", err); }
        // 补上句柄后让快照里的摘要同步；这一步不产生事件，句柄不在事件比较的字段里。
        for (const e of entries?.values() ?? []) e.summary.handle ??= handleByPane.get(e.summary.paneKey) ?? null;
      }
      schedule();
    },

    isReady: () => pollOk,
    listWorkspaces: () => workspaces,
    truncated: () => isTruncated,

    async listTerminals(worktreeId) {
      const terminals = await fillHandles(worktreeId);
      const known = new Map(rowsFromSnapshot(worktreeId).map((s) => [s.paneKey, s]));
      const out: TerminalSummary[] = [];
      for (const t of terminals) {
        const paneKey = `${t.tabId}:${t.leafId}`;
        const row = known.get(paneKey);
        known.delete(paneKey);
        out.push(row ? { ...row, handle: t.handle, title: t.title || row.title } : shellSummary(paneKey, t.handle, t.title));
      }
      // 终端列表里还没有的 agent 行（刚打开，句柄未签发）。
      for (const row of known.values()) out.push(row);
      return out;
    },

    async getTerminalFresh(ref) {
      await pollOnce();
      const row = entries?.get(ref.paneKey);
      if (row) return row.summary;
      // 快照里没有这个 paneKey：worktree 也不在快照里，说明它已经被删掉，终端一定不存在。
      // 这时不能去 terminal list（它对已删除的 worktree 会抛错），直接判定不存在。
      if (pollOk && !workspaces.some((w) => w.id === ref.worktreeId)) return null;
      const shell = (await fillHandles(ref.worktreeId)).find((t) => `${t.tabId}:${t.leafId}` === ref.paneKey);
      return shell ? shellSummary(ref.paneKey, shell.handle, shell.title) : null;
    },

    send: (ref, text) => sendArgs(ref, text, true),
    sendKey: (ref, key) => sendArgs(ref, KEY_BYTES[key], false),

    async readScreen(handle, maxLines) {
      const { terminal } = await read(["terminal", "read", `--terminal=${handle}`, "--screen", "--json"], readScreenSchema);
      const lines = [...terminal.tail];
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
      return lines.slice(-maxLines);
    },

    async readTranscript(sessionId, limit) {
      const n = Math.min(Math.max(1, Math.floor(limit)), 100);
      const { entries: raw } = await read(["agent", "read", `--id=${sessionId}`, `--limit=${n}`, "--json"], agentReadSchema);
      const out: TranscriptEntry[] = [];
      for (const e of raw) {
        if (e.kind !== "message" || (e.role !== "user" && e.role !== "assistant")) continue;
        const tools = (e.tools ?? []).map((t) => t.name);
        const text = e.text ?? "";
        if (text === "" && tools.length === 0) continue;
        out.push({ role: e.role, text, tools });
      }
      return out;
    },

    onChange(handler) {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },

    onPoll(handler) {
      pollHandlers.add(handler);
      return () => { pollHandlers.delete(handler); };
    },

    async listInstalledAgents() {
      const { agents } = await read(["agent", "installed", "--json"], installedSchema);
      return agents.map((a) => ({ id: a.id, name: a.name }));
    },

    async createTerminal(worktreeId) {
      const { terminal } = await mutate(["terminal", "create", `--worktree=id:${worktreeId}`, "--json"], createdTerminalSchema);
      return { worktreeId, paneKey: terminal.paneKey, handle: terminal.handle };
    },

    async launchAgent(worktreeId, agent) {
      const { outcome } = await mutate(
        ["agent", "launch", `--agent=${agent}`, "--surface=terminal", `--worktree=id:${worktreeId}`, "--json"],
        launchSchema,
      );
      if (outcome.kind !== "terminal" || !outcome.handle || !outcome.paneKey) {
        throw new Error(`agent launch did not open a terminal (outcome ${outcome.kind})`);
      }
      return { worktreeId, paneKey: outcome.paneKey, handle: outcome.handle };
    },

    async closeTerminal(handle) {
      const c = await call(["terminal", "close", `--terminal=${handle}`, "--json"], WRITE_TIMEOUT_MS);
      await pollOnce();
      if (c.ok) return { ok: true };
      const detail = failureText(c);
      if (c.kind !== "cli") return { ok: false, reason: "failed", detail };
      if (NOT_FOUND_CODES.has(c.code)) return { ok: false, reason: "not_found", detail };
      // terminal_stop_live：关闭请求已处理，但 PTY 仍在运行。
      if (c.code === "terminal_stop_live") return { ok: false, reason: "still_running", detail };
      return { ok: false, reason: "failed", detail };
    },

    async createWorkspace(repoId, name) {
      const c = await call(["worktree", "create", `--repo=id:${repoId}`, `--name=${name}`, "--no-parent", "--json"], WRITE_TIMEOUT_MS);
      await pollOnce();
      if (!c.ok) return { ok: false, detail: c.message };
      const parsed = createdWorktreeSchema.safeParse(c.result);
      return parsed.success
        ? { ok: true, worktreeId: parsed.data.worktree.id }
        : { ok: false, detail: "worktree create returned no worktree id" };
    },

    async readStatus() {
      let orca: StatusSnapshot["orca"] = null;
      let orcaError: string | null = null;
      try {
        const { runtime } = await read(["status", "--json"], statusSchema);
        orca = { appVersion: runtime.appVersion, runtimeState: runtime.state };
      } catch (err) {
        orcaError = err instanceof Error ? err.message : String(err);
      }
      return {
        orca, orcaError, pollOk, lastPollAt, truncated: isTruncated,
        host: {
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.release()}`,
          cpuCount: os.cpus().length,
          loadAvg: os.loadavg() as [number, number, number],
          totalMemBytes: os.totalmem(),
          freeMemBytes: os.freemem(),
          uptimeSec: os.uptime(),
        },
        processRssBytes: process.memoryUsage().rss,
      };
    },

    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      await chain;
    },
  };
}
