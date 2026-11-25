import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 测试用的假 orcad：一条本地 Unix socket，按脚本回响应。元数据文件写在临时目录里。
// 真令牌只存在这里和元数据文件里；断言用的都是这个假值。

export const FAKE_TOKEN = "fake-auth-token-0123456789";
export const RUNTIME_ID = "runtime-test-1";

export interface RelayRequest { id: string; authToken: string; method: string; params: Record<string, unknown> }
/** silent：连接开着但不回；close：直接断开。keepalive / foreign 会继续取下一段脚本。
 *  gated：先等 gate，再按 reply 回。用来测“请求发出后、响应回来前，运行时换了”这类时序。 */
export type RelayReply =
  | { kind: "result"; result: unknown }
  | { kind: "error"; code: string; message?: string }
  | { kind: "keepalive" }
  | { kind: "foreign" }
  | { kind: "close" }
  | { kind: "silent" }
  | { kind: "gated"; gate: Promise<void>; reply: RelayReply };

export function metadataFile(userDataPath: string, over: Record<string, unknown> = {}): void {
  mkdirSync(userDataPath, { recursive: true });
  writeFileSync(join(userDataPath, "orca-runtime.json"), JSON.stringify({
    authToken: FAKE_TOKEN, runtimeId: RUNTIME_ID, transports: [{ kind: "unix", endpoint: "unused" }], ...over,
  }));
}

export class FakeRelay {
  readonly dir: string;
  readonly userDataPath: string;
  readonly socketPath: string;
  readonly requests: RelayRequest[] = [];
  private readonly queue: RelayReply[] = [];
  private readonly server: net.Server;
  private listening: Promise<void>;

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "orca-relay-"));
    this.userDataPath = join(this.dir, "userdata");
    this.socketPath = join(this.dir, "orcad.sock");
    mkdirSync(this.userDataPath, { recursive: true });
    writeFileSync(join(this.userDataPath, "orca-runtime.json"), JSON.stringify({
      authToken: FAKE_TOKEN, runtimeId: RUNTIME_ID, transports: [{ kind: "unix", endpoint: this.socketPath }],
    }));
    this.server = net.createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let index: number;
        while ((index = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim() === "") continue;
          const request = JSON.parse(line) as RelayRequest;
          this.requests.push(request);
          this.reply(request, socket);
        }
      });
      socket.on("error", () => {});
    });
    this.listening = new Promise((resolve) => { this.server.listen(this.socketPath, resolve); });
  }

  async ready(): Promise<void> {
    await this.listening;
  }

  enqueue(...replies: RelayReply[]): void {
    this.queue.push(...replies);
  }

  private reply(request: RelayRequest, socket: net.Socket): void {
    for (;;) {
      const next = this.queue.shift() ?? { kind: "error", code: "no_script", message: "no scripted reply" } satisfies RelayReply;
      if (next.kind === "keepalive") { socket.write('{"_keepalive":true}\n'); continue; }
      if (next.kind === "gated") { void next.gate.then(() => { this.queue.unshift(next.reply); this.reply(request, socket); }); return; }
      if (next.kind === "foreign") { socket.write(`${JSON.stringify({ id: "not-my-id", ok: true, result: null })}\n`); continue; }
      if (next.kind === "silent") return;
      if (next.kind === "close") { socket.destroy(); return; }
      if (next.kind === "error") { socket.write(`${JSON.stringify({ id: request.id, ok: false, error: { code: next.code, message: next.message } })}\n`); return; }
      socket.write(`${JSON.stringify({ id: request.id, ok: true, result: next.result })}\n`);
      return;
    }
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** 一个指向不存在 socket 的元数据目录，用来测连接失败。 */
export function deadUserDataPath(): { userDataPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "orca-dead-"));
  const userDataPath = join(dir, "userdata");
  metadataFile(userDataPath, { transports: [{ kind: "unix", endpoint: join(dir, "no-such.sock") }] });
  return { userDataPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
