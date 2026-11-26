**English** | [简体中文](../zh-CN/usage.md)

# Usage

This guide describes everyday use of orca-feishu, one task at a time. For installation see [Setup](./setup.md), for the full lists of commands, buttons and limits see [Reference](./reference.md), and when something fails see [Troubleshooting](./troubleshooting.md).

The bot's replies and button labels are in Chinese. This guide quotes them exactly.

Two terms come up repeatedly. The **target** is the one terminal or Chat the chat is bound to; the plain text you send goes to it. The **reply card** is the card the bot keeps for each turn and updates while the agent works.

## Pick a workspace and a session

Send `/sessions`, or send any text while nothing is bound. The bot answers with a card titled "Orca · 选择 workspace".

1. The card lists five workspaces per page with the project, status, number of terminals, number of Chats, and how many agents are running or waiting for you. **上一页** and **下一页** turn the page, and **刷新** reloads the list.
2. Press **展开** on a workspace. The card becomes "Orca · 选择终端" and lists the terminals and Chats of that workspace.
3. Press **切换** on one. The card becomes "Orca · 当前终端" or "Orca · 当前 Chat", and the text you send now goes to that target.

On the second-level card, **刷新** stays on that level and **返回 workspace** goes back to the list. The current target shows "当前" in place of a button.

Send `/status` at any time to see the current target: title, agent and state, workspace and directory. With nothing bound, the bot answers "当前未绑定终端，请先选择终端。".

A new Chat that has not received a message yet is not on the picker, because Orca lists it only after the first message. A Chat you open from the chat becomes the target at once, so you do not have to pick it.

## Send a message and follow the reply card

With a target bound, send plain text. The bot first answers "Orca 已受理（非任务完成），进展将在回复卡显示。". That sentence means Orca accepted the text. It does not mean the task is done.

The bot then sends the reply card for the turn and updates it at most once a second while the agent works:

- Terminal mode: the card shows the terminal title, the tool in use, the last 20 lines of the screen and the elapsed time. The header reads "Orca · 处理中", "Orca · 正在使用工具" or "Orca · 等待处理". The answer does not appear word by word; it shows when the turn ends.
- Chat mode: the card shows the assistant text so far, the last 5 tool calls and the elapsed time. The header reads "Orca · 处理中" or "Orca · 等待处理", and the card has a **取消** button.

When the turn ends, the header becomes "Orca · 已完成" and the card shows the final answer. The bot also sends a text message, "`<title>` · 已完成". If a Chat turn was cancelled or failed, the header and the message say "已取消" or "失败".

When a Chat turn ends with no text, the card says "已结束，正文请看 /history。".

Selecting a Chat does not replay anything. The turn that had already ended is not announced. A turn that was already running when you selected the Chat gets no reply card while it runs; when it ends you get one card with the answer and the usual message. The same applies to the Chat that was bound before a restart.

## Send a message while the agent is busy

If you send a message while the agent is still on the previous turn, `/behavior` decides what happens. Send `/behavior` to see the setting, and `/behavior queue`, `/behavior steer` or `/behavior interrupt` to change it. The setting applies to every target and survives a restart.

A target that was just selected, switched to or restarted into also counts as busy until the bot has read its state, and so does one that is still sending an earlier message. Until then, whichever setting is active, the message is queued and the bot answers "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。".

- `queue` (default): the message waits and is sent when the turn ends. The bot answers "已排队（第 n 条），本轮结束后发送。发 /queue 可查看。".
- `steer`: the message goes to the agent at once. Orca merges it into the running Chat turn; in a terminal it is typed into the running terminal. This happens only if the state has been read, no other message is being sent, and the target is not closing or waiting for an interrupt; otherwise the message is queued like a normal one and sent when the turn ends.
- `interrupt`: the message is put at the front of the queue, then the running turn is stopped. In terminal mode the bot sends Esc; in Chat mode it cancels the current turn and sends only once that turn has ended and no other turn is running. If the stop does not take effect, or another turn has started in the meantime, the message stays queued and the bot answers "打断没有生效，已排队，本轮结束后发送。". The same answer comes when no interrupt is started at all, because the state has not been read yet, another message is being sent, an earlier interrupt is still waiting, or (Chat only) the current turn has no turn ID; the message is then only queued. If the queue is full the message is refused and nothing is interrupted. If the Chat interface turns out to be incompatible at that point, the message is queued as well and the bot answers "打断没有生效，已排队：当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。接口恢复且本轮结束后发送。".

While an `interrupt` is still waiting for the turn to stop, the next message is queued. It does not start a second interrupt.

Text sent while a switch is in progress is not sent; the bot answers "切换中：此消息未发送，请切换后重发。". A target that is being closed refuses messages as well.

In terminal mode, whether Esc stops a turn depends on the agent CLI.

Send `/queue` to list the queued messages of the current target, and `/queue clear` to remove them. Each target holds at most 20 messages; further ones are refused. A terminal's queue moves only when the turn is done, not while the agent waits at a prompt, and commands queued on a plain shell terminal go out as usual. If the state file cannot be written, queued messages pause, the bot says "状态写盘失败，排队的消息暂停发送", and sending resumes when the write works again. The full queue rules are in [Reference](./reference.md#busy-handling-and-the-queue).

## Answer an agent that needs you

When an agent waits for you to approve an action or answer a question, the bot sends a card. The card differs by mode.

### Terminal mode: key buttons

The "Orca · 需要处理" card shows the terminal screen and a pad of keys: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**.

A key is sent to the terminal as it is, so read the screen before you press. After each press, wait for the card to refresh before the next. If the prompt changed before your press, the bot shows "提示已变化，请看最新的卡" and sends nothing. After a prompt changes, the old card becomes "Orca · 需要处理（已过期）" and loses its buttons.

Orca does not expose the content of a terminal request and has no approve or deny call, so keys are the only way to answer. Ctrl-C is not offered.

### Chat mode: option buttons

An approval request appears as an "Orca · 等待审批" card: the tool name, a description, the detail (at most 2000 characters), and the option buttons Orca provides. Press one and Orca continues with it. The card then becomes "Orca · 已处理" and says "已允许" or "已拒绝".

A single-choice question with options appears as an "Orca · 等待回答" card. Press an answer button, and the card becomes "Orca · 已处理" and notes "已回答：<option>".

A question with several parts, with multiple choice, or with free text gets a card that only shows the content and the hint "这个问题不是单个单选（多问题、多选或可自由文本），请到 Orca 里回答。". Answer those in Orca.

If the request was already handled on the Orca desktop, the card expires and notes "这个请求已经在别处处理了。".

If a Chat is waiting for a request that this program cannot display, for example a kind of request a newer Orca introduced, you get an "Orca · 需要处理" card that says "有一个待处理请求无法显示，请到 Orca 处理。". Answer it in Orca; the Chat waits until then.

## Cancel a turn

Only Chat mode has a cancel button. While the reply card is in progress, press **取消** to cancel that one turn; the bot shows "已取消这一轮". If the turn has already ended, it shows "这一轮已经结束了".

Terminal mode has no cancel button. To stop a turn, set `/behavior` to `interrupt` and send a message, so that the bot sends Esc first, or press **Esc** on the "需要处理" card.

## Read the history

Send `/history` for the latest 10 messages of the current target, each with its role and the tools it used; the text is cut at 1000 characters. Send `/history more`, or press **更早**, for the 10 before them. **回到最新** returns to the latest page.

In terminal mode the history reaches back at most 100 messages. If the conversation record cannot be read, the card says "读不到对话记录，下面是终端画面的尾部。" and shows the last 40 screen lines, with nothing earlier to page back to.

In Chat mode you can page back without a fixed limit while the Chat interface is available. At the start of the history the bot answers "没有更早的内容了。". While the interface is unavailable, the history is read through the CLI instead, and the card says "Chat 接口不可用，以下是 CLI 读到的最近 100 条。".

## Manage terminals and Chats

These actions are on the second-level picker card ("Orca · 选择终端") or are commands.

**Open a terminal.** Press **新开终端**. Orca opens a plain terminal in that workspace, and it becomes the target.

**Start an agent.** Press **启动 agent** to list the agent CLIs registered in Orca. Press **选择** on one, then choose **终端** or **Chat** on the "Orca · 启动 agent" card. The new session becomes the target. If you choose Chat and the agent does not support it, the bot answers "这个 agent 不支持 Chat，请选终端。" and keeps the card, so you can press **终端** next.

**Switch.** Press **切换** on another target in the picker. The bot first checks that the target still exists. If it does not, the bot answers "未切换" with the reason and keeps the old binding.

**Close.** Send `/close` to close the current target. The bot does not ask for confirmation. The binding is removed, the target's queue is dropped, the bot lists the queued messages it dropped, and it sends a new picker. Closing a Chat needs the Chat interface to be available. While a target is being closed, a message sent to it is not delivered and the bot answers "这个 Chat 正在关闭，消息未发送。" ("这个终端正在关闭，消息未发送。" for a terminal); a second `/close` before the first one finishes answers "这个 Chat 正在关闭，请稍候。". If a message is still being sent, `/close` is refused with "正在发送，稍后再关"; during a switch it gets "切换中，请稍后再关闭。". If the outcome of the close is uncertain, the bot treats the target as closed, answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……" and lists the dropped messages.

**Create a workspace.** Send `/new <name>` to create a workspace in the project of the current target. A target must be bound, because it tells the bot which project to use. On success the bot answers "已创建 workspace「<name>」。发 /sessions 刷新后就能选它。". Some projects require a decision about running setup that the CLI cannot make. The bot then asks you to create the workspace in the Orca desktop app.

## Alerts about other targets

When a terminal or Chat you are not bound to ends a turn or starts waiting for you, the bot sends a short card with one button:

- Terminal: "Orca · 轮次已结束" or "Orca · 需要处理", with **切到这个终端**.
- Chat: "Orca · Chat 轮次已结束" or "Orca · Chat 需要处理", with **切到这个会话**.

Press the button to switch the binding. If the target is gone, the bot answers with a note such as "未切换：这个终端已经不在了。". The bot sends these cards only once it knows your chat, that is, after you have sent at least one message.

## Run commands on the host

`/shell <command>` runs a command on the machine where orca-feishu runs. It does not go through Orca, so it also works while Orca is unreachable. The bot answers "已启动 #<id>" with the command and the working directory, and sends a result card when the command ends, with the exit code, the duration and the last 3000 characters of output.

The working directory is the directory of the workspace of the current target. With no binding, or when Orca cannot be read, it is the directory where orca-feishu was started.

- `/shell` lists the 5 most recent jobs.
- `/shell log <id>` sends the current output of a job.
- `/shell kill <id>` sends SIGTERM to the job's process group.

A command that matches a dangerous pattern (deleting files, shutting down, privilege escalation, and so on) first gets an "Orca · 确认执行" card with the reason, the command and the working directory. It runs only after you press **执行**; **取消** drops it. The list guards against slips and is not a barrier; the patterns are in [Reference](./reference.md#shell-commands).

Standard input is closed, so a command that waits for input fails at once instead of hanging.
