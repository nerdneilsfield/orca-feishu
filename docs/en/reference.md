**English** | [简体中文](../zh-CN/reference.md)

# Reference

Environment variables, commands, cards and buttons, queue rules, reply texts, the state file, the differences between the two modes, and known limits. For installation see [Setup](./setup.md), for task-oriented guidance see [Usage](./usage.md), and for fixing failures see [Troubleshooting](./troubleshooting.md).

The bot's replies and buttons are in Chinese. This page quotes them exactly.

## Environment variables

orca-feishu reads these environment variables at startup. It can also load them from a file with `orca-feishu --env-file <path>`, one `KEY=value` per line. The polling interval (2 seconds) is not configurable.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ORCA_FEISHU_APP_ID` | yes | | App ID of the Feishu/Lark app. |
| `ORCA_FEISHU_APP_SECRET` | yes | | App Secret of the app. Never written to the log. |
| `ORCA_FEISHU_OWNER_OPEN_ID` | yes | | open_id of the one user the bot serves. Messages and card clicks from anyone else are rejected. |
| `ORCA_FEISHU_DOMAIN` | no | Feishu (China) | Empty or `feishu`: Feishu. `lark`: Lark (`https://open.larksuite.com`). Any other value is used as a full URL, for private deployments. |
| `ORCA_FEISHU_ORCA_CLI` | no | `~/.orca/cli/bin/orca-ide` | Path of the `orca-ide` CLI. `orcad` registers it at the default path. |
| `ORCA_USER_DATA_PATH` | no | `~/.orca` | The user data directory of `orcad`. Chat mode reads the RPC socket address and token from `orca-runtime.json` in it. |
| `ORCA_FEISHU_STATE_FILE` | no | `~/.orca-feishu/state.json` | Where the state is saved. Shell job logs go in a `jobs/` directory next to it. |

If a required variable is empty or missing, the process logs `orca-feishu: missing required env: <names>` and exits with status 1. Any other startup failure, including a state file that cannot be read (see [State file](#state-file)), also exits with status 1.

When orca-feishu runs the CLI, it removes `ORCA_ENVIRONMENT`, `ORCA_PAIRING_CODE` and `ORCA_REMOTE_PAIRING` from the child environment, so it only talks to the local runtime.

`/shell` commands run with the `$SHELL` of the orca-feishu process, or `/bin/sh` if that is not an absolute path.

On SIGINT or SIGTERM the process closes the Feishu/Lark connection and exits. It waits at most 10 seconds. A second signal exits at once with status 1.

## Access control

- Only private chats are served. Group messages are ignored.
- Only the sender whose open_id equals `ORCA_FEISHU_OWNER_OPEN_ID` is served. Messages from bots are ignored.
- Only text and rich-text (post) messages are forwarded. Other message types are dropped without a reply.
- Card clicks from anyone else get the toast "无操作权限". A button whose payload is not one of the known actions gets "请求无效，请使用最新卡片重试".
- A message that Feishu delivers twice is handled once, by message ID.
- Card callbacks must be answered within 3 seconds. An action that has not finished after 2.5 seconds is answered with "正在处理…" first, continues in the background, and updates the card when done.

## Commands

A command must be the whole message. Any other text is a prompt: with a target bound it goes to that target, and without one the bot answers with the workspace picker and does not forward the text.

| Command | What it does |
| --- | --- |
| `/help` | Shows the help card. |
| `/sessions` | Sends a new workspace picker. |
| `/status` | Shows the current target. Without a binding: "当前未绑定终端，请先选择终端。" |
| `/overview` | Shows the state of Orca, the host and the agents: Orca version and runtime state, poll health, whether the Chat interface is available, host name, load, memory, uptime, and every workspace with its terminals and Chats, those waiting for you listed first. |
| `/history` | Shows the latest 10 messages of the current target. |
| `/history more` | Shows the 10 before the last page shown. |
| `/behavior` | Shows how messages sent while the agent is busy are handled. `/behavior queue`, `/behavior steer` and `/behavior interrupt` change it. The choice is saved. |
| `/queue` | Lists the queued messages of the current target. `/queue clear` removes them. |
| `/new <name>` | Creates a workspace named `<name>` in the project of the current target's workspace. Reply: "已创建 workspace「<name>」。发 /sessions 刷新后就能选它。" |
| `/close` | Closes the current terminal or Chat without asking for confirmation, removes the binding and its queue, and sends a new picker. While the target is being closed, a message sent to it is refused with "这个 Chat 正在关闭，消息未发送。" ("这个终端正在关闭，消息未发送。" for a terminal), and a second `/close` gets "这个 Chat 正在关闭，请稍候。" (likewise for a terminal). If a message is still being sent, `/close` is refused at once with "正在发送，稍后再关"; while a target switch is in progress it gets "切换中，请稍后再关闭。". If the outcome of the close is uncertain, the target is treated as closed and the bot answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……", listing each dropped message. |
| `/shell <command>` | Runs a command on the host. See [Shell commands](#shell-commands). |
| `/shell` | Lists the 5 most recent shell jobs. |
| `/shell log <id>` | Shows the current output of a job. |
| `/shell kill <id>` | Sends SIGTERM to the job's process group. |

A command with extra arguments gets a usage reply, for example "用法：/help", "用法：/history 或 /history more" or "用法：/close".

`/history` depends on the target. For a terminal it reads the agent's conversation record; if that cannot be read, the card says "读不到对话记录，下面是终端画面的尾部。" and shows the last 40 screen lines, with nothing earlier to page back to. For a Chat it pages through the RPC with no fixed limit while the interface is available, and reads the latest 100 messages through the CLI when it is not. Each message is cut at 1,000 characters, and the input of a Chat tool call at 400.

`/new` needs a bound target, to know which project to use. Some projects ask for a setup decision that the CLI cannot give. The bot then says "这个项目要求先决定是否运行 setup，命令行建不了。请到 Orca 桌面端创建这个 workspace。".

## Cards and buttons

All cards come from the bot and use Feishu card schema 2.0. A navigation row at the bottom of most cards has **选择终端**, **总览**, **状态**, **历史** and **命令说明** (the card's own entry is left out; on the command list card the last button is **帮助**).

### Picking

Picking is two levels, in one card that is edited in place. When a newer picker is sent, older picker cards stop working ("卡片已过期，请重新打开").

| Card | Content | Buttons |
| --- | --- | --- |
| "Orca · 选择 workspace" | Five workspaces per page: project, status, terminal count, Chat count, how many are running or waiting, and "当前" for the bound one. | **展开**, **上一页**, **下一页**, **刷新** |
| "Orca · 选择终端" | The terminals of one workspace with agent kind and state ("运行中", "空闲", "⚠️ 等待处理", "普通终端", "启动中"), and its Chats (state followed by "Chat"). | **切换** (the current target shows "当前"; a terminal without a handle yet shows "暂不可选"), **新开终端**, **启动 agent**, **返回 workspace**, **刷新** |
| "Orca · 启动 agent" | The agent CLIs registered in Orca. | **选择** per agent, **返回 workspace**, **刷新** |
| "Orca · 启动 agent" (mode) | Asks whether to start the chosen agent as a terminal or as a Chat. Nothing has been started yet. | **终端**, **Chat**, **返回 agent 列表** |
| "Orca · 当前终端" | Shown after switching and by `/status`: title, agent and state, workspace and directory. | Navigation row |
| "Orca · 当前 Chat" | The same, plus whether the Chat interface is available. | Navigation row |

**新开终端** and **启动 agent** bind the new session at once. **刷新** keeps you on the level you are on. If Orca returned more workspaces than it lists, the cards say "⚠️ 列表不全：还有 workspace 没有列出。".

### During a turn

| Card | When | Content and buttons |
| --- | --- | --- |
| Reply card, header "Orca · 处理中", "Orca · 正在使用工具" or "Orca · 等待处理" | The bound agent starts working | Terminal: title, current tool, the last 20 screen lines, elapsed time. Chat: title, assistant text, the last 5 tool calls with status, elapsed time, and a **取消** button. Updated at most once a second. |
| Reply card, header "Orca · 已完成" | The turn ended | The final answer, cut at 12,000 characters with a note. "回答不完整（只有终端画面的尾部），请到 Orca 查看完整内容。" when only the screen tail was available. No buttons. |
| Reply card, header "Orca · 已取消" or "Orca · 失败" | A Chat turn was cancelled or failed | The assistant text so far, as usual. |
| Reply card, header "Orca · 已结束" | A terminal's agent row disappeared (the agent quit or the terminal closed), or a Chat was cleared | The reason "agent 已退出" or "会话已清空". |
| "Orca · 需要处理" | A terminal's agent waits for input | The terminal screen and these buttons: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**. |
| "Orca · 需要处理（已过期）" | The prompt changed after the card was sent | The same card without buttons. |
| "Orca · 等待审批" | A Chat asks to approve an action | Tool name, description, detail (at most 2,000 characters) and the option buttons Orca gives; the first is the primary button. |
| "Orca · 等待回答" | A Chat asks one single-choice question | The question and option buttons. |
| "Orca · 提问" | A Chat asks a multi-part, multiple-choice or free-text question | The question and the hint "这个问题不是单个单选（多问题、多选或可自由文本），请到 Orca 里回答。". No buttons. |
| "Orca · 已处理" | An approval or question was answered | The same card without buttons, noting "已允许", "已拒绝" or "已回答：<option>". |
| "Orca · 需要处理" | A Chat waits for a request this program cannot display | "有一个待处理请求无法显示，请到 Orca 处理。". No buttons. When the request is gone the title becomes "Orca · 需要处理（已过期）" and it notes "这个请求已经在别处处理了。". |

Terminal keys are sent to the terminal as they are. Before each key, orca-feishu checks that the terminal still shows the same prompt. If not, the click gets "提示已变化，请看最新的卡" and nothing is sent. Other toasts: "已发送", "按键结果不确定，请看终端", "终端已不存在，按键未发送", "Orca 未连接，按键未发送", "Orca 拒绝了这次按键".

An old Chat approval or question card can carry these notes: "这个请求已经在别处处理了。", "请求已更新，请看最新的卡。", "Chat 会话已不在。", "会话已切换。". Toasts after a click: "已允许", "已拒绝", "已回答：<option>", "这个请求已经处理过了", "请求已更新，请看最新的卡", "卡片已过期，请看最新的卡", "发送失败，请稍后重试". For **取消**: "已取消这一轮", "这一轮已经结束了", "取消失败，请稍后重试".

When a turn ends, the bot also sends a short text, "`<title>` · 已完成"; for a cancelled or failed Chat turn it says "已取消" or "失败". If the reply card could not be updated, the text carries the answer. When the agent quits, the text is "`<title>` · agent 已退出". A Chat cleared with `/clear` gets no text and does not advance the queue.

### Targets you are not bound to

| Card | When | Buttons |
| --- | --- | --- |
| "Orca · 轮次已结束" | Another terminal finished a turn | **切到这个终端** |
| "Orca · 需要处理" (short, no screen) | Another terminal started waiting for input | **切到这个终端** |
| "Orca · Chat 轮次已结束" | Another Chat finished a turn | **切到这个会话** |
| "Orca · Chat 需要处理" | Another Chat waits for you | **切到这个会话** |

They are sent only after the bot knows your chat, that is, once a binding record exists. If the target is gone when you press the button: "未切换：这个终端已经不在了。" or a matching note.

### Other cards

| Card | Content | Buttons |
| --- | --- | --- |
| "Orca · 帮助" and "Orca · 命令说明" | A short guide, and the command list. | Navigation row |
| "Orca · 状态" | The `/overview` content. | **刷新**, **选择终端**, navigation row |
| "Orca · 终端历史（摘录）" | Up to 10 messages with role and tools used. | **更早** (when older ones exist), **回到最新**, navigation row |
| "Orca · Chat 历史（摘录）" | The same. | **更早** (when older ones exist), **回到最新**, navigation row |
| "Orca · 确认执行" | A dangerous `/shell` command, with the reason, the command and the directory. | **执行**, **取消** |
| "Orca · shell #`<id>`" | The result of a shell job: state, duration, directory, command and output. | None |

## Busy handling and the queue

A target counts as busy while it is working, while an earlier message is still being sent, or right after you sent it something that polling has not yet seen. A Chat that waits for an approval or a question is also busy. So is a target that was just selected, switched to or restarted into, until the bot has read its state — while that is unknown, every `/behavior` queues the message and the bot answers "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。". If a Chat's turn state keeps failing to read (several poll cycles in a row), the bot says once "读取会话状态失败（<code>），排队的消息暂不发送，请到 Orca 查看"; queued messages are kept and sent once the read recovers. `/behavior` chooses what happens to a message sent in that time:

| Setting | Meaning | Bot confirms with |
| --- | --- | --- |
| `queue` (default) | Wait until the turn ends, then send. | "已排队（第 n 条），本轮结束后发送。发 /queue 可查看。" |
| `steer` | Send to the agent at once. A terminal gets the text typed into it; Orca merges it into the running Chat turn. It is sent directly only if the state has been read, no other message is being sent, and the target is not closing or waiting for an interrupt; otherwise the message is queued like a normal one and sent when the turn ends. | The normal acceptance message, or the queued reply. |
| `interrupt` | The message is put at the front of the queue first, then the interrupt starts. Terminal: send Esc, wait up to 3 polls for the agent to stop, then send. Chat: cancel the current turn, send once it has ended and no other turn is running. If it does not stop, or another turn has started, the message stays at the front and goes out when the target is next idle. If the state has not been read yet, another message is being sent, an earlier interrupt is still waiting, or (Chat only) the current turn has no turn ID, no interrupt is started and the message is only queued. If the queue is full the message is refused and nothing is interrupted. | The normal acceptance message, or "打断没有生效，已排队，本轮结束后发送。". When the Chat interface turns out to be incompatible: "打断没有生效，已排队：当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。接口恢复且本轮结束后发送。" |

In a terminal, Esc stops a turn only if the agent CLI treats it that way. After a failed interrupt, the message is never sent into the turn that is still running, nor into a turn that started after the cancel. While an `interrupt` is still waiting, the next message is queued; a second interrupt is not started. While the target is being closed or a switch is in progress, every setting refuses the message: "这个 Chat 正在关闭，消息未发送。" ("这个终端正在关闭，消息未发送。" for a terminal) or "切换中：此消息未发送，请切换后重发。". The setting is global, not per target, and survives restarts.

Queue rules:

- Each target has its own queue, first in first out, with room for 20 messages. A message beyond that is refused: "队列已满（上限 20 条），本条未加入。先发 /queue 查看或清空。"
- When the bound target is idle, the first message is sent, and the next one waits until that turn ends, so each queued message gets a turn of its own. A terminal's queue moves only when its agent state is "空闲" (the turn is done), not while it waits at a prompt. Commands queued on a plain shell terminal (no agent) go out as usual. Only the bound target's queue moves; if you switch away and back, it resumes once the target is idle.
- If Orca cannot be reached, the message stays at the front and is tried again after Orca comes back. The bot tells you once.
- If a terminal is waiting for you to answer a prompt, the message may already be typed into the input box without being submitted. It is removed from the queue and the bot asks you to check the terminal; it is not sent again.
- If Orca refuses the message or the target no longer exists, the message is removed and the bot says which one. If the result of a send is uncertain, the message is also removed and the bot asks you to check. It is never sent twice.
- If the agent quits or the binding is lost (terminal closed, `orcad` restarted, Chat session gone), the queue is dropped and the bot lists what was lost. If a terminal's agent quits while you are switched away or orca-feishu is stopped, then when you select that terminal again or the process restarts, the messages that were queued for the agent are dropped too and the bot answers "终端里的 agent 已退出，这些排队消息没有发出：……"; they must not be typed into the shell as commands. Commands queued on the shell itself are not affected.
- If the state file cannot be written, a message being dequeued is not sent and stays at the front, and the bot says once "状态写盘失败，排队的消息暂停发送". The next successful poll tries again, and sending resumes once the write works.
- While the Chat interface is unavailable, the front message stays in the queue, the bot says why, and it is retried when the interface returns. That includes a send that finds the interface incompatible: the message is kept, not dropped as refused.
- The queue is saved in the state file, and a restart carries on with it. A Chat that is still busy when the process starts keeps its queue waiting until that turn ends. A message that was being sent when the process stopped is not sent again; the bot tells you it may already have gone out.

## Send results

| Bot reply | Meaning |
| --- | --- |
| "Orca 已受理（非任务完成），进展将在回复卡显示。" | Orca accepted the text. It does not mean the task is done. |
| "Orca 未连接，消息未发送" | The last poll of Orca failed. |
| "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。" | The terminal is gone. |
| "这个 Chat 会话已不在，消息未发送。" | The Chat session is gone. The binding is removed and a new picker is sent. |
| "agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。" | The terminal shows a prompt. Orca may already have typed the text into the input box without submitting it. |
| "Orca 拒绝了这条消息，消息未发送。" | Orca refused the text, for example a Chat message over the length limit. Only this message is refused; Chat availability is not affected. |
| "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。这条消息未发送。" | Found out while sending: the Chat interface does not match the installed Orca version. The message was not sent. It is not content that Orca refused; see [Chat interface availability](#chat-interface-availability). |
| "发送结果不确定，请到 Orca 核对，未自动重发" | The send was attempted but the outcome is unknown. Never resent. |
| "核对终端状态失败，消息未发送，请稍后重试。" | The check before sending failed. |
| "切换中：此消息未发送，请切换后重发。" | A switch is in progress. |
| "暂时连不上 Orca 的 Chat 接口，请稍后再试。" | The Chat interface is unreachable; see [Chat interface availability](#chat-interface-availability). |
| "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。" | The Chat interface does not match the installed Orca version. |

## Chat interface availability

Chat mode reads and writes through the Unix socket RPC of `orcad`. The protocol is undocumented and can change with the Orca version. orca-feishu tracks the interface in three states, shown by `/overview` and the "Orca · 当前 Chat" card:

| State | Card text | Meaning and recovery |
| --- | --- | --- |
| Available | "Chat 接口可用" | Normal. |
| Unreachable | "⚠️ 暂时连不上 Orca 的 Chat 接口" | `orca-runtime.json` cannot be read, the socket cannot be reached, or a request timed out. It is probed again on every successful poll and returns to available by itself. |
| Incompatible | "⚠️ 当前 Orca 版本的 Chat 接口与本程序不兼容" | The interface lacks a method this program uses, or rejects the request format. Any call can be the one that shows it, the history read included; `/history` then falls back to the CLI. It is not probed again while the runtime ID of `orcad` stays the same; a restart or upgrade of `orcad` triggers a new probe. |

While the interface is unavailable, Chats are read-only. You can still select them, use `/status` and `/history` (read through the CLI, latest 100 messages), but sending, answering approvals and questions, cancelling and closing are refused with the last two texts in the table above. The binding stays. Terminal mode is not affected.

An over-long message is refused on its own and does not degrade the Chat interface.

## Shell commands

`/shell <command>` runs the rest of the line, unchanged, with [`$SHELL`](#environment-variables). The bot answers "已启动 #<id>" with the command and directory, and sends a result card when the job ends.

- The working directory is the directory of the workspace of the current target. Without a binding, or when Orca cannot be read, it is the directory orca-feishu was started in.
- Standard input is closed, so a command that waits for input fails at once instead of hanging.
- Jobs run detached and keep running if orca-feishu restarts. Their exit code is kept in a file, so the result is still reported afterwards. A job killed by a signal is reported as "已结束（没有退出码，可能被信号终止）".
- The result card shows at most the last 3,000 characters of output. The full log is `<jobs>/<id>.log`, and the card names the path.
- The 20 most recent jobs are kept. Only finished jobs are dropped.
- When a command cannot be started, the bot answers "命令未能启动。".

A command that matches one of these patterns gets an "Orca · 确认执行" card first, and runs only after **执行**:

| Reason shown | Matches |
| --- | --- |
| 删除文件 | `rm` |
| 改分区或磁盘 | `mkfs`, `fdisk`, `parted`, `dd` |
| 关机或重启 | `shutdown`, `reboot`, `halt`, `poweroff` |
| 停止或重启服务 | `systemctl` or `service` with `stop`, `restart`, `reload`, `disable`, `mask` |
| 杀进程 | `kill`, `pkill`, `killall` |
| 装或卸系统包 | `apt`, `apt-get`, `dnf`, `yum`, `pacman`, `brew`, `nix` with `upgrade`, `install`, `remove`, `purge`, `uninstall` and similar |
| 装或卸依赖 | `npm`, `pnpm`, `yarn`, `bun` with `install`, `add`, `remove`, `update`, `link` and similar |
| 动 Orca 自己 | `orca` or `orca-ide` with `serve`, `stop`, `quit` |
| 丢弃 git 历史或改动 | `git reset --hard`, `git clean -f`, `git push --force` or `-f` |
| 递归改权限或属主 | `chmod` or `chown` with `-R` |
| 提权执行 | `sudo` |
| 覆盖系统文件 | `>` into `/etc`, `/usr`, `/boot`, `/var/lib` |

The list guards against slips and is not a barrier: a command can be rephrased to avoid the patterns, but only the owner can send one. A pending confirmation is saved; pressing an outdated one says "这条确认已失效". **取消** answers "已取消，未执行。".

## State file

The state is JSON at `ORCA_FEISHU_STATE_FILE`, written through a temporary file and a rename, with mode 600. It holds:

- the binding: the chat, the bound target (terminal or Chat), and which picker card is current;
- the message queue of each target and the `/behavior` setting;
- shell jobs (the last 20) and the pending confirmation;
- the IDs of the last 500 handled messages, so that a repeated delivery is not forwarded twice;
- the last 500 notification keys, so that the same event is not announced twice.

It does not hold conversation text from the agent, terminal screens, or secrets. Queued messages are stored as you wrote them.

The format has a version number, currently 3. A version 2 file is migrated when read: the existing binding gets the "terminal" type, and everything else stays as it was. A version 1 file, a file that is not valid JSON, or one with the wrong structure makes the process exit with `state file is corrupt: <path>`. Move the file away and start again; the binding is lost and the rest is rebuilt.

At startup the saved binding is checked against Orca. If a terminal no longer exists, the bot says "上次绑定的终端已不在（Orca 可能重启过）" and sends a picker; if a Chat no longer exists, it says "上次绑定的 Chat 会话已不在". If the Chat interface is unavailable, the binding is kept and the bot says the Chat is read-only for now.

## Log

The log goes to the process's standard output and error as lines of the form `[orca-feishu] {"event": …}`. Lines caused by a message carry `sourceMessageId`. The App Secret, URL query strings, bearer tokens and values of `app_secret`, `access_token`, `refresh_token`, `authToken`, `auth_token` and `password` are replaced with `[redacted]`.

## Differences between the two modes

| Capability | Terminal mode | Chat mode |
| --- | --- | --- |
| What you bind to | A terminal in a workspace; its handle stops being valid when `orcad` restarts | A Chat session |
| Reply card | The last 20 screen lines and the current tool | Assistant text and the last 5 tool calls |
| Approvals | Screen plus key buttons | The option buttons Orca provides |
| Questions | Screen plus key buttons | Option buttons for a single-choice question; other questions are answered in Orca |
| Cancel | Esc with the `interrupt` setting, or **Esc** on the "需要处理" card | **取消** on the reply card, which cancels that one turn; `interrupt` also cancels that turn |
| `steer` | Typed into the running terminal | Merged into the running turn by Orca |
| History | Latest 100 messages | Pages back without a fixed limit; latest 100 while the interface is unavailable |
| Depends on | The CLI only | The CLI plus the undocumented RPC; an Orca upgrade can make Chats read-only |
| Starting | Any registered agent CLI | Only agents that support Chat; otherwise the bot suggests a terminal |
| Appears in the picker | Listed once the terminal exists | Listed after its first message, but a Chat started from chat becomes the target at once |

## Known limits

- One Orca runtime, one bot, one user, private chat only. Workspaces on other Orca hosts (SSH, paired servers) are not listed.
- Text and rich-text messages only.
- Orca is polled every 2 seconds and has no event stream. A turn that starts and ends between two polls and was not sent from this chat may not be announced. If polling only sees a short turn go from ended to ended, the previous turn's reply card closes as incomplete; read the text with `/history`.
- If the desktop app starts a new turn after the bot saw the target idle but before the message went out, the message is merged into that turn.
- After `/close` takes effect, if writing the state file keeps failing and the process crashes at that moment, the restart restores the binding and queue from before the close.
- If you switch away while a message is being sent, the agent quits, and you switch back, you may get two differently worded notices. The message is not sent again.
- Events are not stored. A turn that ends while orca-feishu is stopped is not announced when it starts again. A turn that had already ended when you selected the Chat is not announced either, and a turn that was already running then gets its card only when it ends.
- A pending Chat request that this program cannot display, for example a kind a newer Orca introduced, is announced as "无法显示" and has to be handled in Orca.
- The reply card does not stream the answer. During a turn it shows the screen or the latest tool calls, and the answer appears when the turn ends. In terminal mode the final answer is at most 8,000 characters, a limit of Orca's; the reply card itself shows at most 12,000.
- In terminal mode Orca does not expose the request behind a permission prompt and has no approve or deny call, so the screen and key buttons stand in. Ctrl-C is not offered.
- Whether Esc interrupts a terminal depends on the agent CLI.
- Terminal `/history` reaches back 100 messages.
- A terminal handle stops being valid when `orcad` restarts. After a restart, choose the terminal again.
- Chat questions with several parts, multiple choice or free text are answered in Orca. The permission mode of a Chat cannot be changed.
- A Chat that has not received a message is not on the picker, and a hidden workspace or Chat tab removes its row.
- Chat mode depends on an undocumented RPC and was checked on Orca 1.4.268. If the interface changes in a later Orca, Chats become read-only.
- A workspace made with `/new` may need a setup decision in some projects. Create those in the Orca desktop app.
- At most 20 queued messages per target and 20 kept shell jobs.
- A real Feishu/Lark app has not been run end to end.
