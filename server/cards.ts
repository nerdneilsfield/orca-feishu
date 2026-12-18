import { randomUUID } from "node:crypto";
import { excerpt } from "./history.js";
import { PHASE, TERMINAL_KEYS } from "./contracts.js";
import type {
  AgentState,
  CardAction,
  CardBuilders,
  ChatAvailability,
  ChatSummary,
  FeishuCard,
  HistoryMessage,
  PendingShellCommand,
  ReplyView,
  StatusSnapshot,
  TerminalKey,
  TerminalSummary,
  WorkspaceSummary,
} from "./contracts.js";

// 飞书 Card JSON Schema 2.0 卡片构造器。
// 只做展示（排序、分页、按钮 value 装配）；一切语义校验由 session 层完成。
// CardKit 真机渲染未验证，见最终报告。

const SCHEMA = "2.0";
const PAGE_SIZE = 5;
/** 总览里的标题上限：一行同时要有状态、agent 和 workspace。 */
const OVERVIEW_TITLE_LIMIT = 28;
/** Chat 审批卡里 detail 的展示上限；Orca 自己已经截到 4000 字符。 */
const CHAT_DETAIL_LIMIT = 2000;

const STATE_TEXT: Record<AgentState, string> = {
  working: "运行中",
  waiting: "⚠️ 等待处理",
  blocked: "⚠️ 等待处理",
  done: "空闲",
};

const needsUser = (state: AgentState | null): boolean => state === "waiting" || state === "blocked";

/** 需要处理卡上的按键，按这个顺序排成每行两个。Esc 最可能误触，单独放最后一行。 */
const KEYPAD: TerminalKey[] = ["1", "2", "3", "4", "up", "down", "tab", "enter", "y", "n", "esc"];

/** 轮次还在进行中的阶段；已完成显示最终正文；已结束什么都不显示。 */
const IN_PROGRESS = new Set<string>([PHASE.WORKING, PHASE.TOOL, PHASE.WAITING]);

/** 回复卡标题配色只表达「要不要你动手」，其余保持中性；失败用红色。 */
const PHASE_TEMPLATE: Record<string, string> = {
  [PHASE.WORKING]: "blue",
  [PHASE.TOOL]: "blue",
  [PHASE.WAITING]: "orange",
  [PHASE.DONE]: "green",
  [PHASE.CANCELLED]: "grey",
  [PHASE.FAILED]: "red",
  [PHASE.ENDED]: "grey",
};

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function button(
  content: string,
  value: Record<string, unknown>,
  type = "default",
): Record<string, unknown> {
  // Card JSON 2.0 回传按钮值的位置是 behaviors，不是 1.0 的顶层 value。
  // 顶层 value 不会出现在 card.action.trigger 里，按钮点了等于没带动作。
  return {
    tag: "button",
    text: { tag: "plain_text", content },
    type,
    width: "fill",
    // SDK 只取序列化值前 128 字符参与去重，长 ID 前必须先放 revision。
    behaviors: [{ type: "callback", value: { revision: randomUUID(), ...value } }],
  };
}

function actionRows(buttons: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      columns: buttons.slice(i, i + 2).map(btn => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [btn],
      })),
    });
  }
  return rows;
}

type NavigationDestination = Extract<CardAction, { action: "navigate" }>["destination"];

function link(label: string, destination: NavigationDestination, primary = false) {
  return button(label, { action: "navigate", destination }, primary ? "primary" : "default");
}

function panel(title: string, content: string) {
  return {
    tag: "collapsible_panel", expanded: false,
    header: { title: { tag: "plain_text", content: title } },
    elements: [md(content)],
  };
}

function output(text: string, live: boolean) {
  if (text.length <= 1600) return [md(text)];
  const split = live ? text.length - 1200 : 1200;
  const newline = text.indexOf("\n", split);
  const at = newline >= split && newline < split + 300 ? newline + 1
    : split + (/[\uDC00-\uDFFF]/.test(text[split]!) ? 1 : 0);
  // 代码围栏要在同一 Markdown 块内闭合。
  if (text.slice(0, at).split("```").length % 2 === 0) return [md(text)];
  return live
    ? [panel("展开前文", text.slice(0, at)), md(text.slice(at))]
    : [md(text.slice(0, at)), panel("展开剩余回答", text.slice(at))];
}

/** 本地导航行。不挂当前卡自己的入口：点了只会再发一张同样的卡。命令说明卡以「帮助」返回。 */
function navigation(current: NavigationDestination): Array<Record<string, unknown>> {
  const entries: Array<[string, NavigationDestination]> = [
    ["选择终端", "sessions"],
    ["总览", "overview"],
    ["状态", "status"],
    ["历史", "history"],
    ["返回帮助", "help"],
  ];
  return actionRows(
    entries
      .filter(([, destination]) => destination !== current || current === "status" || current === "overview")
      .map(([label, destination]) => link(destination === current ? "刷新" : label, destination, destination === current)),
  );
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

const TITLE_LIMIT = 60;

export function displayTitle(raw: string | null | undefined, fallback: string, limit = TITLE_LIMIT): string {
  const text = oneLine(raw ?? "");
  if (!text) return fallback;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} 小时`;
  return `${Math.floor(sec / 86_400)} 天`;
}

/** 活动时间读相对值：判断「新不新」时不需要换算日期。 */
function formatRelative(ts: number, now: number): string {
  if (ts <= 0) return "—";
  const diff = Math.max(0, now - ts);
  if (diff < 10_000) return "刚刚";
  if (diff < 60_000) return `${Math.floor(diff / 1_000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function splitRow(content: Record<string, unknown>, action: Record<string, unknown>): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      { tag: "column", width: "weighted", weight: 4, elements: [content] },
      { tag: "column", width: "weighted", weight: 1, elements: [action] },
    ],
  };
}

/** 终端画面放进代码块：去掉行尾空白和末尾的空行。 */
function screenBlock(screen: string[], empty: string): Record<string, unknown> {
  const lines = screen.map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length === 0 ? md(empty) : md(`\`\`\`\n${lines.join("\n")}\n\`\`\``);
}

/** 一行里 agent 种类加状态；句柄还没签发、或者 agent 还没报到的终端只能看，不能发。 */
function terminalMeta(terminal: TerminalSummary): string {
  if (terminal.handle === null || (terminal.agent !== null && terminal.state === null)) {
    return `${oneLine(terminal.agent ?? "agent")} · 启动中`;
  }
  const state = terminal.state === null ? "普通终端" : STATE_TEXT[terminal.state];
  return `${oneLine(terminal.agent ?? "shell")} · ${state}`;
}

function terminalLine(terminal: TerminalSummary): string {
  return `**${displayTitle(terminal.title, terminal.agent ?? "终端", OVERVIEW_TITLE_LIMIT)}**\n${terminalMeta(terminal)}`;
}

const CHAT_AVAIL: Record<ChatAvailability, string> = {
  available: "Chat 接口可用",
  unreachable: "⚠️ 暂时连不上 Orca 的 Chat 接口",
  incompatible: "⚠️ 当前 Orca 版本的 Chat 接口与本程序不兼容",
};

function chatLine(chat: ChatSummary): string {
  return `**${displayTitle(chat.title, chat.agent ?? "Chat", OVERVIEW_TITLE_LIMIT)}**\n${oneLine(chat.agent ?? "agent")} · ${STATE_TEXT[chat.state]} · Chat`;
}

/** 历史里的每条消息一块：角色、工具名、正文。 */
function messageElements(messages: HistoryMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const who = message.role === "user" ? "用户" : "助手";
    const tools = message.tools.length > 0 ? ` · 工具：${message.tools.map(oneLine).join("、")}` : "";
    return md(`**${who}**${tools}\n${message.text}`);
  });
}

/** 总览里的一行 agent：标题、种类、状态，必要时带上所属 workspace。 */
function agentLine(workspace: WorkspaceSummary, agent: TerminalSummary, currentPaneKey: string | null, withWorkspace: boolean): string {
  const marks = [
    oneLine(agent.agent ?? "agent"),
    STATE_TEXT[agent.state ?? "done"],
    agent.paneKey === currentPaneKey ? "**当前**" : null,
    withWorkspace ? oneLine(workspace.name) : null,
  ].filter(Boolean).join(" · ");
  return `**${displayTitle(agent.title, agent.agent ?? "agent", OVERVIEW_TITLE_LIMIT)}** · ${marks}`;
}

export function createCardBuilders(now: () => number = Date.now): CardBuilders {
  return {
    reply(input) {
      const busy = IN_PROGRESS.has(input.phase);
      const elements: Array<Record<string, unknown>> = [
        // 身份行在前、正文在后：手机上一眼就知道这是哪个终端的哪一轮。
        md(`**${displayTitle(input.title, "当前终端")}**`),
      ];
      if (input.reason) elements.push(md(`原因：${input.reason}`));
      if (busy) {
        // 进行中没有可靠的正文：对话记录里最新的一条可能属于上一轮。给当前工具和画面。
        if (input.text) elements.push(...output(input.text, true));
        if (input.tools && input.tools.length > 0) {
          elements.push(panel(`工具详情 · ${input.tools.length} 项`, `工具：${input.tools.map((tool) => tool.status ? `${oneLine(tool.name)}（${oneLine(tool.status)}）` : oneLine(tool.name)).join("、")}`));
        } else if (input.tool) {
          const inputText = input.tool.input ? ` · ${oneLine(input.tool.input).slice(0, 200)}` : "";
          elements.push(panel(`工具：${oneLine(input.tool.name)}`, `工具：${oneLine(input.tool.name)}${inputText}`));
        }
        if (input.screen !== null) elements.push(screenBlock(input.screen, "等待画面…"));
        else if (input.tools !== undefined) { if (!input.text) elements.push(md("等待助手输出…")); }
        else elements.push(md("等待画面…"));
        if (input.startedAt !== null) elements.push(md(`已用时间：${formatDuration(Math.max(0, now() - input.startedAt))}`));
        if (input.cancelToken) elements.push(...actionRows([button("取消", { action: "chat_cancel", t: input.cancelToken })]));
        if (input.live !== undefined) {
          const at = input.updatedAt;
          if (!input.live) elements.push(md("手动刷新：点“刷新”更新画面，本轮结束时自动更新。"));
          elements.push(...actionRows([
            button("刷新", { action: "reply_refresh", at }, "primary"),
            button(input.live ? "改为手动刷新" : "改为实时刷新", { action: "reply_live", live: !input.live, at }),
          ]));
        }
      } else if (input.phase !== PHASE.ENDED) {
        elements.push(...output(input.text || "暂无助手内容", false));
        if (input.incomplete) elements.push(md("回答不完整（只有终端画面的尾部），请到 Orca 查看完整内容。"));
      }
      // 时间放到末尾：它不决定用户下一步做什么，不该占第一屏。
      elements.push(md(`最近更新：${formatRelative(input.updatedAt, now())}`));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: `Orca · ${input.phase}` },
          template: PHASE_TEMPLATE[input.phase] ?? "grey",
        },
        body: { elements },
      };
    },
    help({ commands, detail }) {
      if (detail) return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: `Orca · ${detail.title}` }, template: "grey" },
        body: { elements: [md(detail.text), ...actionRows([link("刷新", detail.destination), link("返回帮助", "help")])] },
      };
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: commands ? "Orca · 命令说明" : "Orca · 帮助" }, template: "grey" },
        body: { elements: [
          // 一个块里写成列表：每个命令单独成块会在段落间拉出多余间距。
          ...(commands ? [md([
            "`/help` 打开帮助",
            "`/sessions` 选择终端",
            "`/close` 关闭当前终端",
            "`/new <名字>` 在当前项目下新建 workspace",
            "`/overview` 查看 Orca 与宿主机状态",
            "`/status` 查看当前终端",
            "`/behavior` 查看或切换忙时处置方式",
            "`/queue` 查看排队中的消息",
            "`/shell` 在宿主机上跑命令",
            "`/history` 最近历史",
            "`/history more` 更早历史",
          ].join("\n"))] : []),
          ...(commands ? navigation("commands") : [
            md("**工作区与会话** · 绑定后，普通文字会发送到当前终端或 Chat。"),
            ...actionRows([link("选择终端 / Chat", "sessions", true), link("当前状态", "status")]),
            md("**消息与任务**"),
            ...actionRows([link("最近历史", "history"), link("消息队列", "queue"),
              link("忙时处理", "behavior"), link("主机总览", "overview")]),
            ...actionRows([link("命令说明", "commands")]),
          ]),
        ] },
      };
    },
    history({ terminal, workspace, messages, hasOlder, screen }) {
      const where = workspace ? ` · ${oneLine(workspace.name)}` : "";
      const elements: Array<Record<string, unknown>> = [md(`**${displayTitle(terminal.title, "当前终端")}**\n${terminalMeta(terminal)}${where}`)];
      if (screen !== null) {
        elements.push(md("读不到对话记录，下面是终端画面的尾部。"));
        elements.push(screenBlock(screen, "（没有画面内容）"));
      }
      elements.push(...messageElements(messages));
      if (screen === null && !messages.length) elements.push(md("最近的对话记录里没有用户或助手消息。"));
      const value = { action: "history_page" };
      // 「更早」是主操作，放在第一个；没有更早时只留「回到最新」。画面没有可翻的，就不放按钮。
      if (screen === null) {
        elements.push(...actionRows([
          ...(hasOlder ? [button("更早", { latest: false, ...value }, "primary")] : []),
          button("回到最新", { latest: true, ...value }),
        ]));
      }
      elements.push(...navigation("history"));
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "Orca · 终端历史（摘录）" }, template: "grey" },
        body: { elements },
      };
    },
    chatHistory({ chat, workspace, messages, hasOlder, via }) {
      const where = workspace ? ` · ${oneLine(workspace.name)}` : "";
      const elements: Array<Record<string, unknown>> = [md(`**${displayTitle(chat.title, "Chat")}**\n${oneLine(chat.agent ?? "agent")} · ${STATE_TEXT[chat.state]} · Chat${where}`)];
      if (via === "cli") elements.push(md("Chat 接口不可用，以下是 CLI 读到的最近 100 条。"));
      elements.push(...messageElements(messages));
      if (!messages.length) elements.push(md("最近的对话记录里没有用户或助手消息。"));
      const value = { action: "history_page" };
      if (hasOlder) elements.push(...actionRows([button("更早", { latest: false, ...value }, "primary")]));
      elements.push(...actionRows([button("回到最新", { latest: true, ...value })]));
      elements.push(...navigation("history"));
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "Orca · Chat 历史（摘录）" }, template: "grey" },
        body: { elements },
      };
    },
    overview({ workspaces, currentPaneKey, currentChatSessionId, chatAvailability, boundWorktreeId, boundChatId, status }) {
      const { orca, orcaError, host, pollOk, lastPollAt, truncated, processRssBytes } = status;
      const currentChatId = currentChatSessionId ?? null;
      const elements: Array<Record<string, unknown>> = [];

      // ── Orca ──
      elements.push(md("**Orca**"));
      if (orca === null) {
        elements.push(md(`⚠️ 读不到状态：${oneLine(orcaError ?? "未知原因")}`));
      } else {
        elements.push(md(`${oneLine(orca.appVersion)} · 运行时 ${oneLine(orca.runtimeState)}`));
      }
      elements.push(md(pollOk
        ? `状态轮询：正常（${lastPollAt === null ? "—" : formatRelative(lastPollAt, now())}）`
        : "状态轮询：⚠️ 失败，下面的状态可能已过期，消息发不出去"));
      elements.push(md(`Chat 接口：${chatAvailability === "available" ? "可用" : CHAT_AVAIL[chatAvailability]}`));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));

      // ── 宿主 ──
      elements.push(md("**宿主机**"));
      const memUsed = host.totalMemBytes - host.freeMemBytes;
      const memPct = host.totalMemBytes > 0 ? Math.round((memUsed / host.totalMemBytes) * 100) : 0;
      elements.push(md([
        `${oneLine(host.hostname)} · ${oneLine(host.platform)} · ${host.cpuCount} 核`,
        `负载：${host.loadAvg.map((v) => v.toFixed(2)).join(" / ")}（1/5/15 分钟）`,
        `内存：${formatBytes(memUsed)} / ${formatBytes(host.totalMemBytes)}（${memPct}%）`,
        `开机：${formatDuration(host.uptimeSec * 1000)}`,
        `本进程内存：${formatBytes(processRssBytes)}`,
      ].join("\n")));

      // ── 终端 ──
      // 快照里只有 agent 行；普通 shell 终端要打开选择卡才看得到。
      const agents = workspaces.flatMap((w) => w.agents);
      const chats = workspaces.flatMap((w) => w.chats);
      const waiting = agents.filter((a) => needsUser(a.state));
      const running = agents.filter((a) => a.state === "working");
      elements.push(md("**终端**"));
      elements.push(md([
        `${agents.length} 个 agent`,
        chats.length > 0 ? `${chats.length} 个 Chat` : null,
        waiting.length > 0 ? `**${waiting.length} 个待你处理**` : null,
        running.length > 0 ? `${running.length} 个运行中` : null,
      ].filter(Boolean).join(" · ")));
      // 需要你动手的排在最前面，其余按 workspace 分组。
      for (const w of workspaces) {
        for (const a of w.agents) if (needsUser(a.state)) elements.push(md(agentLine(w, a, currentPaneKey, true)));
      }
      for (const w of workspaces) {
        const rest = w.agents.filter((a) => !needsUser(a.state));
        const meta = [oneLine(w.projectName), oneLine(w.status), w.id === boundWorktreeId ? "**当前**" : null].filter(Boolean).join(" · ");
        elements.push(md(`**${oneLine(w.name)}** · ${meta}`));
        for (const a of rest) elements.push(md(agentLine(w, a, currentPaneKey, false)));
        for (const c of w.chats) {
          const marks = [
            oneLine(c.agent ?? "agent"), STATE_TEXT[c.state], "Chat",
            c.sessionId === currentChatId ? "**当前**" : null,
          ].filter(Boolean).join(" · ");
          elements.push(md(`**${displayTitle(c.title, c.agent ?? "Chat", OVERVIEW_TITLE_LIMIT)}** · ${marks}`));
        }
      }
      if (workspaces.length === 0) elements.push(md("目前没有 workspace。"));
      else if (agents.length === 0 && chats.length === 0) elements.push(md("目前没有打开的 agent。"));
      if (boundChatId === null) elements.push(md("尚未绑定终端；选择终端后才能发消息。"));

      elements.push(...navigation("overview"));
      // 有问题才用醒目色：待处理、Orca 读不到、轮询失败都算。
      const degraded = orca === null || !pollOk;
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "Orca · 状态" },
          template: waiting.length > 0 || degraded ? "orange" : "grey",
        },
        body: { elements },
      };
    },
    shellResult(input) {
      const { job, output } = input;
      const running = job.endedAt === null;
      const failed = job.exitCode !== null && job.exitCode !== 0;
      // 配色只回答「成没成」：跑着是蓝，成功绿，非零退出红，没退出码是橙。
      const template = running ? "blue" : failed ? "red" : job.exitCode === null ? "orange" : "green";
      const state = running
        ? "运行中"
        : job.exitCode === null
          ? "已结束（没有退出码，可能被信号终止）"
          : `退出码 ${job.exitCode}`;
      const duration = formatDuration((job.endedAt ?? now()) - job.startedAt);
      const body = output.trim() === "" ? "（没有输出）" : output;
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: `Orca · shell #${job.id}` }, template },
        body: { elements: [
          md(`**${state}** · ${duration} · \`${oneLine(job.cwd)}\``),
          md(`\`\`\`\n${job.command}\n\`\`\``),
          md(`\`\`\`\n${body}\n\`\`\``),
          ...(running ? [] : [md(`完整日志：\`${job.logPath}\``)]),
        ] },
      };
    },

    shellConfirm(input) {
      const { pending, connected } = input;
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "Orca · 确认执行" }, template: "orange" },
        body: { elements: [
          md(`**${pending.risk}**\n命令不可恢复或影响面较大，确认后才会执行。`),
          md(`\`\`\`\n${pending.command}\n\`\`\``),
          md(`工作目录：\`${oneLine(pending.cwd)}\``),
          ...actionRows([
            button("执行", { action: "shell_confirm", id: pending.id }, "primary"),
            button("取消", { action: "shell_cancel", id: pending.id }),
          ]),
          ...(connected ? [] : [md("⚠️ Orca 未连接；shell 命令不经过 Orca，仍可执行。")]),
        ] },
      };
    },

    workspacePicker(input) {
      const { workspaces, page, pickerRevision, currentWorktreeId, connected, truncated } = input;
      const totalPages = Math.max(1, Math.ceil(workspaces.length / PAGE_SIZE));
      const safePage = Math.min(Math.max(0, page), totalPages - 1);
      const items = workspaces.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

      const elements: Array<Record<string, unknown>> = [];
      if (!connected) elements.push(md("⚠️ Orca 未连接，操作不可用"));
      else if (workspaces.length === 0) elements.push(md("目前没有 workspace。请先在 Orca 里创建。"));

      for (const w of items) {
        const running = [...w.agents, ...w.chats].filter((a) => a.state === "working").length;
        const pending = [...w.agents, ...w.chats].filter((a) => needsUser(a.state)).length;
        // “当前”按绑定的 workspace 判断：绑定普通 shell 终端时，它不在 agent 行里。
        const meta = [
          w.projectName || null,
          oneLine(w.status),
          `${w.terminalCount} 个终端`,
          w.chats.length > 0 ? `${w.chats.length} 个 Chat` : null,
          running > 0 ? `${running} 运行中` : null,
          pending > 0 ? `⚠️ ${pending} 待处理` : null,
          currentWorktreeId !== null && w.id === currentWorktreeId ? "**当前**" : null,
        ].filter(Boolean).join(" · ");
        elements.push(splitRow(
          md(`**${oneLine(w.name)}**\n${meta}`),
          button("展开", { action: "select_workspace", workspaceId: w.id, pickerRevision }, "primary"),
        ));
      }

      const pager: Array<Record<string, unknown>> = [];
      if (safePage > 0) pager.push(button("上一页", { action: "page_agents", page: safePage - 1, pickerRevision }));
      if (safePage < totalPages - 1) pager.push(button("下一页", { action: "page_agents", page: safePage + 1, pickerRevision }));
      pager.push(button("刷新", { action: "page_agents", page: safePage, pickerRevision }));
      if (totalPages > 1) elements.push(md(`第 ${safePage + 1}/${totalPages} 页`));
      if (pager.length > 0) elements.push(...actionRows(pager));
      elements.push(...navigation("sessions"));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));

      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "Orca · 选择 workspace" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    sessionPicker(input) {
      const { workspace, terminals, pickerRevision, currentPaneKey, connected, truncated } = input;
      const chats = input.chats ?? [];
      const currentChatSessionId = input.currentChatSessionId ?? null;
      const elements: Array<Record<string, unknown>> = [
        md(`**${oneLine(workspace.name)}**${workspace.projectName ? ` · ${oneLine(workspace.projectName)}` : ""}\n${terminals.length} 个终端${chats.length > 0 ? ` · ${chats.length} 个 Chat` : ""}`),
      ];
      if (terminals.length === 0 && chats.length === 0) {
        elements.push(md("这个 workspace 下还没有终端。"));
      }
      for (const t of terminals) {
        const isCurrent = t.paneKey === currentPaneKey;
        // paneKey 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮，同一个 workspace 里的终端靠 paneKey 才分得开。
        const action = isCurrent
          ? md("当前")
          : t.handle === null
            ? md("暂不可选")
            : button("切换", { action: "select_terminal", paneKey: t.paneKey, pickerRevision, worktreeId: workspace.id }, "primary");
        elements.push(splitRow(md(terminalLine(t)), action));
      }
      for (const c of chats) {
        const isCurrent = c.sessionId === currentChatSessionId;
        const action = isCurrent
          ? md("当前")
          : button("切换", { action: "select_chat", sessionId: c.sessionId, pickerRevision, worktreeId: workspace.id }, "primary");
        elements.push(splitRow(md(chatLine(c)), action));
      }
      elements.push(...actionRows([
        button("新开终端", { action: "new_terminal", worktreeId: workspace.id, pickerRevision }),
        button("启动 agent", { action: "launch_agent", worktreeId: workspace.id, pickerRevision }),
      ]));
      elements.push(...actionRows([
        button("返回 workspace", { action: "back_workspaces", pickerRevision }),
        button("刷新", { action: "refresh_agents", workspaceId: workspace.id, pickerRevision }),
      ]));
      elements.push(...navigation("sessions"));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "Orca · 选择终端" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    agentPicker({ workspace, agents, pickerRevision }) {
      const elements: Array<Record<string, unknown>> = [
        md(`在 **${oneLine(workspace.name)}** 里启动哪个 agent CLI？选定后再选用终端还是 Chat，新开的会话会自动成为当前绑定。`),
      ];
      if (agents.length === 0) elements.push(md("这个 Orca 上还没有登记 agent CLI。请先在 Orca 桌面端安装。"));
      for (const a of agents) {
        // agent 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮。
        elements.push(splitRow(
          md(`**${oneLine(a.name)}**\n\`${oneLine(a.id)}\``),
          button("选择", { action: "pick_agent_kind", agent: a.id, pickerRevision, worktreeId: workspace.id }, "primary"),
        ));
      }
      elements.push(...actionRows([
        button("返回 workspace", { action: "back_workspaces", pickerRevision }),
        button("刷新", { action: "refresh_agents", workspaceId: workspace.id, pickerRevision }),
      ]));
      elements.push(...navigation("sessions"));
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "Orca · 启动 agent" }, template: "grey" },
        body: { elements },
      };
    },

    surfacePicker({ workspace, agent, pickerRevision }) {
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "Orca · 启动 agent" }, template: "grey" },
        body: { elements: [
          md(`在 **${oneLine(workspace.name)}** 里以哪种形态启动 \`${oneLine(agent)}\`？`),
          md("终端：在 workspace 里开一个终端，回复卡显示终端画面。\nChat：Orca 托管的对话，回复卡显示助手的文字和工具调用；不支持 Chat 的 agent 只能用终端。"),
          // surface 放在最前面：SDK 按 value 前 128 个字符区分同一张卡上的按钮。
          ...actionRows([
            button("终端", { action: "pick_surface", surface: "terminal", agent, pickerRevision, worktreeId: workspace.id }, "primary"),
            button("Chat", { action: "pick_surface", surface: "chat", agent, pickerRevision, worktreeId: workspace.id }),
          ]),
          ...actionRows([button("返回 agent 列表", { action: "launch_agent", worktreeId: workspace.id, pickerRevision })]),
          ...navigation("sessions"),
        ] },
      };
    },

    current({ terminal, workspace }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "Orca · 当前终端" },
          template: "grey",
        },
        body: {
          elements: [
            md([
              `**${displayTitle(terminal.title, "当前终端")}**`,
              terminalMeta(terminal),
              workspace ? `workspace：${oneLine(workspace.name)} · \`${oneLine(workspace.directory)}\`` : null,
            ].filter(Boolean).join("\n")),
            md("后续消息将发送到此终端。"),
            ...navigation("status"),
          ],
        },
      };
    },

    chatCurrent({ chat, workspace, availability }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "Orca · 当前 Chat" },
          template: availability === "available" ? "grey" : "orange",
        },
        body: {
          elements: [
            md([
              `**${displayTitle(chat.title, "Chat")}**`,
              `${oneLine(chat.agent ?? "agent")} · ${STATE_TEXT[chat.state]} · Chat`,
              workspace ? `workspace：${oneLine(workspace.name)} · \`${oneLine(workspace.directory)}\`` : null,
            ].filter(Boolean).join("\n")),
            md(CHAT_AVAIL[availability]),
            md("后续消息将发送到此 Chat。"),
            ...navigation("status"),
          ],
        },
      };
    },

    attention({ terminal, screen, expired, seq }) {
      const keyButtons = KEYPAD.map((key) => button(
        KEY_LABEL[key],
        // key 和 seq 放在 paneKey 前面：SDK 按 value 前 128 个字符区分两次点击，
        // 同一个键要能连按，所以每收到一次点击 seq 就变一次。
        { action: "send_key", key, seq, paneKey: terminal.paneKey, stateStartedAt: terminal.stateStartedAt },
        key === "enter" ? "primary" : "default",
      ));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: expired ? "Orca · 需要处理（已过期）" : "Orca · 需要处理" },
          template: expired ? "grey" : "orange",
        },
        body: {
          elements: [
            md(`**${displayTitle(terminal.title, "当前终端")}**\n${terminalMeta(terminal)}`),
            ...(expired ? [md("提示已经变化，这张卡上的按键不能再用了。请看最新的卡。")] : [md("终端在等人操作。按键会原样发到终端，先看清下面的画面再按；每按一次等卡片刷新后再按下一次：")]),
            screenBlock(screen, "（没有读到画面）"),
            ...(expired ? [] : actionRows(keyButtons)),
          ],
        },
      };
    },

    terminalEvent({ workspace, terminal, ended }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: ended ? "Orca · 轮次已结束" : "Orca · 需要处理" },
          template: ended ? "blue" : "orange",
        },
        body: {
          elements: [
            md(`**${oneLine(workspace.name)} · ${displayTitle(terminal.title, "终端")}**\n${terminalMeta(terminal)}\n${ended ? "轮次已结束。" : "终端在等人操作。"}`),
            // paneKey 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮。
            ...actionRows([button("切到这个终端", { action: "switch_terminal", paneKey: terminal.paneKey, worktreeId: workspace.id }, "primary")]),
          ],
        },
      };
    },

    chatEvent({ workspace, chat, ended }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: ended ? "Orca · Chat 轮次已结束" : "Orca · Chat 需要处理" },
          template: ended ? "blue" : "orange",
        },
        body: {
          elements: [
            md(`**${oneLine(workspace.name)} · ${displayTitle(chat.title, "Chat")}**\n${oneLine(chat.agent ?? "agent")} · ${STATE_TEXT[chat.state]} · Chat\n${ended ? "轮次已结束。" : "Chat 在等人处理。"}`),
            // sessionId 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮。
            ...actionRows([button("切到这个会话", { action: "switch_chat", sessionId: chat.sessionId, worktreeId: workspace.id }, "primary")]),
          ],
        },
      };
    },

    chatApproval({ title, toolName, description, detail, buttons, note }) {
      const elements: Array<Record<string, unknown>> = [
        md(`**${displayTitle(title, "Chat")}**`),
        md(`**审批：${oneLine(toolName)}**\n${oneLine(description)}`),
      ];
      if (detail.trim() !== "") elements.push(md(`\`\`\`\n${excerpt(detail, CHAT_DETAIL_LIMIT)}\n\`\`\``));
      if (note !== null) elements.push(md(note));
      if (buttons.length > 0) {
        elements.push(md("选择一项，Orca 会按它继续："));
        // 选项序号放在最前面：SDK 按 value 前 128 个字符区分同一张卡上的不同按钮。
        elements.push(...actionRows(buttons.map((b, index) => button(b.label, { o: index, t: b.token, action: "chat_option" }, index === 0 ? "primary" : "default"))));
      }
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: buttons.length > 0 ? "Orca · 等待审批" : "Orca · 已处理" },
          template: buttons.length > 0 ? "orange" : "grey",
        },
        body: { elements },
      };
    },

    chatQuestion({ title, question, buttons, note, hint }) {
      const elements: Array<Record<string, unknown>> = [
        md(`**${displayTitle(title, "Chat")}**`),
        md(question),
      ];
      if (hint !== null) elements.push(md(hint));
      if (note !== null) elements.push(md(note));
      if (buttons.length > 0) {
        elements.push(md("选一个答案："));
        elements.push(...actionRows(buttons.map((b, index) => button(b.label, { o: index, t: b.token, action: "chat_option" }))));
      }
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: buttons.length > 0 ? "Orca · 等待回答" : "Orca · 提问" },
          template: buttons.length > 0 ? "orange" : "grey",
        },
        body: { elements },
      };
    },
  };
}

const KEY_LABEL: Record<(typeof TERMINAL_KEYS)[number], string> = {
  "1": "1", "2": "2", "3": "3", "4": "4",
  up: "↑", down: "↓", tab: "Tab", enter: "Enter", esc: "Esc", y: "y", n: "n",
};
