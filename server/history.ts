import type { HistoryMessage, OrcaPort, TerminalSummary, TranscriptEntry } from "./contracts.js";
import { logError } from "./log.js";

/** agent read --limit 的上限。 */
export const HISTORY_LIMIT = 100;
/** 一页显示多少条；/history more 在读到的 HISTORY_LIMIT 条里向前翻。 */
const PAGE_SIZE = 10;
/** 读不到对话记录时，终端画面取多少行。 */
const SCREEN_LINES = 40;

/** /history more 的位置：entries 的 [0, end) 还没有展示过。 */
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

export function excerpt(text: string, limit: number): string {
  const marker = "\n[摘录已截断，请到 Orca 查看完整内容]";
  return text.length > limit ? text.slice(0, limit - marker.length) + marker : text;
}

function display(entry: TranscriptEntry): HistoryMessage {
  return { role: entry.role, tools: entry.tools, text: excerpt(entry.text, 1000) };
}

/** Builds a candidate; the caller commits it only after the card has been sent. */
export async function readHistory(
  orca: OrcaPort,
  terminal: TerminalSummary,
  previous: HistoryPosition | null,
): Promise<HistoryPage> {
  if (previous) {
    const end = Math.max(0, previous.end - PAGE_SIZE);
    return {
      messages: previous.entries.slice(end, previous.end).map(display),
      hasOlder: end > 0,
      screen: null,
      position: { entries: previous.entries, end },
    };
  }
  if (terminal.sessionId) {
    try {
      const entries = await orca.readTranscript(terminal.sessionId, HISTORY_LIMIT);
      const end = Math.max(0, entries.length - PAGE_SIZE);
      return {
        messages: entries.slice(end).map(display),
        hasOlder: end > 0,
        screen: null,
        position: { entries, end },
      };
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
