import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as os from "node:os";
import { z } from "zod";
import type {
  AgentState,
  ChatAvailability,
  ChatItem,
  ChatRequest,
  ChatResult,
  ChatSummary,
  ChatTurnView,
  HostStatus,
  OrcaPort,
  SendResult,
  StatusChange,
  StatusSnapshot,
  TargetSummary,
  TerminalKey,
  TerminalRef,
  TerminalSummary,
  TickEvent,
  TranscriptEntry,
  WorkspaceSummary,
} from "./contracts.js";
import { isTerminalSummary, targetKey } from "./contracts.js";
import { idHint, logError, logInfo } from "./log.js";
import { createOrcaRpc, type RpcResult } from "./orca-rpc.js";

/** 一次 CLI 调用的原始结果。failure 只描述进程层面：没起来、被超时杀掉、或其他。退出码不参与判定。 */
export interface ExecResult { stdout: string; stderr: string; failure?: "spawn" | "timeout" | "other" }
export type Exec = (args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface OrcaPortOptions { cli: string; pollMs: number; exec?: Exec; userDataPath?: string }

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
 * terminal agent 的 address 是终端句柄，形如 `term_<uuid>`。
 */
const CHAT_ADDRESS_PREFIX = "orca_session_id:";
const TERMINAL_ADDRESS_PREFIX = "term_";
const gateSchema = z.looseObject({ paneKey: z.string().optional(), structuredHostOwned: z.boolean().optional() });
const nullableString = z.string().nullish();
/** Chat 行的判断不需要 paneKey（held 行可能没有）；单独给一份宽松 schema。 */
const chatRowSchema = z.looseObject({
  address: z.string().optional(),
  orcaSessionId: z.string().optional(),
  state: z.enum(AGENT_STATES),
  agentType: nullableString,
  displayName: nullableString,
  conversationName: nullableString,
  lastAssistantMessage: nullableString,
  stateStartedAt: z.number(),
});
const agentRowSchema = z.looseObject({
  paneKey: z.string(),
  address: z.string().optional(),
  orcaSessionId: z.string().optional(),
  state: z.enum(AGENT_STATES),
  agentType: nullableString,
  displayName: nullableString,
  taskTitle: nullableString,
  conversationName: nullableString,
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

// ---- Chat：RPC 响应的形状 ----
const chatTurnSchema = z.looseObject({ turnId: z.string(), state: z.string(), outcome: z.string().optional() });
const chatItemSchema = z.looseObject({
  itemId: z.string(),
  revision: z.number().optional(),
  /** 子 agent 的条目带它；根条目没有。 */
  agentId: z.string().optional(),
  body: z.looseObject({
    kind: z.string(),
    role: z.string().optional(),
    blocks: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
    name: z.string().optional(),
    input: z.unknown().optional(),
    state: z.string().optional(),
  }),
  turnScope: z.looseObject({ kind: z.string().optional(), turnItemId: z.string().optional() }).optional(),
});
const journalCursorSchema = z.looseObject({ epoch: z.string(), sequence: z.number() });
const chatPageSchema = z.looseObject({
  working: z.boolean(),
  actionablePromptIds: z.array(z.string()).optional(),
  latestTurn: z.looseObject({ itemId: z.string(), turn: chatTurnSchema }).nullable().optional(),
  items: z.array(z.unknown()).optional(),
  window: z.looseObject({ nextCursor: journalCursorSchema.nullable().optional() }).optional(),
  hasOlder: z.boolean().optional(),
});
const chatHistorySchema = z.looseObject({ page: chatPageSchema });
const chatRequestsPageSchema = z.looseObject({
  restart: z.boolean().optional(),
  marker: z.looseObject({ version: z.string() }).optional(),
  json: z.string().optional(),
  nextCursor: z.number().nullable().optional(),
});
/** Orca 契约里这三个字段是 string | null（T0 录到的都有值）：null 当作没有。 */
const chatRequestItemSchema = z.looseObject({
  itemId: z.string(),
  revision: z.number(),
  body: z.looseObject({
    kind: z.string(),
    toolName: nullableString,
    description: nullableString,
    detail: nullableString,
    options: z.array(z.looseObject({ id: z.string(), label: z.string() })).optional(),
    questions: z.array(z.looseObject({
      id: z.string(), question: z.string(), multiSelect: z.boolean().optional(),
      options: z.array(z.looseObject({ id: z.string(), label: z.string() })).optional(),
    })).optional(),
  }),
});
const chatLaunchSchema = z.looseObject({ outcome: z.looseObject({ kind: z.string(), sessionId: z.string().optional() }) });
const mutationResultSchema = z.looseObject({
  ok: z.boolean(),
  refusal: z.looseObject({
    code: z.string(),
    message: z.string().optional(),
    details: z.looseObject({ reason: z.string().optional() }).optional(),
  }).optional(),
  value: z.unknown().optional(),
});
const cancelledSchema = z.looseObject({ cancelled: z.boolean().optional() });

interface Entry { worktreeId: string; summary: TargetSummary }

/** 把 page.items 里的根条目（去掉子 agent）按 itemId 去重成 ChatItem，保持首次出现的顺序。 */
function projectChatItems(raw: unknown[]): ChatItem[] {
  const best = new Map<string, { item: ChatItem; revision: number }>();
  const order: string[] = [];
  for (const entry of raw) {
    const parsed = chatItemSchema.safeParse(entry);
    if (!parsed.success || parsed.data.agentId) continue;
    const item = toChatItem(parsed.data);
    if (!item) continue;
    const revision = parsed.data.revision ?? 0;
    const existing = best.get(item.itemId);
    if (existing && existing.revision >= revision) continue;
    if (!existing) order.push(item.itemId);
    best.set(item.itemId, { item, revision });
  }
  return order.map((key) => best.get(key)!.item);
}

function toChatItem(item: z.output<typeof chatItemSchema>): ChatItem | null {
  const body = item.body;
  if (body.kind === "message") {
    if (body.role !== "user" && body.role !== "assistant") return null;
    return { itemId: item.itemId, kind: body.role, text: (body.blocks ?? []).map((block) => block.text ?? "").join("") };
  }
  if (body.kind === "tool-call") {
    return {
      itemId: item.itemId, kind: "tool", name: body.name ?? "tool",
      input: body.input === undefined ? null : JSON.stringify(body.input),
      status: body.state ?? null,
    };
  }
  return null;
}

/** 本回合（latestTurn）的条目：turnScope.turnItemId 指向当前回合的那些。 */
function turnItems(page: z.output<typeof chatPageSchema>): ChatItem[] {
  const latest = page.latestTurn;
  if (!latest) return [];
  const scoped = (page.items ?? []).filter((raw) => {
    const parsed = chatItemSchema.safeParse(raw);
    return parsed.success && parsed.data.turnScope?.kind === "turn" && parsed.data.turnScope.turnItemId === latest.itemId;
  });
  return projectChatItems(scoped);
}

function rpcErrorMessage(r: Extract<RpcResult, { ok: false }>): string {
  return `${r.code}: ${r.message}`;
}

/** 外层 RPC 失败 → ChatResult。只有“请求没送出去”才敢报 not_connected；超时/对端关闭归 unknown。 */
function chatFailure(r: Extract<RpcResult, { ok: false }>): Extract<ChatResult, { ok: false }> {
  if (r.kind === "incompatible") return { ok: false, reason: "incompatible", detail: r.message };
  if (r.kind === "unreachable" && (r.code === "metadata" || r.code === "connect")) return { ok: false, reason: "not_connected", detail: r.message };
  return { ok: false, reason: "unknown", detail: rpcErrorMessage(r) };
}

/** 这一个请求自己的问题（正文太长等），不代表本程序与运行时对不上。 */
const REQUEST_REJECTED_CODES = new Set(["invalid_argument", "request_too_large"]);

/**
 * 带用户内容的写操作（send、respondTo*）的外层失败：invalid_argument 多半是这条内容被拒
 * （T0：正文超过 256 KB 回 invalid_argument "Message is too large"），只算 rejected，不降级可用性。
 */
function chatContentFailure(r: Extract<RpcResult, { ok: false }>): Extract<ChatResult, { ok: false }> {
  if (r.kind === "incompatible" && REQUEST_REJECTED_CODES.has(r.code)) return { ok: false, reason: "rejected", detail: rpcErrorMessage(r) };
  return chatFailure(r);
}

function refusalFailure(code: string, reason: string | undefined, detail: string): Extract<ChatResult, { ok: false }> {
  if (code === "agent_session_operation_conflict" && reason === "fingerprintMismatch") return { ok: false, reason: "incompatible", detail };
  if (code === "agent_session_item_revision_stale") return { ok: false, reason: "stale", detail };
  if (code === "agent_session_already_resolved") return { ok: false, reason: "resolved", detail };
  if (code === "agent_session_ownership_unknown") return { ok: false, reason: "gone", detail };
  return { ok: false, reason: "rejected", detail };
}

/**
 * 写操作的统一解读：外层失败 → 失败；内层 refusal → 业务拒绝；其余成功。
 * outerFailure：外层失败怎么归类，默认按协议层（method_not_found、鉴权失败等才算 incompatible）。
 */
function chatMutation(
  r: RpcResult,
  outerFailure: (r: Extract<RpcResult, { ok: false }>) => Extract<ChatResult, { ok: false }> = chatFailure,
): { ok: true; value: unknown } | Extract<ChatResult, { ok: false }> {
  if (!r.ok) return outerFailure(r);
  const parsed = mutationResultSchema.safeParse(r.result);
  if (!parsed.success) return { ok: false, reason: "unknown", detail: "unexpected result" };
  if (parsed.data.ok) return { ok: true, value: parsed.data.value };
  const refusal = parsed.data.refusal;
  if (!refusal) return { ok: false, reason: "unknown", detail: "unexpected refusal" };
  return refusalFailure(refusal.code, refusal.details?.reason, refusal.message ? `${refusal.code}: ${refusal.message}` : refusal.code);
}

/** sendChat 只有能证明没生效的才算确定失败。 */
function sendFromFailure(f: Extract<ChatResult, { ok: false }>): SendResult {
  const detail = f.detail === undefined ? {} : { detail: f.detail };
  if (f.reason === "not_connected") return { ok: false, reason: "not_connected", ...detail };
  if (f.reason === "gone") return { ok: false, reason: "not_found", ...detail };
  if (f.reason === "unknown") return { ok: false, reason: "unknown", ...detail };
  // incompatible 要与“Orca 拒绝了这条内容”分开：它不是这一条消息的问题，留着等运行时换了再发。
  if (f.reason === "incompatible") return { ok: false, reason: "incompatible", ...detail };
  // stale / resolved / rejected 都能证明这次没有生效。
  return { ok: false, reason: "rejected", ...detail };
}

/**
 * 看不懂的待处理请求：不能当作没有（那样 Chat 会一直等着，这里却什么都不显示）。
 * itemId 读不出来时用条目内容的摘要当键：同一个条目每次都是同一个键，上层才只提醒一次。
 */
function unreadableRequest(entry: unknown): Extract<ChatRequest, { kind: "unreadable" }> {
  const itemId = typeof entry === "object" && entry !== null && "itemId" in entry && typeof entry.itemId === "string" && entry.itemId
    ? entry.itemId
    : `unreadable:${createHash("sha256").update(JSON.stringify(entry) ?? "undefined").digest("hex").slice(0, 12)}`;
  return { itemId, kind: "unreadable" };
}

function parseChatRequests(json: string, loggedUnreadable: Set<string>): ChatRequest[] {
  let raw: unknown;
  try { raw = JSON.parse(json); } catch { throw new Error("currentRequests returned invalid JSON"); }
  if (!Array.isArray(raw)) throw new Error("currentRequests returned a non-array");
  const out: ChatRequest[] = [];
  for (const entry of raw) {
    const parsed = chatRequestItemSchema.safeParse(entry);
    // 只记哪几个字段对不上，不记请求内容；同一条目同一种对不上只记一次（每个轮询周期都会重读这份列表）。
    const logUnreadable = (why: string): void => {
      const itemId = unreadableRequest(entry).itemId;
      if (loggedUnreadable.has(`${itemId} ${why}`)) return;
      loggedUnreadable.add(`${itemId} ${why}`);
      logError("orca.chat.request.unreadable", new Error(why), { itemId: idHint(itemId) });
    };
    if (!parsed.success) {
      logUnreadable(parsed.error.issues.map((issue) => issue.path.join(".")).join(","));
      out.push(unreadableRequest(entry));
      continue;
    }
    const { itemId, revision, body } = parsed.data;
    if (body.kind === "approval") {
      out.push({
        itemId, revision, kind: "approval", toolName: body.toolName ?? "", description: body.description ?? "",
        detail: body.detail ?? "", options: (body.options ?? []).map((o) => ({ id: o.id, label: o.label })),
      });
    } else if (body.kind === "question") {
      out.push({
        itemId, revision, kind: "question",
        questions: (body.questions ?? []).map((q) => ({
          id: q.id, question: q.question, multiSelect: q.multiSelect === true,
          options: (q.options ?? []).map((o) => ({ id: o.id, label: o.label })),
        })),
      });
    } else {
      // 这个运行时有一种本程序不认识的请求。
      logUnreadable(`body.kind=${body.kind}`);
      out.push({ itemId, kind: "unreadable" });
    }
  }
  return out;
}

/** olderCursor 是不透明字符串：`<sequence>@<epoch>`。 */
function encodeHistoryCursor(cursor: z.output<typeof journalCursorSchema>): string {
  return `${cursor.sequence}@${cursor.epoch}`;
}

function parseHistoryCursor(value: string): { epoch: string; sequence: number } | null {
  const at = value.indexOf("@");
  if (at <= 0) return null;
  const sequence = Number(value.slice(0, at));
  const epoch = value.slice(at + 1);
  return Number.isInteger(sequence) && sequence >= 0 && epoch !== "" ? { epoch, sequence } : null;
}

/** 两行算不算“同一轮”：这三个字段不变就不发变化事件。 */
function sameTurn(a: TargetSummary, b: TargetSummary): boolean {
  return a.state === b.state && a.stateStartedAt === b.stateStartedAt && a.lastAssistantMessage === b.lastAssistantMessage;
}

export function createOrcaPort(options: OrcaPortOptions): OrcaPort {
  const exec = options.exec ?? defaultExec(options.cli);
  const rpc = createOrcaRpc({ userDataPath: options.userDataPath });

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
  /** 周期序号：每个 doPoll 开始时分配，随 tick 投递；执行器按它判断退避何时解除。 */
  let pollSeq = 0;
  const tickHandlers = new Set<(tick: TickEvent) => void>();
  /** address 缺失的行，用 terminal list 补上的句柄。 */
  const handleByPane = new Map<string, string>();
  /**
   * Chat 接口的可用性缓存。unreachable 每个成功的轮询周期重探；available 与 incompatible 只对探测时的那个
   * 运行时成立：runtimeId 不变就保持（incompatible 不去反复试），变了（orcad 重启或换版本）就重探。
   */
  let chatAvailabilityCache: ChatAvailability = "unreachable";
  let probedRuntimeId: string | null = null;
  /** 已经记过日志的看不懂的请求（itemId 加对不上的字段）：轮询每周期重读一次，同一个只记一次。 */
  const loggedUnreadable = new Set<string>();
  /** 在途的探测数（后台的和主动的都算）：还有探测没回来时，轮询不再起一个新的。 */
  let probing = 0;
  /** 探测的序号：结果回来时序号已经变了（其间降过级，或者起了新的探测）就丢弃。 */
  let probeSeq = 0;

  async function probeChatAvailability(): Promise<ChatAvailability> {
    const r = await rpc.call("agentSession.agents", {});
    if (r.ok) return "available";
    return r.kind === "incompatible" ? "incompatible" : "unreachable";
  }

  /**
   * 探测一次并写回缓存：结果属于探测时的那个运行时，所以同时记下 runtimeId。
   * 期间要是被写操作降过级（序号变了），这个结果不再覆盖缓存。
   */
  async function probeChat(): Promise<ChatAvailability> {
    const seq = ++probeSeq;
    probedRuntimeId = rpc.runtimeId();
    probing += 1;
    try {
      const state = await probeChatAvailability();
      if (seq === probeSeq) chatAvailabilityCache = state;
      return state;
    } finally {
      probing -= 1;
    }
  }

  /** 每个成功的轮询周期调用；探测在后台跑，不阻塞轮询。 */
  function refreshChatAvailability(): void {
    if (probing > 0) return;
    const runtimeId = rpc.runtimeId();
    if (chatAvailabilityCache !== "unreachable" && (runtimeId === null || runtimeId === probedRuntimeId)) return;
    void probeChat().catch((err: unknown) => logError("orca.chat.availability.failed", err));
  }

  /**
   * 写操作得到 incompatible：这个运行时与本程序对不上。保持到 runtimeId 变化，期间不再重探。
   * runtimeId 是请求发出时的那个运行时：旧运行时（orcad 重启前）发出的请求在新运行时才回来报错时，
   * 不能拿它把健康的运行时锁成只读。
   */
  function markChatIncompatible(runtimeId: string | null): void {
    if (runtimeId !== null && rpc.runtimeId() !== runtimeId) return;
    probeSeq += 1;
    probedRuntimeId = runtimeId ?? rpc.runtimeId();
    chatAvailabilityCache = "incompatible";
  }

  /** 写操作的失败结果：是 incompatible 就同时降级缓存，原样返回。runtimeId 取请求发出时的那个。 */
  function noted<F extends Extract<ChatResult, { ok: false }>>(failure: F, runtimeId: string | null): F {
    if (failure.reason === "incompatible") markChatIncompatible(runtimeId);
    return failure;
  }

  /**
   * 读操作的失败：可能是这个运行时只有一部分方法对不上（例如 history 改了名），
   * 读不到同样说明它与本程序不兼容，写操作的降级规则在这里也适用。
   */
  function readFailure(r: Extract<RpcResult, { ok: false }>): Error {
    if (r.kind === "incompatible") markChatIncompatible(r.runtimeId);
    return new Error(rpcErrorMessage(r));
  }

  /** 外层成功、结构却对不上：同样说明运行时与本程序不兼容（读方法要么重命名了、要么换了形状）。 */
  function shapeFailure(message: string, runtimeId: string | null): Error {
    markChatIncompatible(runtimeId);
    return new Error(message);
  }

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

  /** `orca_session_id:<id>` 或 held 行的会话 id。 */
  function chatSessionId(row: z.output<typeof chatRowSchema>): string | null {
    if (row.orcaSessionId) return row.orcaSessionId;
    return row.address?.startsWith(CHAT_ADDRESS_PREFIX) ? row.address.slice(CHAT_ADDRESS_PREFIX.length) : null;
  }

  function toChatSummary(row: z.output<typeof chatRowSchema>, worktreeId: string): ChatSummary | null {
    const sessionId = chatSessionId(row);
    if (!sessionId) return null;
    return {
      sessionId,
      worktreeId,
      agent: row.agentType ?? null,
      title: row.conversationName || row.displayName || row.agentType || "Chat",
      state: row.state,
      stateStartedAt: row.stateStartedAt,
      lastAssistantMessage: row.lastAssistantMessage || null,
    };
  }

  /** 投递一个周期：失败只有 seq；成功带变化列表与当时的可用性。投递本身同步，处理在接收方。 */
  function notifyTick(tick: TickEvent): void {
    for (const handler of tickHandlers) {
      try { handler(tick); } catch (err) { logError("orca.tick.handler.failed", err); }
    }
  }

  /** 快照差分：新出现、有变化、消失的行 → 变化列表（随 tick 一起投递）。 */
  function diff(prev: Map<string, Entry>, next: Map<string, Entry>): StatusChange[] {
    const changes: StatusChange[] = [];
    for (const [key, e] of next) {
      const before = prev.get(key);
      if (!before) changes.push({ key, previous: null, next: e.summary, worktreeId: e.worktreeId });
      else if (!sameTurn(before.summary, e.summary)) changes.push({ key, previous: before.summary, next: e.summary, worktreeId: e.worktreeId });
    }
    for (const [key, e] of prev) {
      if (!next.has(key)) changes.push({ key, previous: e.summary, next: null, worktreeId: e.worktreeId });
    }
    return changes;
  }

  async function doPoll(): Promise<void> {
    if (closed) return;
    // seq 在周期开始时分配：执行器按它判断“退避至少等到在此之后开始的成功周期”。
    const seq = ++pollSeq;
    let parsed: z.output<typeof psSchema>;
    try {
      parsed = await read(["worktree", "ps", `--limit=${PS_LIMIT}`, "--json"], psSchema);
    } catch (err) {
      if (pollOk) logError("orca.poll.failed", err);
      pollOk = false;
      notifyTick({ seq, ok: false });
      return;
    }
    const next = new Map<string, Entry>();
    const list: WorkspaceSummary[] = [];
    try {
      for (const w of parsed.worktrees) {
        const agents: TerminalSummary[] = [];
        const chats: ChatSummary[] = [];
        for (const raw of w.agents) {
          const gate = gateSchema.parse(raw);
          // Chat 会话也在 agents[] 里：address 是 orca_session_id:<id>，运行中的行带 structuredHostOwned。
          const chatRow = chatRowSchema.safeParse(raw);
          const isChat = gate.structuredHostOwned === true || (chatRow.success && (chatRow.data.address?.startsWith(CHAT_ADDRESS_PREFIX) ?? false));
          if (isChat) {
            if (!chatRow.success) continue;
            const chat = toChatSummary(chatRow.data, w.worktreeId);
            if (!chat) continue;
            chats.push(chat);
            next.set(targetKey({ kind: "chat", worktreeId: w.worktreeId, sessionId: chat.sessionId }), { worktreeId: w.worktreeId, summary: chat });
            continue;
          }
          if (!gate.paneKey) continue;
          const row = agentRowSchema.parse(raw);
          if (row.address && !row.address.startsWith(TERMINAL_ADDRESS_PREFIX)) continue;
          const summary = toSummary(row);
          agents.push(summary);
          next.set(summary.paneKey, { worktreeId: w.worktreeId, summary });
        }
        list.push({
          id: w.worktreeId, name: w.displayName, projectName: w.repo, repoId: w.repoId, directory: w.path,
          status: w.status, terminalCount: w.liveTerminalCount ?? 0, agents, chats,
        });
      }
    } catch (err) {
      if (pollOk) logError("orca.poll.failed", err);
      pollOk = false;
      notifyTick({ seq, ok: false });
      return;
    }
    for (const key of handleByPane.keys()) if (!next.has(key)) handleByPane.delete(key);
    const truncatedNow = parsed.truncated === true;
    if (truncatedNow && !isTruncated) logInfo("orca.ps.truncated");
    isTruncated = truncatedNow;
    pollOk = true;
    lastPollAt = Date.now();
    workspaces = list;
    refreshChatAvailability();
    const previous = entries;
    entries = next;
    // 只有进程里的第一份成功快照是基线；失败期间保留的旧快照，恢复后照常比较。
    const changes = previous ? diff(previous, next) : [];
    notifyTick({ seq, ok: true, availability: chatAvailabilityCache, changes });
  }

  /** 串行轮询：修改类调用在自己完成之后再排一次，不会被一次更早开始的轮询顶替。 */
  function pollOnce(): Promise<void> {
    chain = chain.then(doPoll, doPoll);
    return chain;
  }

  /** 修改类调用完成后的立即轮询：后台排队即可，调用者不等它，周期完成时走 tick 投递。 */
  function kickPoll(): void {
    void pollOnce().catch(() => undefined);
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
    kickPoll();
    return result;
  }

  /** 创建类调用的公共部分：失败抛错，成功后触发一次立即轮询（后台，不阻塞调用者）。 */
  async function mutate<S extends z.ZodType>(args: string[], schema: S): Promise<z.output<S>> {
    const out = await read(args, schema, WRITE_TIMEOUT_MS);
    kickPoll();
    return out;
  }

  return {
    async start() {
      await pollOnce();
      const terminals = [...(entries?.values() ?? [])].flatMap((entry) => (isTerminalSummary(entry.summary) ? [entry.summary] : []));
      if (pollOk && terminals.some((summary) => summary.handle === null)) {
        try { await fillHandles(); } catch (err) { logError("orca.terminals.failed", err); }
        // 补上句柄后让快照里的摘要同步；这一步不产生事件，句柄不在事件比较的字段里。
        for (const summary of terminals) summary.handle ??= handleByPane.get(summary.paneKey) ?? null;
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
      // 核对要的就是“此刻”的状态：返回前等一次串行轮询完成（结果只投递，不触发同步处理）。
      await pollOnce();
      // 轮询失败时不能拿旧快照当“此刻”：返回不可确认（抛错），由调用方按“核对不了”处置。
      if (!pollOk) throw new Error("terminal state unconfirmable: Orca poll failed");
      const row = entries?.get(ref.paneKey);
      if (row && isTerminalSummary(row.summary)) return row.summary;
      // 快照里没有这个 paneKey：worktree 也不在快照里，说明它已经被删掉，终端一定不存在。
      // 这时不能去 terminal list（它对已删除的 worktree 会抛错），直接判定不存在。
      if (!workspaces.some((w) => w.id === ref.worktreeId)) return null;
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

    // ---- Chat 形态：走 RPC ----

    async chatAvailability() {
      // 主动探测（启动核对用）：结果写回缓存，紧接着的出队、轮询读到的才是同一个结论。
      return probeChat();
    },

    chatAvailabilityCached: () => chatAvailabilityCache,

    async readChatTurn(sessionId) {
      // 每周期读 tail、limit 200；不读 before/after 增量，按 itemId 取最高 revision。
      const r = await rpc.call("agentSession.history", { sessionId, direction: "tail", limit: 200 });
      if (!r.ok) {
        // 会话不存在（recordMissing）：返回 null，让上层按“绑定丢失”处理。
        if (r.code === "agent_session_identity_required") return null;
        throw readFailure(r);
      }
      const parsed = chatHistorySchema.safeParse(r.result);
      if (!parsed.success) throw shapeFailure("agentSession.history returned an unexpected shape", r.runtimeId);
      const page = parsed.data.page;
      return {
        working: page.working,
        actionablePromptIds: page.actionablePromptIds ?? [],
        turn: page.latestTurn
          ? { turnId: page.latestTurn.turn.turnId, state: page.latestTurn.turn.state, ...(page.latestTurn.turn.outcome ? { outcome: page.latestTurn.turn.outcome } : {}) }
          : null,
        items: turnItems(page),
      } satisfies ChatTurnView;
    },

    async readChatHistory(sessionId, before, limit) {
      const n = Math.min(Math.max(1, Math.floor(limit)), 200);
      const cursor = before === null ? null : parseHistoryCursor(before);
      const params = cursor
        ? { sessionId, direction: "before", cursor, limit: n }
        : { sessionId, direction: "tail", limit: n };
      const r = await rpc.call("agentSession.history", params);
      if (!r.ok) {
        if (r.code === "agent_session_identity_required") return { items: [], olderCursor: null };
        throw readFailure(r);
      }
      const parsed = chatHistorySchema.safeParse(r.result);
      if (!parsed.success) throw shapeFailure("agentSession.history returned an unexpected shape", r.runtimeId);
      const page = parsed.data.page;
      const next = page.window?.nextCursor ?? null;
      return {
        items: projectChatItems(page.items ?? []),
        olderCursor: page.hasOlder === true && next ? encodeHistoryCursor(next) : null,
      };
    },

    async pendingChatRequests(sessionId) {
      // 随机 version 起步，restart 就换新 version 从头读，最多重读 3 次。
      let version: string = randomUUID();
      let cursor: number | undefined;
      let restarts = 0;
      let json = "";
      for (let guard = 0; guard < 64; guard += 1) {
        const r = await rpc.call("agentSession.currentRequests", { sessionId, version, ...(cursor === undefined ? {} : { cursor }) });
        if (!r.ok) {
          if (r.code === "agent_session_identity_required") return [];
          throw readFailure(r);
        }
        const parsed = chatRequestsPageSchema.safeParse(r.result);
        if (!parsed.success) throw shapeFailure("agentSession.currentRequests returned an unexpected shape", r.runtimeId);
        const page = parsed.data;
        if (page.restart === true) {
          restarts += 1;
          if (restarts > 3 || !page.marker) throw new Error("agentSession.currentRequests kept restarting");
          version = page.marker.version;
          cursor = undefined;
          json = "";
          continue;
        }
        json += page.json ?? "";
        if (page.nextCursor === null || page.nextCursor === undefined) {
          try {
            return parseChatRequests(json, loggedUnreadable);
          } catch (err) {
            throw shapeFailure(err instanceof Error ? err.message : "agentSession.currentRequests returned an invalid payload", r.runtimeId);
          }
        }
        cursor = page.nextCursor;
      }
      throw new Error("agentSession.currentRequests did not finish");
    },

    async sendChat(sessionId, text) {
      // 空字符串会被当成没有正文；先拦下。
      if (text === "") return { ok: false, reason: "rejected", detail: "empty text" };
      const r = await rpc.mutate({
        method: "agentSession.send", sessionId,
        fields: { body: { kind: "message", role: "user", blocks: [{ type: "text", text }] } },
      });
      const m = chatMutation(r, chatContentFailure);
      return m.ok ? { ok: true } : sendFromFailure(noted(m, r.runtimeId));
    },

    async cancelChat(sessionId, turnId) {
      const r = await rpc.mutate({ method: "agentSession.cancel", sessionId, fields: { turnId } });
      const m = chatMutation(r);
      if (!m.ok) return noted(m, r.runtimeId);
      const value = cancelledSchema.safeParse(m.value);
      return { ok: true, cancelled: value.success && value.data.cancelled === true };
    },

    async respondApproval(sessionId, itemId, revision, optionId) {
      // RPC 名与指纹域名不同：指纹用 `agentSession.respondTo:approval`。
      const r = await rpc.mutate({
        method: "agentSession.respondToApproval", fingerprintMethod: "agentSession.respondTo:approval", sessionId,
        fields: { itemId, expectedRevision: revision, optionId },
      });
      const m = chatMutation(r, chatContentFailure);
      return m.ok ? { ok: true } : noted(m, r.runtimeId);
    },

    async respondQuestion(sessionId, itemId, revision, questionId, optionId) {
      const r = await rpc.mutate({
        method: "agentSession.respondToQuestion", fingerprintMethod: "agentSession.respondTo:question", sessionId,
        fields: { itemId, expectedRevision: revision, answers: [{ questionId, optionIds: [optionId] }] },
      });
      const m = chatMutation(r, chatContentFailure);
      return m.ok ? { ok: true } : noted(m, r.runtimeId);
    },

    async launchChat(worktreeId, agent) {
      // Chat 会话在发出第一条消息之前不出现在快照里，所以这里不轮询快照。
      const c = await call(["agent", "launch", `--agent=${agent}`, "--surface=chat", `--worktree=id:${worktreeId}`, "--json"], WRITE_TIMEOUT_MS);
      if (!c.ok) {
        if (c.kind === "cli" && c.code === "agent_launch_surface_unavailable") return { ok: false, reason: "unsupported", detail: c.message };
        return { ok: false, reason: "failed", detail: failureText(c) };
      }
      const parsed = chatLaunchSchema.safeParse(c.result);
      if (!parsed.success || parsed.data.outcome.kind !== "structured" || !parsed.data.outcome.sessionId) {
        return { ok: false, reason: "failed", detail: "agent launch did not open a chat session" };
      }
      return { ok: true, target: { kind: "chat", worktreeId, sessionId: parsed.data.outcome.sessionId } };
    },

    async closeChat(sessionId) {
      // close 参数严格为 { sessionId }，不带 envelope。
      const r = await rpc.call("agentSession.close", { sessionId });
      return r.ok ? { ok: true } : noted(chatFailure(r), r.runtimeId);
    },

    onTick(handler: (tick: TickEvent) => void): () => void {
      tickHandlers.add(handler);
      return () => { tickHandlers.delete(handler); };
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
      kickPoll();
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
      kickPoll();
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
