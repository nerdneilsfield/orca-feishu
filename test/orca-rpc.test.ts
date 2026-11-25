import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrcaRpc, fingerprint } from "../server/orca-rpc.js";
import { deadUserDataPath, FakeRelay, FAKE_TOKEN, metadataFile, RUNTIME_ID } from "./fake-relay.js";

const relays: FakeRelay[] = [];
const cleanups: Array<() => void> = [];

async function relay(): Promise<FakeRelay> {
  const r = new FakeRelay();
  relays.push(r);
  await r.ready();
  return r;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const r of relays.splice(0)) await r.close();
});

describe("RPC 传输", () => {
  it("写一行请求并带回 result；只读调用不带 envelope", async () => {
    const r = await relay();
    r.enqueue({ kind: "result", result: { agents: [] } });
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    expect(await rpc.call("agentSession.agents", {})).toEqual({ ok: true, result: { agents: [] }, runtimeId: RUNTIME_ID });
    expect(r.requests).toHaveLength(1);
    const sent = r.requests[0]!;
    expect(sent.method).toBe("agentSession.agents");
    expect(sent.params).toEqual({});
    expect(sent.authToken).toBe(FAKE_TOKEN);
    expect(sent.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("runtimeId 只读元数据、不发请求；元数据变了跟着变，读不出来为 null", async () => {
    const r = await relay();
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    expect(rpc.runtimeId()).toBe(RUNTIME_ID);
    metadataFile(r.userDataPath, { runtimeId: "runtime-2", transports: [{ kind: "unix", endpoint: r.socketPath }] });
    expect(rpc.runtimeId()).toBe("runtime-2");
    expect(r.requests).toHaveLength(0);
    writeFileSync(join(r.userDataPath, "orca-runtime.json"), "{not json");
    expect(rpc.runtimeId()).toBeNull();
  });

  it("跳过心跳行、按 id 匹配，只认自己那一条", async () => {
    const r = await relay();
    r.enqueue({ kind: "keepalive" }, { kind: "foreign" }, { kind: "keepalive" }, { kind: "result", result: { value: 7 } });
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    expect(await rpc.call("agentSession.agents", {})).toEqual({ ok: true, result: { value: 7 }, runtimeId: RUNTIME_ID });
  });

  it("没等到响应 -> unreachable/timeout，且已经写出（可能已生效）", async () => {
    const r = await relay();
    r.enqueue({ kind: "silent" });
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath, timeoutMs: 40 });
    expect(await rpc.call("agentSession.agents", {})).toMatchObject({ ok: false, kind: "unreachable", code: "timeout" });
  });

  it("对端在响应前断开 -> unreachable/closed", async () => {
    const r = await relay();
    r.enqueue({ kind: "close" });
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    expect(await rpc.call("agentSession.agents", {})).toMatchObject({ ok: false, kind: "unreachable", code: "closed" });
  });

  it("连不上 socket -> unreachable/connect，确定没送出去", async () => {
    const dead = deadUserDataPath();
    cleanups.push(dead.cleanup);
    const rpc = createOrcaRpc({ userDataPath: dead.userDataPath, timeoutMs: 200 });
    expect(await rpc.call("agentSession.agents", {})).toMatchObject({ ok: false, kind: "unreachable", code: "connect" });
  });

  it("服务端错误码：对不上的归 incompatible，其余归 error", async () => {
    const r = await relay();
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    for (const code of ["method_not_found", "invalid_argument", "unauthorized"]) {
      r.enqueue({ kind: "error", code, message: `boom ${code}` });
      expect(await rpc.call("agentSession.history", {})).toMatchObject({ ok: false, kind: "incompatible", code });
    }
    r.enqueue({ kind: "error", code: "runtime_timeout", message: "slow" });
    expect(await rpc.call("agentSession.history", {})).toMatchObject({ ok: false, kind: "error", code: "runtime_timeout", message: "slow" });
  });

  it("元数据读不出来：固定文案、不同原始异常，且 fake token 不出现在错误与日志里", async () => {
    const r = await relay();
    const spies = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
    // 文件里有令牌，但结构不合法（transports 不是数组）：解析错误绝不能带出内容。
    writeFileSync(join(r.userDataPath, "orca-runtime.json"), JSON.stringify({ authToken: "SECRET-TOKEN-XYZZY", runtimeId: "r", transports: "nope" }));
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    const missing = await rpc.call("agentSession.agents", {});
    expect(missing).toEqual({ ok: false, kind: "unreachable", code: "metadata", message: "Orca 运行时元数据不可读", runtimeId: null });
    // 非法 JSON 也一样。
    writeFileSync(join(r.userDataPath, "orca-runtime.json"), `{ "authToken": "SECRET-TOKEN-XYZZY", broken`);
    expect(await rpc.call("agentSession.agents", {})).toMatchObject({ ok: false, code: "metadata" });
    const logged = spies.flatMap((s) => s.mock.calls).flat().map(String).join("\n");
    expect(JSON.stringify(missing)).not.toContain("SECRET-TOKEN-XYZZY");
    expect(logged).not.toContain("SECRET-TOKEN-XYZZY");
    expect(r.requests).toHaveLength(0);
  });

  it("写操作补 envelope：操作号格式、fence、指纹都对得上；close 不带 envelope", async () => {
    const r = await relay();
    const rpc = createOrcaRpc({ userDataPath: r.userDataPath });
    const fields = { itemId: "item-1", expectedRevision: 2, optionId: "allow" };
    r.enqueue({ kind: "result", result: { ok: true } });
    await rpc.mutate({ method: "agentSession.respondToApproval", fingerprintMethod: "agentSession.respondTo:approval", sessionId: "sess-1", fields });
    const envelope = r.requests[0]!.params.envelope as Record<string, unknown>;
    expect(envelope.sessionId).toBe("sess-1");
    expect(envelope.expectedRuntimeFence).toBe(1);
    expect(envelope.clientOperationId).toMatch(/^\d{13}-[0-9a-f]{32}$/);
    expect(envelope.payloadFingerprint).toBe(fingerprint("agentSession.respondTo:approval", "sess-1", fields));
    expect(r.requests[0]!.params).toMatchObject(fields);

    r.enqueue({ kind: "result", result: { ok: true } });
    await rpc.call("agentSession.close", { sessionId: "sess-1" });
    expect(r.requests[1]!.params).toEqual({ sessionId: "sess-1" });
  });

  it("指纹与 T0 录制的 40 个样例逐一一致", () => {
    const samples = JSON.parse(readFileSync(new URL("./fixtures/orca/chat/rpc-fingerprints.json", import.meta.url), "utf8")) as Array<{
      method: string; sessionId: string; fields: Record<string, unknown>; fingerprint: string;
    }>;
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) {
      expect(fingerprint(sample.method, sample.sessionId, sample.fields), sample.method).toBe(sample.fingerprint);
    }
  });
});
