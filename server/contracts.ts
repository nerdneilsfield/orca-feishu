export interface TerminalRef { worktreeId: string; paneKey: string; handle: string }

export type AgentState = "working" | "waiting" | "blocked" | "done";

export interface TerminalSummary {
  paneKey: string;
  /** 尚未签发时为 null，此时不可选、不可发送。 */
  handle: string | null;
  title: string;
  /** agent CLI 的种类；普通 shell 终端为 null。 */
  agent: string | null;
  /** 没有 agent 行时为 null。 */
  state: AgentState | null;
  stateStartedAt: number | null;
  /** agent read 用；尚未报到时为 null。 */
  sessionId: string | null;
  /** CLI 上限 8000 字符；轮次进行中通常为 null。 */
  lastAssistantMessage: string | null;
  tool: { name: string; input: string | null } | null;
}

export interface WorkspaceSummary {
  /** worktreeId，形如 <repoId>::<path>。 */
  id: string;
  name: string;
  projectName: string;
  repoId: string;
  /** /shell 的 cwd。 */
  directory: string;
  status: string;
  terminalCount: number;
  agents: TerminalSummary[];
  /** Orca 托管的 Chat 会话；数据来自 CLI 快照。 */
  chats: ChatSummary[];
}

export type SendResult =
  | { ok: true }
  /**
   * 确定没有送达：CLI 明确拒绝或请求没有发出。可以重试。
   * 只有 `prompt_blocked` 特殊：Orca 是先写文本、再在发 Enter 前检查的，所以被拒时文本可能已经
   * 进了输入框，只是没有提交（`terminal-agent-prompt.ts:125,167`）。它不开新轮次，但不保证输入框是空的。
   * `incompatible` 只有 Chat 会返回：运行时与本程序对不上（方法不存在、鉴权失败、指纹不匹配），
   * 不是 Orca 拒绝了这条内容；要到运行时换了才可能恢复。
   */
  | { ok: false; reason: "not_connected" | "not_found" | "prompt_blocked" | "rejected" | "incompatible"; detail?: string }
  /** 不能证明没有送达：超时、传输中断、输出无法解析、runtime_timeout。不得自动重发。 */
  | { ok: false; reason: "unknown"; detail?: string };

/** 键名白名单是信任边界：卡片 value 里的键名由 channel.ts 按这张表校验，不接受任意字节。 */
export const TERMINAL_KEYS = ["enter", "esc", "up", "down", "tab", "1", "2", "3", "4", "y", "n"] as const;
export type TerminalKey = (typeof TERMINAL_KEYS)[number];

export interface StatusChange { key: string; previous: TargetSummary | null; next: TargetSummary | null; worktreeId: string }

export interface TranscriptEntry { role: "user" | "assistant"; text: string; tools: string[] }

export interface StatusSnapshot {
  orca: { appVersion: string; runtimeState: string } | null; // orca-ide status --json
  orcaError: string | null;
  pollOk: boolean;
  lastPollAt: number | null;
  truncated: boolean;
  host: HostStatus;            // 沿用现有类型
  processRssBytes: number;
}

// ───────── Chat（Orca 托管的结构化会话）─────────
// 终端之外的第二形态：走 `orcad` Unix socket 的 `agentSession.*` RPC，只用 CLI 启动。

/** 可用性探测（`agentSession.agents`）的结果。 */
export type ChatAvailability = "available" | "unreachable" | "incompatible";

/** Chat 接口不可用时，写操作（发消息、审批、提问、取消、关闭）的固定回复。 */
export const CHAT_UNAVAILABLE_TEXT: Record<Exclude<ChatAvailability, "available">, string> = {
  unreachable: "暂时连不上 Orca 的 Chat 接口，请稍后再试",
  incompatible: "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作",
};

/**
 * 一个回合视图里的根条目（去掉带 agentId 的子 agent 条目），同一 itemId 只留最高 revision。
 * 回合开始前为空。工具的 input 是原始 JSON 的字符串，读不到时为 null。
 */
export type ChatItem =
  | { itemId: string; kind: "user" | "assistant"; text: string }
  | { itemId: string; kind: "tool"; name: string; input: string | null; status: string | null };

export interface ChatTurnView {
  working: boolean;
  actionablePromptIds: string[];
  /** latestTurn.turn；/clear 后为 null。outcome（success / failure / cancellation / superseded）只在回合结束后有。 */
  turn: { turnId: string; state: string; outcome?: string } | null;
  /** 本回合（latestTurn）的条目，按出现顺序。 */
  items: ChatItem[];
}

export type ChatRequest =
  | { itemId: string; revision: number; kind: "approval"; toolName: string; description: string; detail: string;
      options: Array<{ id: string; label: string }> }
  | { itemId: string; revision: number; kind: "question";
      questions: Array<{ id: string; question: string; multiSelect: boolean; options: Array<{ id: string; label: string }> }> }
  /**
   * 等着处理、但本程序看不懂的请求：不认识的请求种类，或字段形状对不上。
   * 不能当作没有：上层发一张“无法显示，请到 Orca 处理”的卡，同一个 itemId 只发一次。
   */
  | { itemId: string; kind: "unreadable" };

export type ChatResult =
  | { ok: true }
  | { ok: false; reason: "not_connected" | "gone" | "stale" | "resolved" | "rejected" | "incompatible" | "unknown"; detail?: string };

/** 快照里一条 Chat 会话的摘要。 */
export interface ChatSummary {
  sessionId: string;
  worktreeId: string;
  agent: string | null;
  /** conversationName；没有就用 agentType。 */
  title: string;
  state: AgentState;
  stateStartedAt: number | null;
  lastAssistantMessage: string | null;
}

/** 绑定、队列、在途记录、状态事件共用的目标。 */
export type Target =
  | { kind: "terminal"; worktreeId: string; paneKey: string; handle: string }
  | { kind: "chat"; worktreeId: string; sessionId: string };

/** 队列、在途记录、状态事件、提醒去重的键：终端是 paneKey，Chat 是 `chat:<sessionId>`。 */
export function targetKey(target: Target): string {
  return target.kind === "terminal" ? target.paneKey : `chat:${target.sessionId}`;
}

/** 状态事件里的一行：终端行或 Chat 行。 */
export type TargetSummary = TerminalSummary | ChatSummary;

/** 区分状态事件里的两种行：终端行有 paneKey。 */
export function isTerminalSummary(summary: TargetSummary | null): summary is TerminalSummary {
  return summary !== null && "paneKey" in summary;
}

// ───────── Orca 端口 ─────────
// 只暴露本项目用到的操作。Orca 没有事件流：适配层轮询快照，把相邻两份的差异变成事件。

export interface OrcaPort {
  /** 跑第一次轮询（基线）并开始循环。第一次失败也照常返回，isReady() 为 false。 */
  start(): Promise<void>;
  isReady(): boolean;
  /** 最新快照，不触发 CLI 调用。 */
  listWorkspaces(): WorkspaceSummary[];
  truncated(): boolean;
  /** terminal list --worktree，与快照里的 agent 行按 paneKey 合并，包含普通 shell 终端。 */
  listTerminals(worktreeId: string): Promise<TerminalSummary[]>;
  /** 立即轮询一次后返回该终端；不存在返回 null。按键前的核对用它。 */
  getTerminalFresh(ref: TerminalRef): Promise<TerminalSummary | null>;
  /** terminal send --text=… --enter，不用 --interrupt。 */
  send(ref: TerminalRef, text: string): Promise<SendResult>;
  /** terminal send --text=<字节>，不带 --enter。 */
  sendKey(ref: TerminalRef, key: TerminalKey): Promise<SendResult>;
  /** terminal read --screen，返回尾部若干行。 */
  readScreen(handle: string, maxLines: number): Promise<string[]>;
  /** agent read <sessionId> --limit n，n 最多 100；读不到时抛错，调用方回退 readScreen。 */
  readTranscript(sessionId: string, limit: number): Promise<TranscriptEntry[]>;

  // ---- Chat 形态 ----
  /** 用 `agentSession.agents`（无参、只读）探测 Chat 接口是否可用。每次调用都真连一次。 */
  chatAvailability(): Promise<ChatAvailability>;
  /** 缓存的可用性：适配层每个成功轮询周期按需探测一次；同步读取。 */
  chatAvailabilityCached(): ChatAvailability;
  /** history tail，limit 200，按上面的规则投影；会话不存在（recordMissing）时返回 null，其他失败抛错。 */
  readChatTurn(sessionId: string): Promise<ChatTurnView | null>;
  /** 往前翻一页；before 是上一次返回的 olderCursor。 */
  readChatHistory(sessionId: string, before: string | null, limit: number): Promise<{ items: ChatItem[]; olderCursor: string | null }>;
  /** currentRequests 完整读取（分片拼接、restart 重读，最多重读 3 次）。 */
  pendingChatRequests(sessionId: string): Promise<ChatRequest[]>;
  sendChat(sessionId: string, text: string): Promise<SendResult>;
  cancelChat(sessionId: string, turnId: string): Promise<ChatResult & { cancelled?: boolean }>;
  respondApproval(sessionId: string, itemId: string, revision: number, optionId: string): Promise<ChatResult>;
  respondQuestion(sessionId: string, itemId: string, revision: number, questionId: string, optionId: string): Promise<ChatResult>;
  /** agent launch --agent=<id> --surface=chat --worktree=id:<id>。 */
  launchChat(worktreeId: string, agent: string):
    Promise<{ ok: true; target: { kind: "chat"; worktreeId: string; sessionId: string } } | { ok: false; reason: "unsupported" | "failed"; detail: string }>;
  closeChat(sessionId: string): Promise<ChatResult>;

  onChange(handler: (change: StatusChange) => void): () => void;
  /**
   * 每个**成功的**轮询周期调用一次，先于这个周期的变化事件（失败的轮询不调用：
   * 回复卡读画面、等最终正文的回填、以及中断之后的核对都按它计数，把失败的轮询算进去会提前收尾）。
   */
  onPoll(handler: () => void): () => void;
  listInstalledAgents(): Promise<Array<{ id: string; name: string }>>;
  createTerminal(worktreeId: string): Promise<TerminalRef>;
  /** agent launch --agent=<id> --surface terminal --worktree=id:<id>。 */
  launchAgent(worktreeId: string, agent: string): Promise<TerminalRef>;
  closeTerminal(handle: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "still_running" | "failed"; detail: string }>;
  /** worktree create --repo=id:<repoId> --name=<name> --no-parent。 */
  createWorkspace(repoId: string, name: string): Promise<{ ok: true; worktreeId: string } | { ok: false; detail: string }>;
  readStatus(): Promise<StatusSnapshot>;
  close(): Promise<void>;
}

// ───────── 绑定与轮次 ─────────

export interface BindingScope {
  readonly generation: number;
  readonly target: Target;
  readonly chatId: string;
}

/** 回复卡的阶段。前三个表示轮次还在进行中。 */
export const PHASE = {
  WORKING: "处理中",
  TOOL: "正在使用工具",
  WAITING: "等待处理",
  DONE: "已完成",
  /** Chat 回合没跑完就结束了，已有的正文照常显示：outcome 为 cancellation（或 state 为 interrupted）、failure。 */
  CANCELLED: "已取消",
  FAILED: "失败",
  /** agent 行消失，这一轮不会再有结果。 */
  ENDED: "已结束",
} as const;

export interface ReplyView {
  title: string;
  phase: string;
  reason?: string;
  updatedAt: number;
  /** 轮次开始的时间；进行中显示已用时间。 */
  startedAt: number | null;
  /** 结束后的最终正文；进行中为空，画面另走 screen。 */
  text: string;
  incomplete: boolean;
  /** 快照里的当前工具。 */
  tool: { name: string; input: string | null } | null;
  /** Chat 回复卡：本回合最近几个工具调用的名称与状态。 */
  tools?: Array<{ name: string; status: string | null }>;
  /** Chat 回合进行中时“取消”按钮的短 token；终端回复卡没有。 */
  cancelToken?: string;
  /** 终端画面尾部；还没读过画面时为 null。 */
  screen: string[] | null;
}

/**
 * 绑定终端的忙闲与回复卡。Orca 没有 turnId，轮次何时开始、何时结束、
 * 最终正文是什么，规则都在实现里；session 和 notifications 只问它。
 */
export interface LiveReplies {
  /**
   * 开始（或停止）跟进一个绑定。initial 是绑定前已经读到的完整回合视图（只有 Chat 绑定、且核对过才有）：
   * 交给它当基线，第一次轮询之前就按它判断忙闲；没有它时 Chat 的忙闲是“未知”，未知按忙处理。
   */
  bind(scope: BindingScope | null, initial?: { view: ChatTurnView }): void;
  /** 终端有 agent，且正在 working，或本进程刚发出、快照还没观察到。waiting、blocked 不算忙。 */
  isBusy(scope: BindingScope | null): boolean;
  /**
   * 绑定的 Chat 忙闲还未知（绑定后第一次 readChatTurn 返回之前）：未知按忙处理，
   * 所有处置方式的消息都进队列、不推进队列、不打断。
   */
  chatStateUnknown(scope: BindingScope | null): boolean;
  /** 调用 CLI 发送**之前**登记这条消息：orca.send 返回前会先轮询一次，回来再登记就晚了。 */
  markSent(scope: BindingScope): void;
  /** 撤销 markSent：这次发送确定没送达（含 prompt_blocked），不会开新轮次。unknown 不撤销。 */
  unmarkSent(scope: BindingScope): void;
  /** 绑定目标的那一行变了；next 为 null 表示行消失。别的目标的变化被忽略。Chat 绑定不看快照行。 */
  apply(change: StatusChange): void;
  /** 每个轮询周期一次：读画面，推进最终正文的等待。 */
  poll(): Promise<void>;
  /** 需要处理卡上刚收到一次点击：给那张卡的按钮换一组 value。 */
  rotateKeys(scope: BindingScope): void;
  /**
   * 按下键之后重新读终端画面，用新的 seq 和新画面更新需要处理卡；返回的 Promise 在写完卡之后
   * （或超时/过期/被换掉时）完成。session 在卡片回调里 await 它。
   */
  refreshAttention(scope: BindingScope): Promise<void>;
  /** 绑定的 Chat 当前回合的 turnId；没有进行中的回合时 null。忙时 interrupt 用它。 */
  chatTurnId(scope: BindingScope | null): string | null;
  /** Chat 审批/提问卡上的一个按钮：校验 token、复检绑定、写回，返回给用户的 toast。 */
  respondChatRequest(scope: BindingScope, token: string): Promise<CardResponse>;
  /** Chat 回复卡上的“取消”按钮。 */
  respondChatCancel(scope: BindingScope, token: string): Promise<CardResponse>;
  close(): void;
}

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  /** 这条消息里调用的工具名。 */
  tools: string[];
}

export interface Binding {
  chatId: string;
  openId: string;
  target: Target | null;
  /** 每次成功切换 +1，用于并发检查。 */
  bindingRevision: number;
  pickerMessageId: string | null;
  /** 每次发出新的选择卡 +1；旧版本卡片的点击一律拒绝。 */
  pickerRevision: number;
  /** 选择卡当前停在哪一层：null = workspace 列表，否则是展开中的 workspace。刷新时留在原层。 */
  pickerWorkspaceId: string | null;
}

/** claimed: 已占位未发送；accepted: Orca 已受理；rejected: Orca 明确拒绝；unknown: 结果不确定，禁止自动重发。 */
export type DeliveryState = "claimed" | "accepted" | "rejected" | "unknown";

export interface NotifiedMarker {
  /** `${paneKey}:${state}:${stateStartedAt}` */
  key: string;
  at: number;
}

/** 去重记录的容量上限；内存与落盘用同一个值，避免只在写文件时裁剪。 */
export const RECORD_LIMIT = 500;

/** 持久化的全部内容。不得包含 transcript、终端画面、密码、App Secret。 */
export interface PersistedState {
  version: 3;
  binding: Binding | null;
  /** messageId → 投递状态；有上限，超出时丢弃最旧的。 */
  deliveries: Record<string, { state: DeliveryState; at: number }>;
  /** 已发送过通知的幂等键；有上限。 */
  notified: NotifiedMarker[];
  /**
   * 排队等本轮结束后再发的消息，按终端的 paneKey 分组、先进先出。
   * Orca 没有“队列”这个概念，所以队列由本进程管理并持久化。
   */
  queue: Record<string, QueuedMessage[]>;
  /**
   * 已经从队首取出、正在发送、结果还没落盘的那一条，按 paneKey 分组。
   * 发送前先把它移出 queue 并落盘：进程在这里退出，重启后才不会把同一条再发一遍。
   */
  inFlight: Record<string, QueuedMessage>;
  /**
   * 终端忙时新消息怎么处理。steer：直接发送；interrupt：先发 Esc 再发；
   * queue：等本轮结束后再发。持久化，重启后保持用户的选择。
   */
  sendBehavior: SendBehavior;
  /** 后台 shell 任务，最新在后。进程与本进程解耦，记录持久化，重启后继续跟进。 */
  shellJobs: ShellJob[];
  /** 等待二次确认的命令；同一时刻最多一条。 */
  shellPending: PendingShellCommand | null;
}

/**
 * 一条后台 shell 任务。命令一旦启动就与本进程解耦：日志和退出码都写在文件里，
 * 所以重启后仍能判定它是死是活、并补发结果。
 */
export interface ShellJob {
  id: string;
  command: string;
  /** 实际工作目录。命令可以自己 cd 到别处。 */
  cwd: string;
  /** 发起它的聊天，结果回到这里。 */
  chatId: string;
  startedAt: number;
  /** null 表示还没结束。 */
  endedAt: number | null;
  /** 退出码；进程被杀或没写出退出码时为 null。 */
  exitCode: number | null;
  /** 进程 pid。detached 启动，用进程组 id 判断存活。 */
  pid: number | null;
  logPath: string;
  /** 结果是否已经推送过，避免重启后重复通知。 */
  notified: boolean;
}

/** 命中危险模式后暂存，等用户点确认。 */
export interface PendingShellCommand {
  id: string;
  command: string;
  cwd: string;
  chatId: string;
  /** 命中的风险标签，展示在确认卡上。 */
  risk: string;
  at: number;
}

/** 最多保留多少条 shell 任务记录。 */
export const SHELL_JOB_LIMIT = 20;

/**
 * 执行宿主机命令的端口。故意不放进 OrcaPort：这条路径与 Orca 无关，
 * 是本进程自己开进程，混在一起会让「端口只暴露 Orca 操作」这条约束失效。
 */
export interface ShellPort {
  /** 启动一条后台命令，立刻返回任务记录。 */
  start(input: { id: string; command: string; cwd: string; chatId: string }): Promise<ShellJob>;
  /** 补全任务的终态：读退出码文件，或判断进程已消失。已结束则原样返回。 */
  poll(job: ShellJob): Promise<ShellJob>;
  /** 日志尾部；超出 maxChars 时从尾部截断并注明。 */
  readTail(job: ShellJob, maxChars: number): Promise<string>;
  /** 结束整个进程组。 */
  kill(job: ShellJob): Promise<void>;
}

/** 命令与宿主机交互的方式。 */
export interface ShellConfig {
  /** 用哪个 shell 跑 -c。默认取本进程环境里的 $SHELL。 */
  shell: string;
  /** 日志与退出码文件的目录。 */
  jobsDir: string;
}

/** 终端忙时新消息的处置方式。interrupt 是否真的打断当前轮次取决于 CLI。 */
export type SendBehavior = "steer" | "interrupt" | "queue";

/** 一条排队中的消息。真正发出时是普通发送：那时轮次已经结束。 */
export interface QueuedMessage {
  id: string;
  text: string;
  /** 入队时间，用于展示与排序。 */
  at: number;
}

/** 每个终端的队列长度上限：排太多说明用错了地方，早报错比默默堆积好。 */
export const QUEUE_LIMIT_PER_TERMINAL = 20;

export function emptyState(): PersistedState {
  return {
    version: 3,
    binding: null,
    deliveries: {},
    notified: [],
    queue: {},
    inFlight: {},
    sendBehavior: "queue",
    shellJobs: [],
    shellPending: null,
  };
}

export interface Store {
  /** 文件不存在 → emptyState()。文件损坏 → 抛 StoreCorruptError，不得静默覆盖。 */
  load(): Promise<PersistedState>;
  /** 临时文件写入 + rename，原子。 */
  save(state: PersistedState): Promise<void>;
}

export class StoreCorruptError extends Error {
  constructor(
    readonly path: string,
    cause?: unknown,
  ) {
    super(`state file is corrupt: ${path}`, { cause });
    this.name = "StoreCorruptError";
  }
}

/** 宿主机状态：本进程与 orcad 同机，直接读本机即可。 */
export interface HostStatus {
  hostname: string;
  platform: string;
  cpuCount: number;
  loadAvg: [number, number, number];
  totalMemBytes: number;
  freeMemBytes: number;
  uptimeSec: number;
}

// ───────── 飞书端口 ─────────
// 只表达本项目需要的发送与更新，不做通用 Channel Adapter。

export type FeishuCard = Record<string, unknown>;

export interface FeishuPort {
  sendText(chatId: string, text: string): Promise<void>;
  /** 返回新卡片的 messageId，供 pickerMessageId 使用。 */
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
}

// ───────── 卡片构造器（cards.ts 实现；session.ts / notifications.ts 注入使用，测试用 fake）─────────
// 所有按钮 value 只带指示性字段（action / paneKey / worktreeId / stateStartedAt / revision），服务端必须重新校验。

export interface CardBuilders {
  reply(input: ReplyView): FeishuCard;
  help(input: { commands: boolean }): FeishuCard;
  /** 对话记录的摘录；读不到对话记录时 screen 是终端画面尾部。 */
  history(input: { terminal: TerminalSummary; workspace: WorkspaceSummary | null; messages: HistoryMessage[]; hasOlder: boolean; screen: string[] | null }): FeishuCard;
  /** Chat 的历史摘录。via 为 cli 表示 Chat 接口不可用、内容来自 CLI 读到的最近 100 条。 */
  chatHistory(input: { chat: ChatSummary; workspace: WorkspaceSummary | null; messages: HistoryMessage[]; hasOlder: boolean; via: "rpc" | "cli" }): FeishuCard;
  /** 一屏状态：Orca、宿主机、全部 workspace 与 agent。不改变绑定。 */
  overview(input: {
    workspaces: WorkspaceSummary[];
    currentPaneKey: string | null;
    currentChatSessionId?: string | null;
    boundWorktreeId: string | null;
    boundChatId: string | null;
    /** Chat 接口（RPC）的可用性。 */
    chatAvailability: ChatAvailability;
    status: StatusSnapshot;
  }): FeishuCard;
  /** shell 任务的输出。结果本身是卡片，不是一段裸文本。 */
  shellResult(input: { job: ShellJob; output: string }): FeishuCard;
  /** 危险命令的二次确认：把完整命令和风险一起摆出来。 */
  shellConfirm(input: { pending: PendingShellCommand; connected: boolean }): FeishuCard;
  /** 第一层：选 workspace。 */
  workspacePicker(input: {
    workspaces: WorkspaceSummary[];
    page: number;
    pickerRevision: number;
    currentWorktreeId: string | null;
    connected: boolean;
    truncated: boolean;
  }): FeishuCard;
  /** 第二层：某个 workspace 下的终端与 Chat，带“新开终端”“启动 agent”两个按钮。 */
  sessionPicker(input: {
    workspace: WorkspaceSummary;
    terminals: TerminalSummary[];
    /** Chat 列在终端后面。 */
    chats?: ChatSummary[];
    pickerRevision: number;
    currentPaneKey: string | null;
    currentChatSessionId?: string | null;
    connected: boolean;
    truncated: boolean;
  }): FeishuCard;
  /** 点了“启动 agent”之后：在这个 workspace 里启动哪个 agent CLI。 */
  agentPicker(input: { workspace: WorkspaceSummary; agents: Array<{ id: string; name: string }>; pickerRevision: number }): FeishuCard;
  /** 选了 agent CLI 之后：以终端还是 Chat 启动。 */
  surfacePicker(input: { workspace: WorkspaceSummary; agent: string; pickerRevision: number }): FeishuCard;
  current(input: { terminal: TerminalSummary; workspace: WorkspaceSummary | null }): FeishuCard;
  /** Chat 的当前会话卡：agent、标题、状态、可用性。 */
  chatCurrent(input: { chat: ChatSummary; workspace: WorkspaceSummary | null; availability: ChatAvailability }): FeishuCard;
  /** 未绑定终端的短卡：轮次已结束，或者在等人操作，带“切到这个终端”按钮。 */
  terminalEvent(input: { workspace: Pick<WorkspaceSummary, "id" | "name">; terminal: TerminalSummary; ended: boolean }): FeishuCard;
  /** 未绑定 Chat 的短卡：轮次已结束，或者在等人处理，带“切到这个会话”按钮。 */
  chatEvent(input: { workspace: Pick<WorkspaceSummary, "id" | "name">; chat: ChatSummary; ended: boolean }): FeishuCard;
  /**
   * Chat 的审批卡：工具名、描述、detail（截断）；buttons 非空时给选项按钮（value 用短 token）。
   * note 非空时显示一句结论（已允许/已拒绝/已在别处处理等）且没有按钮。
   */
  chatApproval(input: {
    title: string; toolName: string; description: string; detail: string;
    buttons: Array<{ label: string; token: string }>;
    note: string | null;
  }): FeishuCard;
  /**
   * Chat 的提问卡：只有单个单选问题给按钮；hint 非空时只显示内容并提示去 Orca 回答。
   */
  chatQuestion(input: {
    title: string; question: string;
    buttons: Array<{ label: string; token: string }>;
    note: string | null;
    hint: string | null;
  }): FeishuCard;
  /**
   * Chat 有一个待处理请求本程序显示不了：没有按钮，只提示到 Orca 处理。
   * note 非空时表示这个请求已经不在了（已在别处处理），标题带“已过期”。
   */
  chatUnreadable(input: { title: string; note: string | null }): FeishuCard;
  /**
   * 需要处理卡：终端画面加按键按钮；expired 为 true 时去掉按钮。
   * seq 进到每个按钮的 value 里：SDK 按 value 的前 128 个字符去重，seq 不变的话同一个键在这张卡上只能按一次。
   */
  attention(input: { terminal: TerminalSummary; screen: string[]; expired: boolean; seq: number }): FeishuCard;
}

// ───────── 卡片动作（channel.ts 解析后交给 session.ts）─────────
// value 里的 paneKey / stateStartedAt / revision 只是待校验的指示，不是信任凭据。

export type CardAction =
  | { action: "navigate"; destination: "sessions" | "status" | "overview" | "history" | "help" | "commands" }
  | { action: "history_page"; latest: boolean }
  | { action: "select_workspace"; workspaceId: string; pickerRevision: number }
  | { action: "back_workspaces"; pickerRevision: number }
  | { action: "shell_confirm"; id: string }
  | { action: "shell_cancel"; id: string }
  | { action: "select_terminal"; worktreeId: string; paneKey: string; pickerRevision: number }
  | { action: "select_chat"; worktreeId: string; sessionId: string; pickerRevision: number }
  | { action: "refresh_agents"; pickerRevision: number }
  | { action: "page_agents"; page: number; pickerRevision: number }
  | { action: "send_key"; paneKey: string; stateStartedAt: number; key: TerminalKey }
  | { action: "new_terminal"; worktreeId: string; pickerRevision: number }
  | { action: "launch_agent"; worktreeId: string; pickerRevision: number }
  | { action: "pick_agent_kind"; worktreeId: string; agent: string; pickerRevision: number }
  | { action: "pick_surface"; surface: "terminal" | "chat"; worktreeId: string; agent: string; pickerRevision: number }
  | { action: "switch_terminal"; worktreeId: string; paneKey: string }
  | { action: "switch_chat"; worktreeId: string; sessionId: string }
  | { action: "chat_option"; t: string }
  | { action: "chat_cancel"; t: string };

/** channel 已完成鉴权、私聊及消息类型校验。 */
export interface IncomingText {
  messageId: string;
  chatId: string;
  text: string;
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  action: CardAction;
}

/** 卡片点击的同步响应：必须在 3 秒内由 channel.ts 返回，耗时工作放后台。 */
export type ToastType = "success" | "info" | "error" | "warning" | "loading";
// type 而非 interface：SDK 的 CardActionResponse 是 Record<string, unknown>，interface 没有索引签名，赋不过去。
export type CardResponse = { toast: { type: ToastType; content: string } };

// ───────── session 层对外接口（channel.ts / index.server.ts / notifications.ts 调用）─────────

export interface SessionController {
  /** 必须快速返回，不得等待 Agent turn。回复通过 FeishuPort 发出。 */
  handleText(msg: IncomingText): Promise<void>;
  /** 同步给出即时 toast；耗时处理自行放后台，完成后用 FeishuPort.updateCard 写回。 */
  handleCardAction(evt: IncomingCardAction): Promise<CardResponse>;
  liveReplies: LiveReplies;
  /**
   * 飞书连上之后调用：核对上次绑定的终端是否还在，开始跟进它，推进队列。
   * Orca 还没有一份成功的快照时什么都不做，下一次轮询再试；只真正执行一次。
   */
  startup(): Promise<void>;
  /**
   * 每个成功的轮询周期调用一次：绑定终端空闲（不忙、state 为 done）且队列非空时推进一次。
   * 切走再切回、核对失败、队首被拒之后，队列靠它自己继续走。
   */
  pumpQueue(): void;
  currentScope(): BindingScope | null;
  /** 绑定目标的 targetKey（终端是 paneKey，Chat 是 chat:<sessionId>），不看是否正在切换。通知用它判断一个目标是不是绑定的那个。 */
  boundTargetKey(): string | null;
  /** 绑定所在的聊天；所有者还没跟机器人说过话时为 null。未绑定终端的提醒发到这里。 */
  boundChatId(): string | null;
  /** 通知幂等记录。返回 true 表示首次（应当发送），false 表示已处理过。 */
  markNotified(key: string): Promise<boolean>;
  /** 停止接收新事务并等待在途写盘完成。 */
  close(): Promise<void>;
}

export interface FeishuChannel {
  port: FeishuPort;
  /** 注册 message / cardAction 监听并 connect()。session 就绪后才会被调用。 */
  start(session: SessionController): Promise<void>;
  /** 注销监听并 disconnect()。必须幂等，重复调用不报错。 */
  stop(): Promise<void>;
}

export interface SessionDeps {
  ownerOpenId: string;
  store: Store;
  orca: OrcaPort;
  feishu: FeishuPort;
  cards: CardBuilders;
  /** 执行宿主机命令。与 Orca 无关，所以单独注入。 */
  shell: ShellPort;
  /** 未绑定终端或拿不到目录时的默认工作目录。 */
  defaultCwd: string;
  /** 后台任务的结果轮询周期，默认 2 秒。测试用它把等待压到毫秒级。 */
  shellPollMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface NotificationDeps {
  /** session 尚未就绪时返回 null，此时事件直接忽略。 */
  session: () => SessionController | null;
  feishu: FeishuPort;
  cards: CardBuilders;
}

// ───────── 配置（index.server.ts 读取后注入）─────────

export interface BridgeConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  /** 省略时为国内 Feishu；"lark" 为国际版；其余按完整 URL 处理。 */
  feishuDomain?: string;
  ownerOpenId: string;
  /** orca-ide CLI 的路径。 */
  orcaCli: string;
  /** Orca 运行时元数据目录（含 orca-runtime.json）；省略时适配层按 ORCA_USER_DATA_PATH、再按 ~/.orca。 */
  orcaUserDataPath?: string;
  stateFile: string;
}
