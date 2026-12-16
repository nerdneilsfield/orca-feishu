import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { emptyState, RECORD_LIMIT, SHELL_JOB_LIMIT, StoreCorruptError } from "./contracts.js";
import type { PersistedState, Store } from "./contracts.js";

const terminalRefSchema = z.object({
  worktreeId: z.string(),
  paneKey: z.string(),
  handle: z.string(),
});

const targetSchema = z.discriminatedUnion("kind", [
  terminalRefSchema.extend({ kind: z.literal("terminal") }),
  z.object({ kind: z.literal("chat"), worktreeId: z.string(), sessionId: z.string() }),
]);

/** 版本 2 的 target 没有 kind；迁移时补上。 */
const bindingV2Schema = z.object({
  chatId: z.string(),
  openId: z.string(),
  target: terminalRefSchema.nullable(),
  bindingRevision: z.number().int().nonnegative(),
  pickerMessageId: z.string().nullable(),
  pickerRevision: z.number().int().nonnegative(),
  pickerWorkspaceId: z.string().nullable(),
});

const bindingSchema = z.object({
  chatId: z.string(),
  openId: z.string(),
  target: targetSchema.nullable(),
  bindingRevision: z.number().int().nonnegative(),
  pickerMessageId: z.string().nullable(),
  pickerRevision: z.number().int().nonnegative(),
  pickerWorkspaceId: z.string().nullable(),
});

const deliverySchema = z.object({
  state: z.enum(["claimed", "accepted", "rejected", "unknown"]),
  at: z.number(),
});

const queuedSchema = z.object({
  id: z.string(),
  text: z.string(),
  at: z.number(),
});

const shellJobSchema = z.object({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  chatId: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  pid: z.number().nullable(),
  logPath: z.string(),
  notified: z.boolean(),
});

const pendingShellSchema = z.object({
  id: z.string(),
  command: z.string(),
  cwd: z.string(),
  chatId: z.string(),
  risk: z.string(),
  at: z.number(),
});

// 版本 1 的状态文件属于另一个宿主：绑定对象和状态文件路径都变了，不做迁移。
// 版本 2 → 3：binding.target 补上 kind: "terminal"（`migrateV2`）。
const SHARED_STATE_FIELDS = {
  queue: z.record(z.string(), z.array(queuedSchema)),
  // 旧的状态文件没有这个字段；缺省就是空的，不算损坏。
  inFlight: z.record(z.string(), queuedSchema).default({}),
  sendBehavior: z.enum(["steer", "interrupt", "queue"]),
  // 旧的状态文件没有这个字段：缺省是实时刷新。
  liveRefresh: z.boolean().default(true),
  shellJobs: z.array(shellJobSchema),
  shellPending: pendingShellSchema.nullable(),
  deliveries: z.record(z.string(), deliverySchema),
  notified: z.array(z.object({ key: z.string(), at: z.number() })),
};

const stateV3Schema = z.object({
  version: z.literal(3),
  binding: bindingSchema.nullable(),
  ...SHARED_STATE_FIELDS,
});

const stateV2Schema = z.object({
  version: z.literal(2),
  binding: bindingV2Schema.nullable(),
  ...SHARED_STATE_FIELDS,
});

function migrateV2(v2: z.output<typeof stateV2Schema>): PersistedState {
  const binding = v2.binding
    ? { ...v2.binding, target: v2.binding.target ? { kind: "terminal" as const, ...v2.binding.target } : null }
    : null;
  return { ...v2, version: 3, binding };
}

function takeNewestRecord<T>(
  rec: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(Object.entries(rec).slice(-RECORD_LIMIT));
}

function trimState(state: PersistedState): PersistedState {
  return {
    version: 3,
    binding: state.binding,
    queue: state.queue,
    inFlight: state.inFlight,
    sendBehavior: state.sendBehavior,
    liveRefresh: state.liveRefresh,
    shellJobs: state.shellJobs.slice(-SHELL_JOB_LIMIT),
    shellPending: state.shellPending,
    deliveries: takeNewestRecord(state.deliveries),
    notified: state.notified.slice(-RECORD_LIMIT),
  };
}

let tmpSeq = 0;

export function createFileStore(filePath: string): Store {
  return {
    async load(): Promise<PersistedState> {
      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return emptyState();
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new StoreCorruptError(filePath, err);
      }
      const checked = stateV3Schema.safeParse(parsed);
      if (checked.success) return checked.data;
      const legacy = stateV2Schema.safeParse(parsed);
      if (legacy.success) return migrateV2(legacy.data);
      throw new StoreCorruptError(filePath, legacy.error);
    },

    async save(state: PersistedState): Promise<void> {
      const data = JSON.stringify(trimState(state));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${tmpSeq++}.tmp`;
      try {
        const fh = await fs.open(tmp, "w", 0o600);
        try {
          await fh.writeFile(data, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.rename(tmp, filePath);
      } catch (err) {
        await fs.unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
  };
}
