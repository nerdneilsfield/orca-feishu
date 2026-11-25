import type { ChatItem, HistoryMessage, OrcaPort, TerminalSummary, TranscriptEntry } from "./contracts.js";
import { logError } from "./log.js";

/** agent read --limit 的上限。 */
export const HISTORY_LIMIT = 100;
/** 一页显示多少条；/history more 在读到的 HISTORY_LIMIT 条里向前翻。Chat 走 RPC 时也是每页这么多条。 */
const PAGE_SIZE = 10;
/** 读不到对话记录时，终端画面取多少行。 */
const SCREEN_LINES = 40;
/** 历史里工具调用 input 的摘录上限：原始 JSON 可能很长。 */
const TOOL_INPUT_LIMIT = 400;

/** 终端 /history more 的位置：entries 的 [0, end) 还没有展示过。 */
export interface HistoryPosition {
  entries: TranscriptEntry[];
  end: number;
}

export interface HistoryPage {
  messages: HistoryMessage[];
  hasOlder: boolean;
  /** 这一页是终端画面而不是对话记录。 */
  screen: string[] | null;
  /** 供 /history more 继续向前翻；只有画面时为 null。 */
  position: HistoryPosition | null;
}

/**
 * Chat /history more 的位置。rpc：接口可用，记上一页的 olderCursor，可以一直往前翻；
 * cli：接口不可用时回退 agent read，和终端一样在读到的 HISTORY_LIMIT 条里向前翻。
 */
export type ChatHistoryPosition =
  | { source: "rpc"; olderCursor: string | null }
  | { source: "cli"; entries: TranscriptEntry[]; end: number };

export interface ChatHistoryPage {
  messages: HistoryMessage[];
  hasOlder: boolean;
  /** 怎么读到的也在里面：position.source 是 rpc 还是 cli。 */
  position: ChatHistoryPosition;
}

export function excerpt(text: string, limit: number): string {
  const marker = "\n[摘录已截断，请到 Orca 查看完整内容]";
  return text.length > limit ? text.slice(0, limit - marker.length) + marker : text;
}

function display(entry: TranscriptEntry): HistoryMessage {
  return { role: entry.role, tools: entry.tools, text: excerpt(entry.text, 1000) };
}

/** 在读到的 entries 里取 [end - PAGE_SIZE, end) 这一页；返回的 end 是下一次的起点。 */
function transcriptPage(entries: TranscriptEntry[], end: number): { messages: HistoryMessage[]; hasOlder: boolean; end: number } {
  const start = Math.max(0, end - PAGE_SIZE);
  return { messages: entries.slice(start, end).map(display), hasOlder: start > 0, end: start };
}

/** Chat 的一个条目 → 历史里的一块：工具调用跟着工具名和状态，正文是 input 的摘录。空消息不显示。 */
function displayChatItem(item: ChatItem): HistoryMessage | null {
  if (item.kind === "tool") {
    return { role: "assistant", tools: [item.status ? `${item.name}（${item.status}）` : item.name], text: excerpt(item.input ?? "", TOOL_INPUT_LIMIT) };
  }
  if (item.text.trim() === "") return null;
  return { role: item.kind, tools: [], text: excerpt(item.text, 1000) };
}

/** Builds a candidate; the caller commits it only after the card has been sent. */
export async function readHistory(
  orca: OrcaPort,
  terminal: TerminalSummary,
  previous: HistoryPosition | null,
): Promise<HistoryPage> {
  if (previous) {
    const page = transcriptPage(previous.entries, previous.end);
    return { messages: page.messages, hasOlder: page.hasOlder, screen: null, position: { entries: previous.entries, end: page.end } };
  }
  if (terminal.sessionId) {
    try {
      const entries = await orca.readTranscript(terminal.sessionId, HISTORY_LIMIT);
      const page = transcriptPage(entries, entries.length);
      return { messages: page.messages, hasOlder: page.hasOlder, screen: null, position: { entries, end: page.end } };
    } catch (err) {
      // 读不到对话记录不算失败：这个终端还有画面可以看。
      logError("history.transcript.failed", err);
    }
  }
  const screen = terminal.handle === null ? [] : await orca.readScreen(terminal.handle, SCREEN_LINES).catch((err: unknown) => {
    logError("history.screen.failed", err);
    return [] as string[];
  });
  return { messages: [], hasOlder: false, screen, position: null };
}

/**
 * Chat 的一页历史；调用方发完卡才记下 position。
 * Chat 接口可用时走 RPC；不可用时回退 CLI 的 agent read。回退之后的那一轮翻页不依赖接口恢复不恢复。
 * 位置是 rpc 而接口变得不可用的情况由调用方先拦下（它没有可用的 cursor 交给 CLI）。
 */
export async function readChatHistoryPage(
  orca: OrcaPort,
  sessionId: string,
  previous: ChatHistoryPosition | null,
): Promise<ChatHistoryPage> {
  if (previous?.source !== "cli" && orca.chatAvailabilityCached() === "available") {
    const page = await orca.readChatHistory(sessionId, previous?.olderCursor ?? null, PAGE_SIZE);
    return {
      messages: page.items.map(displayChatItem).filter((message): message is HistoryMessage => message !== null),
      hasOlder: page.olderCursor !== null,
      position: { source: "rpc", olderCursor: page.olderCursor },
    };
  }
  const entries = previous?.source === "cli" ? previous.entries : await orca.readTranscript(sessionId, HISTORY_LIMIT);
  const page = transcriptPage(entries, previous?.source === "cli" ? previous.end : entries.length);
  return { messages: page.messages, hasOlder: page.hasOlder, position: { source: "cli", entries, end: page.end } };
}
