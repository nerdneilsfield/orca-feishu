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

const bindingSchema = z.object({
  chatId: z.string(),
  openId: z.string(),
  target: terminalRefSchema.nullable(),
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
const stateSchema = z.object({
  version: z.literal(2),
  binding: bindingSchema.nullable(),
  queue: z.record(z.string(), z.array(queuedSchema)),
  // 旧的状态文件没有这个字段；缺省就是空的，不算损坏。
  inFlight: z.record(z.string(), queuedSchema).default({}),
  sendBehavior: z.enum(["steer", "interrupt", "queue"]),
  shellJobs: z.array(shellJobSchema),
  shellPending: pendingShellSchema.nullable(),
  deliveries: z.record(z.string(), deliverySchema),
  notified: z.array(z.object({ key: z.string(), at: z.number() })),
});

function takeNewestRecord<T>(
  rec: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(Object.entries(rec).slice(-RECORD_LIMIT));
}

function trimState(state: PersistedState): PersistedState {
  return {
    version: 2,
    binding: state.binding,
    queue: state.queue,
    inFlight: state.inFlight,
    sendBehavior: state.sendBehavior,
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
      const checked = stateSchema.safeParse(parsed);
      if (!checked.success) throw new StoreCorruptError(filePath, checked.error);
      return checked.data;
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
