import type {
  OrcaPort,
  SendResult,
  StatusChange,
  StatusSnapshot,
  TerminalKey,
  TerminalRef,
  TerminalSummary,
  TranscriptEntry,
  WorkspaceSummary,
} from "../server/contracts.js";

export const WORKTREE = "r1::/tmp/proj";
export const PANE = "tab-1:leaf-1";
export const HANDLE = "term_1";
export const REF: TerminalRef = { worktreeId: WORKTREE, paneKey: PANE, handle: HANDLE };
/** 快照里 stateStartedAt 的基准：一个远在将来的 epoch 毫秒，保证比测试里的“现在”晚。 */
export const T0 = 3_000_000_000_000;

export function terminal(over: Partial<TerminalSummary> & { paneKey: string }): TerminalSummary {
  return {
    handle: HANDLE,
    title: `title-${over.paneKey}`,
    agent: "claude",
    state: "done",
    stateStartedAt: T0,
    sessionId: "sess-1",
    lastAssistantMessage: null,
    tool: null,
    ...over,
  };
}

export function workspace(agents: TerminalSummary[], over: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return { id: WORKTREE, name: "master", projectName: "proj", repoId: "r1", directory: "/tmp/proj", status: "idle", terminalCount: agents.length, agents, ...over };
}

export const HOST = {
  hostname: "test-host", platform: "linux", cpuCount: 4, loadAvg: [0, 0, 0] as [number, number, number],
  totalMemBytes: 1_000_000, freeMemBytes: 500_000, uptimeSec: 100,
};

/** 适配层判定“同一行”的规则：state、stateStartedAt、lastAssistantMessage 都相同。 */
function sameTurn(a: TerminalSummary, b: TerminalSummary): boolean {
  return a.state === b.state && a.stateStartedAt === b.stateStartedAt && a.lastAssistantMessage === b.lastAssistantMessage;
}

/**
 * 测试用的 Orca 端口：不跑 CLI，只记录调用。
 * 投递顺序照搬适配层：每个周期先跑轮询回调，再发这一周期的变化。
 */
export class FakeOrca implements OrcaPort {
  ready = true;
  workspaces: WorkspaceSummary[] = [];
  /** terminal list 的结果，按 worktreeId；没设过的 workspace 用快照里的 agent 行。 */
  terminals = new Map<string, TerminalSummary[]>();
  truncatedFlag = false;
  status: StatusSnapshot | null = null;
  statusBehavior: (() => Promise<StatusSnapshot>) | null = null;

  sends: Array<{ ref: TerminalRef; text: string }> = [];
  keys: Array<{ ref: TerminalRef; key: TerminalKey }> = [];
  /** send / sendKey 的结果，按先后取用；用完都是 ok。 */
  sendResults: SendResult[] = [];
  keyResults: SendResult[] = [];
  screen: string[] = [];
  transcript: TranscriptEntry[] | Error = [];
  screenCalls = 0;
  transcriptCalls = 0;
  listCalls: string[] = [];
  freshCalls: TerminalRef[] = [];
  /** getTerminalFresh 的脚本，按先后取用；"throw" 表示 CLI 报错。用完按快照查。 */
  freshScript: Array<TerminalSummary | null | "throw"> = [];
  /** 设置后 getTerminalFresh 先等它：用来把一次切换按在“核对中”。 */
  freshGate: Promise<void> | null = null;
  /** 设置后 send / listTerminals 先等它。 */
  sendGate: Promise<void> | null = null;
  listGate: Promise<void> | null = null;

  private changeHandlers = new Set<(change: StatusChange) => void>();
  private pollHandlers = new Set<() => void>();

  row(paneKey: string): TerminalSummary | null {
    for (const w of this.workspaces) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  /** 换掉快照里的一行，并像适配层那样在有变化时投递一次事件。 */
  setRow(next: TerminalSummary | null): void {
    const previous = next ? this.row(next.paneKey) : this.row(PANE);
    const paneKey = next?.paneKey ?? PANE;
    const w = this.workspaces[0];
    if (!w) throw new Error("no workspace in the fake snapshot");
    w.agents = w.agents.filter((a) => a.paneKey !== paneKey);
    if (next) w.agents.push(next);
    if (previous === null && next === null) return;
    if (previous && next && sameTurn(previous, next)) return;
    this.emit({ key: paneKey, previous, next, worktreeId: w.id });
  }

  /** 一个轮询周期，带这一周期的变化（可以没有）。 */
  emit(...changes: StatusChange[]): void {
    for (const handler of this.pollHandlers) handler();
    for (const change of changes) for (const handler of this.changeHandlers) handler(change);
  }

  async start(): Promise<void> {}
  isReady(): boolean {
    return this.ready;
  }
  listWorkspaces(): WorkspaceSummary[] {
    return this.workspaces;
  }
  truncated(): boolean {
    return this.truncatedFlag;
  }
  async listTerminals(worktreeId: string): Promise<TerminalSummary[]> {
    this.listCalls.push(worktreeId);
    if (this.listGate) await this.listGate;
    return this.terminals.get(worktreeId) ?? this.workspaces.find((w) => w.id === worktreeId)?.agents ?? [];
  }
  async getTerminalFresh(ref: TerminalRef): Promise<TerminalSummary | null> {
    this.freshCalls.push({ ...ref });
    if (this.freshGate) await this.freshGate;
    this.emit();
    const scripted = this.freshScript.shift();
    if (scripted === "throw") throw new Error("cli failed");
    if (scripted !== undefined) return scripted;
    return this.row(ref.paneKey) ?? (this.terminals.get(ref.worktreeId) ?? []).find((t) => t.paneKey === ref.paneKey) ?? null;
  }
  async send(ref: TerminalRef, text: string): Promise<SendResult> {
    this.sends.push({ ref: { ...ref }, text });
    if (this.sendGate) await this.sendGate;
    return this.sendResults.shift() ?? { ok: true };
  }
  async sendKey(ref: TerminalRef, key: TerminalKey): Promise<SendResult> {
    this.keys.push({ ref: { ...ref }, key });
    return this.keyResults.shift() ?? { ok: true };
  }
  async readScreen(_handle: string, maxLines: number): Promise<string[]> {
    this.screenCalls++;
    return this.screen.slice(-maxLines);
  }
  async readTranscript(_sessionId: string, limit: number): Promise<TranscriptEntry[]> {
    this.transcriptCalls++;
    if (this.transcript instanceof Error) throw this.transcript;
    return this.transcript.slice(-limit);
  }
  onChange(handler: (change: StatusChange) => void): () => void {
    this.changeHandlers.add(handler);
    return () => { this.changeHandlers.delete(handler); };
  }
  onPoll(handler: () => void): () => void {
    this.pollHandlers.add(handler);
    return () => { this.pollHandlers.delete(handler); };
  }
  async listInstalledAgents(): Promise<Array<{ id: string; name: string }>> {
    return [];
  }
  async createTerminal(): Promise<TerminalRef> {
    throw new Error("not used in these tests");
  }
  async launchAgent(): Promise<TerminalRef> {
    throw new Error("not used in these tests");
  }
  async closeTerminal(): Promise<{ ok: true }> {
    return { ok: true };
  }
  async createWorkspace(): Promise<{ ok: false; detail: string }> {
    return { ok: false, detail: "not used in these tests" };
  }
  async readStatus(): Promise<StatusSnapshot> {
    if (this.statusBehavior) return this.statusBehavior();
    return this.status ?? {
      orca: { appVersion: "1.4.268", runtimeState: "ready" }, orcaError: null, pollOk: this.ready, lastPollAt: 0,
      truncated: this.truncatedFlag, host: HOST, processRssBytes: 1024,
    };
  }
  async close(): Promise<void> {}
}
