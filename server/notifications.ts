import type { NotificationDeps, OrcaPort, SessionController, StatusChange } from "./contracts.js";
import { isPromptState, turnEnded } from "./live-replies.js";
import { logError } from "./log.js";

/**
 * 把 Orca 的快照变化变成聊天里的消息。绑定终端的事交给 live-replies（回复卡、完成提醒、需要处理卡）；
 * 别的终端轮次结束或开始等人时发一张短卡，让人知道有别处要看。
 * 返回取消订阅的函数。
 */
export function registerNotifications(orca: OrcaPort, deps: NotificationDeps): () => void {
  function notifyUnbound(change: StatusChange, session: SessionController): void {
    const { previous, next } = change;
    const chatId = session.boundChatId();
    if (!next || !chatId) return;
    // 未绑定终端没有 sentAt：轮次结束只按状态转换判断。
    const ended = turnEnded(previous, next, false);
    const prompt = isPromptState(next.state) && !isPromptState(previous?.state);
    if (!ended && !prompt) return;
    void (async () => {
      if (!(await session.markNotified(`${change.key}:${ended ? "done" : next.state}:${next.stateStartedAt}`))) return;
      const workspace = orca.listWorkspaces().find((w) => w.id === change.worktreeId)?.name ?? change.worktreeId;
      const where = `${workspace} · ${next.title}`.replace(/\s+/g, " ");
      await deps.feishu.sendCard(chatId, deps.cards.notice(ended
        ? { title: "Orca · 轮次已结束", text: `**${where}**\n轮次已结束。用 /sessions 可以切到这个终端。` }
        : { title: "Orca · 需要处理", text: `**${where}**\n终端在等人操作。用 /sessions 可以切到这个终端。` }));
    })().catch((err) => logError("notifications.unbound.failed", err));
  }

  const offChange = orca.onChange((change) => {
    const session = deps.session();
    if (!session) return;
    // 按绑定判断而不是 currentScope()：切换的核对期间绑定还没变，那个终端仍然由 live-replies 跟着。
    const boundPaneKey = session.boundPaneKey();
    if (boundPaneKey !== null && boundPaneKey === change.key) session.liveReplies.apply(change);
    else notifyUnbound(change, session);
  });
  const offPoll = orca.onPoll(() => {
    const session = deps.session();
    if (!session) return;
    // startup() 只在 Orca 有了第一份成功快照之后才真正执行一次。
    void session.startup().catch((err: unknown) => logError("notifications.startup.failed", err));
    void session.liveReplies.poll().catch((err: unknown) => logError("notifications.poll.failed", err));
  });
  return () => {
    offChange();
    offPoll();
  };
}
