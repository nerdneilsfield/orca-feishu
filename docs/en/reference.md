**English** | [简体中文](../zh-CN/reference.md)

# Reference

Configuration, chat commands, cards, message handling, the state file and known limits. For installation and a first conversation, see the [setup guide](./setup.md).

The bot's replies and buttons are in Chinese. This page quotes them exactly as the bot sends them.

## Configuration

orca-feishu reads these environment variables when it starts. The polling interval (2 seconds) is not configurable.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | yes | | App ID of the Feishu/Lark app. |
| `FEISHU_APP_SECRET` | yes | | App Secret of the app. Never written to the log. |
| `FEISHU_OWNER_OPEN_ID` | yes | | open_id of the one user the bot serves. Messages and card clicks from anyone else are rejected. |
| `FEISHU_DOMAIN` | no | Feishu (China) | Empty or `feishu`: Feishu. `lark`: Lark (`https://open.larksuite.com`). Any other value is used as a full URL, for private deployments. |
| `ORCA_CLI` | no | `~/.orca/cli/bin/orca-ide` | Path of the `orca-ide` CLI. `orcad` registers it there when it starts. |
| `STATE_FILE` | no | `~/.orca-feishu/state.json` | Where the state is saved. Shell job logs go in a `jobs/` directory next to it. |

If a required variable is empty or missing, the process logs `orca-feishu: missing required env: <names>` and exits with status 1. Any other startup failure, including a state file that cannot be read (see [State file](#state-file)), also exits with status 1.

`/shell` commands run with the `$SHELL` of the orca-feishu process, or `/bin/sh` if that is not an absolute path.

On SIGINT or SIGTERM the process closes the Feishu/Lark connection and exits. It waits at most 10 seconds. A second signal exits at once with status 1.

## Access control

- Only private chats are served. Group messages are ignored.
- Only the sender whose open_id equals `FEISHU_OWNER_OPEN_ID` is served. Messages from bots are ignored.
- Only text and rich-text (post) messages are forwarded. Other message types are dropped without a reply.
- Card clicks from anyone else get the toast "无操作权限". A button whose payload is not one of the known actions gets "请求无效，请使用最新卡片重试".
- A message that Feishu delivers twice is handled once, by message ID.

## Chat commands

Send a command as the whole message. Any other text is a prompt: with a terminal bound it goes to that terminal, and without one the bot answers with the workspace picker and does not forward the text.

| Command | What it does |
| --- | --- |
| `/help` | Shows the help card. |
| `/sessions` | Sends a new workspace picker. |
| `/status` | Shows the bound terminal. Without a binding: "当前未绑定终端，请先选择终端。" |
| `/overview` | Shows Orca, host and terminal status: Orca version and runtime state, poll health, host name, load, memory, uptime, and every workspace with its agents, with those waiting for you listed first. |
| `/history` | Shows the latest 10 messages of the bound terminal's conversation. |
| `/history more` | Shows the 10 before the last page shown. Only the latest 100 messages are readable. |
| `/behavior` | Shows how messages sent while the agent is busy are handled. `/behavior queue`, `/behavior steer` and `/behavior interrupt` change it. The choice is saved. |
| `/queue` | Lists queued messages for the bound terminal. `/queue clear` removes them. |
| `/new <name>` | Creates a workspace named `<name>` in the project of the bound terminal's workspace. Reply: "已创建 workspace「<name>」。发 /sessions 刷新后就能选它。" |
| `/close` | Closes the bound terminal without asking for confirmation, removes the binding and its queue, and sends a new picker. |
| `/shell <command>` | Runs a command on the host. See [Shell commands](#shell-commands). |
| `/shell` | Lists the 5 most recent shell jobs. |
| `/shell log <id>` | Shows the current output of a job. |
| `/shell kill <id>` | Sends SIGTERM to the job's process group. |

`/history` reads the agent's conversation record. If Orca cannot give one, the card says "读不到对话记录，下面是终端画面的尾部。" and shows the last 40 screen lines instead, with nothing earlier to page back to. Each message is cut at 1,000 characters.

`/new` needs a bound terminal, to know which project to use. Some projects ask for a setup decision that the CLI cannot give. The bot then says "这个项目要求先决定是否运行 setup，命令行建不了。请到 Orca 桌面端创建这个 workspace。".

## Cards

All cards come from the bot and use Feishu card schema 2.0. A navigation row at the bottom of most cards has **选择终端**, **总览**, **状态**, **历史** and **命令说明** (the card itself is left out; on the command list card the last button is **帮助**).

### Picking a terminal

Picking is two levels, in one card that is edited in place. Older picker cards stop working when a newer one is sent ("卡片已过期，请重新打开").

| Card | Content | Buttons |
| --- | --- | --- |
| "Orca · 选择 workspace" | Five workspaces per page, with project, status, terminal count, how many agents are running or waiting, and "当前" for the bound one. | **展开**, **上一页**, **下一页**, **刷新** |
| "Orca · 选择终端" | The terminals of one workspace with agent kind and state ("运行中", "空闲", "⚠️ 等待处理", "普通终端", "启动中"). | **切换** (the bound terminal shows "当前"; one without a handle yet shows "暂不可选"), **新开终端**, **启动 agent**, **返回 workspace**, **刷新** |
| "Orca · 启动 agent" | The agent CLIs installed in Orca. | **启动** per agent, **返回 workspace**, **刷新** |
| "Orca · 当前终端" | Shown after binding, and by `/status`: title, agent and state, workspace and directory. | Navigation row |

**新开终端** and **启动 agent** bind the new terminal at once. **刷新** keeps you on the level you are on. If Orca returned more workspaces than it lists, the cards say "⚠️ 列表不全：还有 workspace 没有列出。".

### During a turn

| Card | When | Content and buttons |
| --- | --- | --- |
| Reply card, header "Orca · 处理中", "正在使用工具" or "等待处理" | From the moment the bound agent starts working | The terminal title, the current tool, the last 20 screen lines and the elapsed time. Updated at most once a second. No buttons. |
| Reply card, header "Orca · 已完成" | The turn ended | The final answer, cut at 12,000 characters (Orca itself gives at most 8,000). "回答不完整（只有终端画面的尾部），请到 Orca 查看完整内容。" when only the screen tail was available. |
| Reply card, header "Orca · 已结束" | The agent row disappeared: the agent quit or the terminal was closed | The reason "agent 已退出". |
| "Orca · 需要处理" | The bound agent waits for input | The terminal screen and these buttons: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**. |
| "Orca · 需要处理（已过期）" | The prompt changed after the card was sent | The same card without buttons. |

The keys are sent to the terminal as they are. Before each key, orca-feishu checks that the terminal is still showing the same prompt. If not, the click gets "提示已变化，请看最新的卡" and nothing is sent. Other toasts: "已发送", "按键结果不确定，请看终端", "终端已不存在，按键未发送", "Orca 未连接，按键未发送", "Orca 拒绝了这次按键".

When a turn ends, the bot also sends a short text, "`<title>` · 已完成". If the reply card could not be updated, the text carries the answer. When the agent quits, the text is "`<title>` · agent 已退出".

### Terminals you are not bound to

| Card | When | Buttons |
| --- | --- | --- |
| "Orca · 轮次已结束" | Another terminal finished a turn | **切到这个终端** |
| "Orca · 需要处理" (short, no screen) | Another terminal started waiting for input | **切到这个终端** |

They are sent only after the bot knows your chat, that is, after your first message. If the terminal is gone when you press the button: "这个终端已经不在了".

### Other cards

| Card | Content | Buttons |
| --- | --- | --- |
| "Orca · 帮助" and "Orca · 命令说明" | A short guide, and the command list. | Navigation row |
| "Orca · 状态" | The `/overview` content. | **刷新**, **选择终端**, navigation row |
| "Orca · 终端历史（摘录）" | Up to 10 messages with role and tools used. | **更早** (when older ones exist), **回到最新**, navigation row |
| "Orca · 确认执行" | A dangerous `/shell` command, with the reason, the command and the directory. | **执行**, **取消** |
| "Orca · shell #`<id>`" | The result of a shell job: state, duration, directory, command and output. | None |

## When the agent is busy

The agent counts as busy while it is working, or right after you sent it something that the polling has not yet seen. `/behavior` chooses what happens to a message sent in that time:

| Setting | Meaning | Bot confirms with |
| --- | --- | --- |
| `queue` (default) | Wait until the turn ends, then send. | "已排队（第 n 条），本轮结束后发送。发 /queue 可查看。" |
| `steer` | Send straight into the running terminal. | The normal acceptance message. |
| `interrupt` | Send Esc, wait a few polls for the agent to stop, then send. If it does not stop, queue the message instead. | The normal acceptance message, or "打断没有生效，已排队，本轮结束后发送。" |

Esc stops a turn only if the agent CLI treats it that way. The message is never sent into a turn that is still running because of a failed interrupt.

The setting is global, not per terminal, and survives restarts.

## Queue

- Each terminal has its own queue, first in first out, with room for 20 messages. A message beyond that is refused: "队列已满（上限 20 条），本条未加入。先发 /queue 查看或清空。".
- When the bound terminal is idle, the first message is sent, and the next one waits until that turn ends. Each queued message therefore gets a turn of its own. Only the bound terminal's queue moves; if you switch away and back, it resumes on its own once the terminal is idle.
- If Orca cannot be reached, the message stays at the front and is tried again after Orca comes back. The bot tells you once.
- If the terminal is waiting for you to answer a prompt, the message may already be typed into the input box without being submitted. It is removed from the queue and the bot asks you to check the terminal; it is not sent again.
- If Orca refuses the message or the terminal no longer exists, the message is removed and the bot says which one. If the result of a send is uncertain, the message is also removed, and the bot asks you to check the terminal. It is never sent twice.
- If the agent quits or the binding is lost (terminal closed, `orcad` restarted), the queue is dropped and the bot lists what was lost.
- The queue is saved, and a restart carries on with it. A message that was being sent when the process stopped is not sent again; the bot tells you it may already have gone out.

## Sending a message: replies

| Bot reply | Meaning |
| --- | --- |
| "Orca 已受理（非任务完成），进展将在回复卡显示。" | Orca accepted the text. It does not mean the task is done. |
| "Orca 未连接，消息未发送" | The last poll of Orca failed. |
| "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。" | The terminal is gone. The binding is removed and a picker is sent. |
| "agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。" | The terminal shows a prompt. Orca may already have typed the text into the input box without submitting it. |
| "Orca 拒绝了这条消息，消息未发送。" | Orca refused the text. |
| "发送结果不确定，请到 Orca 核对，未自动重发" | The send was attempted but the outcome is unknown. Never resent. |
| "核对终端状态失败，消息未发送，请稍后重试。" | The check before sending failed. |
| "切换中：此消息未发送，请切换后重发。" | A terminal switch is in progress. |

## Shell commands

`/shell <command>` runs the rest of the line, unchanged, with the shell described in [Configuration](#configuration). The bot answers "已启动 #<id>" with the command and directory, and sends a result card when the job ends.

- The working directory is the directory of the bound terminal's workspace. Without a binding, or when Orca cannot be read, it is the directory orca-feishu was started in.
- Standard input is closed, so a command that waits for input fails at once instead of hanging.
- Jobs run detached and keep running if orca-feishu restarts. Their exit code is kept in a file, so the result is still reported afterwards. A job killed by a signal is reported as "已结束（没有退出码，可能被信号终止）".
- The result card shows at most the last 3,000 characters of output. The full log is `<jobs>/<id>.log`, and the card names the path.
- Shell commands do not go through Orca and work while Orca is unreachable.
- The 20 most recent jobs are kept. Only finished jobs are dropped.

Commands that match one of these patterns get a "Orca · 确认执行" card first, and run only after **执行**:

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

The list is a prompt against slips, not a barrier. Someone who can send you a command can phrase it to avoid the patterns, but only the owner can send it. A pending confirmation is saved; a later click on an outdated one says "这条确认已失效". **取消** answers "已取消，未执行。".

## State file

The state is JSON at `STATE_FILE`, written through a temporary file and a rename, with mode 600. It holds:

- the binding: chat, the bound terminal, and which picker card is current;
- the message queue of each terminal and the `/behavior` setting;
- shell jobs (the last 20) and the pending confirmation;
- the IDs of the last 500 handled messages, so that a repeated delivery is not forwarded twice;
- the last 500 notification keys, so that the same event is not announced twice.

It does not hold conversation text from the agent, terminal screens, or secrets. Queued messages are stored as you wrote them.

The format has a version number. A file from an older version, or one that is not valid JSON, makes the process exit with `state file is corrupt: <path>`. Move the file away and start again; the binding is lost and the rest is rebuilt. orca-feishu does not migrate old files.

At startup the saved binding is checked against Orca. If the terminal no longer exists, the bot says so ("上次绑定的终端已不在（Orca 可能重启过）") and sends a picker.

## Log

The log goes to the process's standard output and error as lines of the form `[orca-feishu] {"event": …}`. Messages that led to a command or a forward carry `sourceMessageId`. The App Secret, URL query strings, bearer tokens and values of `app_secret`, `access_token`, `refresh_token` and `password` are replaced with `[redacted]`.

## Known limits

- One Orca runtime, one bot, one user, private chat only. Workspaces on other Orca hosts (SSH, paired servers) are not listed.
- Text and rich-text messages only.
- Orca is polled every 2 seconds. A turn that starts and ends between two polls and was not sent from this chat may not be announced.
- Events are not stored. A turn that ends while orca-feishu is stopped is not announced when it starts again.
- The reply card does not stream the answer. During a turn it shows the screen and the tool in use, and the answer appears when the turn ends. The answer is at most 8,000 characters, a limit of Orca's.
- Orca does not expose the request behind a permission prompt, and has no approve or deny call. The "Orca · 需要处理" card shows the screen and key buttons instead. Ctrl-C is not offered.
- Whether Esc interrupts depends on the agent CLI.
- `/history` reaches back 100 messages.
- A terminal handle stops being valid when `orcad` restarts. After a restart, choose the terminal again.
- Orca's "Chat" agents are not supported. The CLI has no command to send them a message.
- A workspace made with `/new` may need a setup decision in some projects. Create those in the Orca desktop app.
- At most 20 queued messages per terminal and 20 kept shell jobs.
- `@larksuite/channel` is declared as `*` in `package.json`, so a fresh `npm install` takes its newest release.
- The Feishu/Lark side has not been run end to end with a real app.
