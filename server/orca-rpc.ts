import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import * as os from "node:os";
import { join } from "node:path";
import { z } from "zod";

// 只做传输：读一次 orcad 的元数据文件，开一条连接，写一行请求，按行读回响应。
// authToken 只作为本文件里的局部变量存在，绝不写进错误信息、日志或返回值。
//
// 协议（无文档，随 Orca 版本变化）：每请求一条连接，写 `{id, authToken, method, params}` 一行；
// 慢请求每 10 秒会收到一行 `{"_keepalive":true}`，要跳过；只接受 `id` 相同的那一行；然后关连接。
// 提前断开会让服务端中止请求。

/** 元数据读不出来时的固定文案：不带上原始 JSON.parse 异常（它可能带出文件片段）。 */
const METADATA_ERROR = "Orca 运行时元数据不可读";
const CONNECT_ERROR = "连不上 Orca 运行时";
const NO_RESPONSE_ERROR = "Orca 运行时没有响应";
const DEFAULT_TIMEOUT_MS = 30_000;
/** 服务端 message 截断长度；错误只带 code 与截断后的 message。 */
const MESSAGE_LIMIT = 300;

/** `unreachable`：请求没送出去（元数据不可读、连接失败）或送出去后没等到响应（超时、对端关闭）。 */
export type RpcFailureKind = "unreachable" | "incompatible" | "error";

/**
 * runtimeId 是发出这次请求时元数据里的那个运行时（orcad 每次启动换一个）。
 * 失败结果回来看它是不是还是当前的运行时时用得到：旧运行时的失败不能算到新的运行时头上。
 * 元数据都读不出来时为 null（那也不会是 incompatible）。
 */
export type RpcResult =
  | { ok: true; result: unknown; runtimeId: string | null }
  | { ok: false; kind: RpcFailureKind; code: string; message: string; runtimeId: string | null };

export interface OrcaRpc {
  /** 只读调用。 */
  call(method: string, params: Record<string, unknown>): Promise<RpcResult>;
  /**
   * 写操作：自动补 envelope。`fields` 是除 envelope 外的全部参数，也用来算指纹；
   * `fingerprintMethod` 用于 RPC 名和指纹域名不同的情况（审批与提问）。
   */
  mutate(input: { method: string; sessionId: string; fields: Record<string, unknown>; fingerprintMethod?: string }): Promise<RpcResult>;
  /** 元数据里的 runtimeId（orcad 每次启动换一个）；读不到元数据时为 null。只读文件，不发请求。 */
  runtimeId(): string | null;
}

export interface OrcaRpcOptions {
  /** 元数据目录；省略时按 ORCA_USER_DATA_PATH，再省略 ~/.orca。 */
  userDataPath?: string;
  /** 单次请求超时。 */
  timeoutMs?: number;
}

const unixTransportSchema = z.looseObject({ kind: z.string(), endpoint: z.string().optional() });
const runtimeMetadataSchema = z.looseObject({
  authToken: z.string().min(1),
  runtimeId: z.string().min(1),
  transports: z.array(z.unknown()),
});
const relayReplySchema = z.looseObject({
  id: z.string().optional(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.string().optional(), message: z.string().optional() }).optional(),
});

interface RuntimeMetadata { endpoint: string; authToken: string; runtimeId: string }

/** 服务端返回码里属于“本程序与这个运行时对不上”的那一类：重试无用，要向用户报不兼容。 */
const INCOMPATIBLE_CODES = new Set([
  "method_not_found",
  "method_not_supported",
  "invalid_argument",
  "unauthorized",
  "request_too_large",
]);

/**
 * 与 Orca 一致的规范化：递归排序键、丢弃 undefined，再 JSON 序列化。
 * 见 `orca/src/shared/agent-session/lifecycle/operations/agent-session-mutation-envelope.ts:33-44`。
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`).join(",")}}`;
}

/** `{method, sessionId, fields}` 的 sha256；method 是域名（如 `agentSession.respondTo:approval`）。 */
export function fingerprint(method: string, sessionId: string, fields: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalize({ method, sessionId, fields })).digest("hex");
}

function operationId(now = Date.now()): string {
  return `${now}-${randomBytes(16).toString("hex")}`;
}

function truncate(text: string): string {
  return text.length > MESSAGE_LIMIT ? text.slice(0, MESSAGE_LIMIT) : text;
}

function resolveUserDataPath(explicit?: string): string {
  const fromEnv = process.env.ORCA_USER_DATA_PATH?.trim();
  return explicit?.trim() || fromEnv || join(os.homedir(), ".orca");
}

/** 读元数据；任何解析失败或缺字段都抛固定文案，不带原始异常。 */
function readMetadata(userDataPath: string): RuntimeMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(userDataPath, "orca-runtime.json"), "utf8"));
  } catch {
    throw new Error(METADATA_ERROR);
  }
  const meta = runtimeMetadataSchema.safeParse(parsed);
  if (!meta.success) throw new Error(METADATA_ERROR);
  const unix = meta.data.transports.map((t) => unixTransportSchema.safeParse(t)).find((t) => t.success && t.data.kind === "unix");
  const endpoint = unix && unix.success ? unix.data.endpoint : undefined;
  if (!endpoint) throw new Error(METADATA_ERROR);
  return { endpoint, authToken: meta.data.authToken, runtimeId: meta.data.runtimeId };
}

export function createOrcaRpc(options: OrcaRpcOptions = {}): OrcaRpc {
  const userDataPath = resolveUserDataPath(options.userDataPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  function request(method: string, params: Record<string, unknown>): Promise<RpcResult> {
    let meta: RuntimeMetadata;
    try {
      meta = readMetadata(userDataPath);
    } catch {
      // 读元数据失败：请求根本没写出去。
      return Promise.resolve({ ok: false, kind: "unreachable", code: "metadata", message: METADATA_ERROR, runtimeId: null });
    }
    const runtimeId = meta.runtimeId;
    const id = randomUUID();
    return new Promise<RpcResult>((resolve) => {
      const socket = net.createConnection(meta.endpoint);
      let buffer = "";
      let settled = false;
      let wrote = false;
      const finish = (result: RpcResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      // 没连上、没写出：确定没送达；已经写出：请求可能已经生效。
      const dropped = (): RpcResult => wrote
        ? { ok: false, kind: "unreachable", code: "closed", message: NO_RESPONSE_ERROR, runtimeId }
        : { ok: false, kind: "unreachable", code: "connect", message: CONNECT_ERROR, runtimeId };
      const timer = setTimeout(() => finish({ ok: false, kind: "unreachable", code: "timeout", message: NO_RESPONSE_ERROR, runtimeId }), timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        wrote = true;
        socket.write(`${JSON.stringify({ id, authToken: meta.authToken, method, params })}\n`);
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim() === "") continue;
          let message: unknown;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          const reply = relayReplySchema.safeParse(message);
          // 心跳行没有 id；id 不相同的行不是这次请求的响应，一律跳过。
          if (!reply.success || reply.data.id !== id) continue;
          finish(parseReply(reply.data, runtimeId));
        }
      });
      socket.on("error", () => finish(dropped()));
      socket.on("close", () => finish(dropped()));
    });
  }

  return {
    call: (method, params) => request(method, params),

    mutate({ method, sessionId, fields, fingerprintMethod }) {
      // envelope 不参与指纹；expectedRuntimeFence 被服务端忽略，只需是正整数。
      const envelope = {
        sessionId,
        clientOperationId: operationId(),
        expectedRuntimeFence: 1,
        payloadFingerprint: fingerprint(fingerprintMethod ?? method, sessionId, fields),
      };
      return request(method, { envelope, ...fields });
    },

    runtimeId: () => {
      try {
        return readMetadata(userDataPath).runtimeId;
      } catch {
        return null;
      }
    },
  };
}

function parseReply(reply: z.output<typeof relayReplySchema>, runtimeId: string | null): RpcResult {
  if (reply.ok) return { ok: true, result: reply.result, runtimeId };
  const code = reply.error?.code ?? "unknown";
  const message = truncate(reply.error?.message ?? code);
  return { ok: false, kind: INCOMPATIBLE_CODES.has(code) ? "incompatible" : "error", code, message, runtimeId };
}
