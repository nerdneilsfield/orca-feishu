import type { NotificationDeps, OrcaPort, SessionController, StatusChange } from "./contracts.js";
import { isTerminalSummary } from "./contracts.js";
import { isPromptState, turnEnded } from "./live-replies.js";
import { logError } from "./log.js";

/**
 * 把 Orca 的快照变化变成聊天里的消息。绑定目标的事交给 live-replies（回复卡、完成提醒、需要处理卡）；
 * 别的终端或 Chat 轮次结束、开始等人时发一张短卡，带“切到这个终端 / 会话”按钮。
 * 返回取消订阅的函数。
 */
export function registerNotifications(orca: OrcaPort, deps: NotificationDeps): () => void {
  function notifyUnbound(change: StatusChange, session: SessionController): void {
    const { previous, next } = change;
    const chatId = session.boundChatId();
    // 行消失（关掉或隐藏）不是轮次结束，也不需要处理。
    if (!next || !chatId) return;
    // 未绑定的目标没有 sentAt：轮次结束只按状态转换判断。Chat 的“等人处理”在快照里是 blocked。
    const ended = turnEnded(previous, next, false);
    const prompt = isPromptState(next.state) && !isPromptState(previous?.state);
    if (!ended && !prompt) return;
    void (async () => {
      if (!(await session.markNotified(`${change.key}:${ended ? "done" : next.state}:${next.stateStartedAt}`))) return;
      const known = orca.listWorkspaces().find((w) => w.id === change.worktreeId);
      const workspace = { id: change.worktreeId, name: known?.name ?? change.worktreeId };
      await deps.feishu.sendCard(chatId, isTerminalSummary(next)
        ? deps.cards.terminalEvent({ workspace, terminal: next, ended })
        : deps.cards.chatEvent({ workspace, chat: next, ended }));
    })().catch((err) => logError("notifications.unbound.failed", err));
  }

  const offChange = orca.onChange((change) => {
    const session = deps.session();
    if (!session) return;
    // 按绑定判断而不是 currentScope()：切换的核对期间绑定还没变，那个目标仍然由 live-replies 跟着。
    const bound = session.boundTargetKey();
    if (bound !== null && bound === change.key) session.liveReplies.apply(change);
    else notifyUnbound(change, session);
  });
  const offPoll = orca.onPoll(() => {
    const session = deps.session();
    if (!session) return;
    // startup() 只在 Orca 有了第一份成功快照之后才真正执行一次。
    void session.startup().catch((err: unknown) => logError("notifications.startup.failed", err));
    void session.liveReplies.poll().catch((err: unknown) => logError("notifications.poll.failed", err));
    // 绑定终端空闲且队列非空时推进一次：切走再切回、核对失败之后队列靠这一步继续走。
    try { session.pumpQueue(); } catch (err) { logError("notifications.pump.failed", err); }
  });
  return () => {
    offChange();
    offPoll();
  };
}
