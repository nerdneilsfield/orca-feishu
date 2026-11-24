**English** | [简体中文](../zh-CN/reference.md)

# Reference

This page lists the configuration, chat commands, cards, message handling, notifications, state file, logs, and known limits of orca-feishu. For installation and first use, see [Setup](./setup.md).

The bot's replies and card labels are Chinese strings. This page quotes them verbatim and gives their meaning. Feishu and Lark are the same product under two names; names that appear in code, such as environment variables, use `feishu`.

## Configuration

orca-feishu reads its configuration only from environment variables. It has no configuration file. It reads them once, at startup.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | Yes | none | App ID of the Feishu/Lark app. Starts with `cli_`. |
| `FEISHU_APP_SECRET` | Yes | none | App Secret of the Feishu/Lark app. |
| `FEISHU_OWNER_OPEN_ID` | Yes | none | open_id of the one authorized user. Starts with `ou_`. |
| `FEISHU_DOMAIN` | No | `feishu` | `feishu` or empty: Feishu in China (`https://open.feishu.cn`). `lark`: Lark international (`https://open.larksuite.com`). Any other value is used as a full URL, for a private deployment. `feishu` and `lark` are case-insensitive. |
| `ORCA_CLI` | No | `~/.orca/cli/bin/orca-ide` | Path of the `orca-ide` CLI. `orcad` registers this path when it starts. |
| `STATE_FILE` | No | `~/.orca-feishu/state.json` | Path of the state file. Shell job files are kept in a `jobs/` directory next to it. |

An empty value counts as missing. If a required variable is missing, the process logs `orca-feishu: missing required env: …` and exits with status 1. It does not start in a degraded mode.

**Startup order.** The process first reads one status snapshot from Orca. If Orca cannot be read, the process still starts, the cards say "Orca 未连接", and messages are not sent until a poll succeeds. Then it loads the state file, connects to Feishu/Lark, and checks the saved binding. If the state file is corrupt, or was written by the Paseo version of this project (version 1), startup fails with `state file is corrupt`, exits, and does not overwrite the file.

**Shutdown.** `SIGINT` and `SIGTERM` close the Feishu/Lark connection, the session, and the Orca poller. The process waits up to 10 seconds. A second signal, or the timeout, exits at once.

## Chat commands

Any text that is not a command below is a prompt. While a terminal is bound, it goes to that terminal. While nothing is bound, the bot sends the workspace picker and does not forward the text.

| Input | Effect |
| --- | --- |
| `/help` | Sends the help card. `/help` with arguments replies with usage. |
| `/sessions` | Sends the workspace picker. Must be the whole message. |
| `/overview` | Sends the status card: Orca, the host, and every workspace and agent. Read-only. Must be the whole message. |
| `/status` | Sends the card of the bound terminal. Must be the whole message. |
| `/new <名字>` | Creates a workspace named `<名字>` in the project of the bound terminal's workspace. |
| `/close` | Closes the bound terminal. Any argument replies with usage. |
| `/behavior` | Shows how a message is handled while the agent is busy. |
| `/behavior queue\|steer\|interrupt` | Switches that handling. |
| `/queue` | Lists the queued messages of the bound terminal. |
| `/queue clear` | Empties that queue. |
| `/shell <命令>` | Runs a command on the host and sends the result as a card. |
| `/shell` | Lists the five most recent shell jobs and their states. |
| `/shell log <id>` | Sends the result card of one job, with its current output. |
| `/shell kill <id>` | Sends SIGTERM to the job's process group. |
| `/history` | Sends the latest 10 messages of the bound terminal's conversation. |
| `/history more` | Sends the 10 messages before the last ones shown. Only valid after `/history`. |

Commands are case-sensitive, and surrounding whitespace is ignored. `/help`, `/history`, `/behavior`, `/queue`, `/shell`, `/new` and `/close` are recognized by their first word, so an invalid argument gets a usage reply and is not forwarded. `/sessions`, `/overview` and `/status` are recognized only as the whole message; `/status extra` is treated as a prompt. Other slash commands, such as `/compact`, are forwarded as prompts.

**History.** `/history` reads the agent's conversation with Orca, at most 100 messages, and shows the newest 10. Each message is cut to 1,000 characters. Tool names appear next to the messages. When Orca has no conversation record for the terminal, `/history` shows the last 40 lines of the terminal screen instead, with a note. A failed read leaves the position unchanged and says so. Sending `/history` again starts from the newest message again.

**Behavior labels.** `/behavior` shows these labels:

- `queue`: 排队（本轮结束后再发）. Default.
- `steer`: 插入（直接发到正在跑的终端）.
- `interrupt`: 打断（先发 Esc，轮次停下后再发；没停下就排队）.

## Cards

Cards are built in `server/cards.ts`. Titles begin with `Orca ·`.

| Card | Title | Buttons and content |
| --- | --- | --- |
| Workspace picker | `Orca · 选择 workspace` | One row per workspace: name, project, status, terminal count, running count, and how many need you. **展开** (expand) per row. **上一页** and **下一页** (previous and next page), **刷新** (refresh). Five rows per page. |
| Terminal picker | `Orca · 选择终端` | The workspace's terminals. **切换** (switch) on each usable terminal; 当前 (current) for the bound one; 暂不可选 (not selectable yet) while the terminal is starting. **新开终端** (new terminal), **启动 agent** (start agent), **返回 workspace** (back), **刷新** (refresh). |
| Agent list | `Orca · 启动 agent` | The agent CLIs Orca has installed. **启动** (start) on each one. **返回 workspace** and **刷新**. |
| Current terminal | `Orca · 当前终端` | The terminal's name, its agent and state. Then: 后续消息将发送到此终端。 Navigation buttons. |
| Help | `Orca · 帮助` | The command list and the navigation buttons. |
| Commands | `Orca · 命令说明` | The command list, with **帮助** (help). |
| Status | `Orca · 状态` | Orca version and runtime state, poll status, host (hostname, load, memory, uptime, the bridge's own memory), and the terminals of each workspace. |
| Reply | `Orca · <phase>` | The reply card of a turn. See [Turns and replies](#turns-and-replies). |
| Needs attention | `Orca · 需要处理` | The terminal's screen tail, and 11 key buttons: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**. |
| Turn ended or waiting, unbound | `Orca · 轮次已结束` or `Orca · 需要处理` | Workspace, terminal, state. **切到这个终端** (switch to this terminal). |
| History | `Orca · 终端历史（摘录）` | Messages marked 用户 or 助手, with **更早** (earlier, when there are older messages) and **回到最新** (latest). |
| Shell result | `Orca · shell #<id>` | The command, directory, state, and the last 3,000 characters of output. A non-zero exit code shows a red header; no exit code (killed by a signal) shows an orange one. |
| Shell confirmation | `Orca · 确认执行` | The risk label, the command, the directory, and **执行** (run) or **取消** (cancel). |

The reply card's phase is one of 处理中 (working), 正在使用工具 (using a tool), 等待处理 (waiting for input), 已完成 (done), or 已结束 (ended). Blue marks 处理中 and 正在使用工具, orange marks 等待处理, green marks 已完成, and grey marks 已结束.

Some card values are cut to fixed lengths: titles at 60 characters, and the overview's titles at 28. Card callbacks are answered within 2.5 seconds. Slower work runs in the background, and the card is updated when it finishes.

**Old cards expire.** The workspace picker and the terminal picker share one revision. Each new picker increments it. A button from an older picker replies "卡片已过期，请重新打开" (card expired; reopen it). Send `/sessions` to get a current card.

## Choosing and managing terminals

Selection has two levels: a workspace, then a terminal. Expanding a workspace runs `terminal list` for it.

- **切换** on a terminal binds the chat to it. If the chat is bound to another terminal, the binding moves, and the picker card changes to 当前终端.
- **新开终端** opens a plain shell terminal in the workspace and binds to it.
- **启动 agent** shows the installed agent CLIs. Choosing one starts it in a new terminal and binds to it. The card shows 启动中 (starting) until the agent appears in Orca.
- **切到这个终端** on a notification card binds to that terminal, if it still exists.
- **/new <名字>** runs `worktree create` for the project of the bound terminal. If the project asks for a setup decision, the CLI cannot answer it, and the bot replies that the workspace must be created in the Orca desktop app.
- **/close** closes the bound terminal, then clears the binding and that terminal's queue. If Orca reports the process is still running, or cannot confirm it stopped, the binding is kept and the bot says so. It does not ask for confirmation first.

If the bound terminal disappears, for example after `orcad` restarts, the binding is cleared and the picker is sent with a note. Queued messages for that terminal are dropped, and the note lists the first 30 characters of each.

## Message handling

For each incoming message, the bridge applies these rules in order and stops at the first match.

| Condition | Behavior |
| --- | --- |
| The sender is not `FEISHU_OWNER_OPEN_ID`, the chat is not private, or the sender is a bot | Dropped without a reply. |
| The message is not text or post | Dropped without a reply. |
| The message ID was already handled | Ignored. The message is not forwarded twice. |
| A local command from the table above | Runs the command. |
| A terminal switch is in progress | Replies "切换中：此消息未发送，请切换后重发。" (switching; message not sent). |
| No terminal is bound | Sends the workspace picker. The message is not forwarded. |
| The bound terminal is not busy | Forwards the message to it. |
| The terminal is busy | Applies the `/behavior` setting. |

Before forwarding, the bridge checks that the bound terminal still exists. If Orca cannot be reached, the bot replies "Orca 未连接，消息未发送". If the terminal is gone, the binding is cleared and the picker is sent.

**Busy.** A terminal is busy when its agent is `working`, or when the bridge has sent a message and has not yet seen the agent start. `waiting` and `blocked` are not busy. A message sent then is refused with "终端正在等待操作", and the bot asks you to answer on the needs-attention card. The message is not queued. A plain shell terminal is never busy.

**Results.** After a message is forwarded, the bot replies with one of these:

| Reply | Meaning |
| --- | --- |
| Orca 已受理（非任务完成），进展将在回复卡显示。 | Orca accepted the text. This is not the agent's answer. Progress appears on the reply card, and a notice follows when the turn ends. |
| 发送结果不确定，请到 Orca 核对，未自动重发 | The send was attempted, but the result cannot be confirmed. The bridge does not resend, so the prompt does not run twice. |
| 当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。 | The terminal is gone. |
| Orca 未连接，消息未发送 | The Orca CLI cannot be reached. |
| 终端正在等待操作，消息未发送。请先在“需要处理”卡上按键。 | The terminal is waiting for a key press. |
| Orca 拒绝了这条消息，消息未发送。 | Orca refused the text. |

**Queue.** The queue holds up to 20 messages per terminal. A full queue refuses the next message and says so. When a turn ends, the bridge sends the first queued message, and only that one. Its result decides what happens next:

- Accepted: removed from the queue.
- Terminal waiting for input, or Orca unreachable: kept at the head, retried when the next turn ends.
- Rejected, or terminal not found: removed, and the bot says why.
- Result unknown: removed, and the bot says "不确定是否送达，请看终端". It is never resent.

**Interrupt.** With `interrupt`, the bridge sends Esc, then checks the terminal once per poll for up to three polls. If the state has left `working`, the message is sent. If not, the message is queued and the bot says "打断没有生效，已排队，本轮结束后发送。". Whether Esc interrupts a turn depends on the agent CLI.

## Turns and replies

Orca does not report turns. The bridge infers them from the status snapshot, which it reads every two seconds.

- **Start.** The bound terminal's state changes to `working` from a state other than `waiting` or `blocked`. Going from `waiting` back to `working` continues the same turn, and no new card is created.
- **End.** The state changes to `done`, and either the bridge sent a message that it has not yet seen finish, or the state was `working`, `waiting` or `blocked` just before. A turn that starts and finishes within one poll can therefore be missed, unless the bridge sent it.
- **Reply card.** While the turn runs, the card shows the state, the elapsed time, the current tool, and the bottom of the terminal screen. It is updated at most once a second, and only when the screen changes. Conversation records are not used while a turn runs, because the latest one may belong to the previous turn.
- **Final text.** After the turn ends, the card shows the agent's last assistant message from the status snapshot. Orca fills that field a little after the state changes, so the bridge waits up to three polls for it. If it is still empty, the bottom of the terminal screen is shown, marked as "回答不完整（只有终端画面的尾部）". A turn cut short with Esc has no final text, so it also takes this path.
- **Notice.** When the turn ends, the reply card is finished first. Then the bot sends a text message `<terminal title> · 已完成`. If the card cannot be updated, the notice includes the final text.
- **Agent left.** If the agent process exits, or its terminal closes, the reply card shows 已结束 with the reason "agent 已退出", and the queue for that terminal is dropped.

**Terminals that are not bound.** When a terminal that is not bound finishes a turn or starts waiting for input, the bot sends a short card, "Orca · 轮次已结束" or "Orca · 需要处理", with **切到这个终端**. Each state change is sent once.

**Needs attention.** When the bound terminal starts waiting for input, the bot sends the "Orca · 需要处理" card with the screen tail and the key buttons. A key press is first checked against a fresh status. The key is sent only if the terminal is still waiting in the same state. Otherwise the bot shows a toast, "提示已变化，请看最新的卡", and sends nothing. The buttons on an old card stop working when the state changes, and the card is marked "（已过期）". The bridge sends the keys you press as they are, so read the screen before you press.

## Shell

`/shell` runs a command on the host without going through Orca. The command starts in a new process group, with the shell taken from the process's `$SHELL` (falling back to `/bin/sh`). Standard input is `/dev/null`, so a command that waits for input, such as `sudo` asking for a password, fails instead of hanging.

- The working directory is the directory of the bound terminal's workspace. When nothing is bound, or Orca cannot be read, it is the directory where the bridge was started.
- The bot replies `已启动 #<id>` and sends the result card when the command ends. Output and the exit code are written to files under `jobs/`, so a bridge restart can still deliver the result of a job that finished while it was down.
- While a job runs, the bridge checks it every two seconds. With no unfinished job, it runs no timer.
- `/shell` runs even when Orca is not connected. The command does not depend on Orca.
- Up to 20 job records are kept. Records of jobs that are still running are never dropped.

**Confirmation.** A command that matches one of these patterns asks for confirmation first, and runs only after **执行**:

| Label | Matches |
| --- | --- |
| 删除文件 | `rm` |
| 改分区或磁盘 | `mkfs`, `fdisk`, `parted`, `dd` |
| 关机或重启 | `shutdown`, `reboot`, `halt`, `poweroff` |
| 停止或重启服务 | `systemctl` or `service` with `stop`, `restart`, `reload`, `disable` or `mask` |
| 杀进程 | `kill`, `pkill`, `killall` |
| 装或卸系统包 | `apt`, `apt-get`, `dnf`, `yum`, `pacman`, `brew`, `nix` with an install, remove or upgrade verb |
| 装或卸依赖 | `npm`, `pnpm`, `yarn`, `bun` with an install, add, remove, update, upgrade or link verb |
| 动 Orca 自己 | `orca` or `orca-ide` with `serve`, `stop` or `quit` |
| 丢弃 git 历史或改动 | `git reset --hard`, `git clean -f`, forced push |
| 递归改权限或属主 | `chmod -R`, `chown -R` |
| 提权执行 | `sudo` |
| 覆盖系统文件 | a redirect into `/etc`, `/usr`, `/boot` or `/var/lib` |

This list is for catching mistakes. It is not a block list: a command can be written another way and will not match. Commands that do not match run immediately.

The result card shows only the last 3,000 characters of output. The full log is in the `jobs/` directory, and the card shows its path.

## State file

The default path is `~/.orca-feishu/state.json`. The file is written to a temporary file with mode `0600`, flushed to disk, and then renamed over the old file.

| Field | Contents | Limit |
| --- | --- | --- |
| `binding` | The bound terminal (workspace, pane, handle), the chat, the picker message ID and revision | One binding |
| `queue` | Messages waiting for their turn to end, with their text | 20 per terminal |
| `sendBehavior` | `queue`, `steer`, or `interrupt` | One value |
| `shellJobs` | Shell jobs: command, directory, times, exit code, log path | 20 |
| `shellPending` | The command waiting for a confirmation | One command |
| `deliveries` | Handled message IDs with their state | 500 |
| `notified` | Keys of notices already sent | 500 |

Queued messages and shell commands are stored until they are sent or finished. The file does not store the App Secret.

Terminal handles are valid only while `orcad` runs. After a restart, the bridge checks the bound terminal at startup and clears the binding if it no longer exists.

## Logs

The bridge writes each entry as one line on standard output or standard error, in the form `[orca-feishu] {json}`. Under systemd, read them with `journalctl --user -u <unit>`.

| Event | Meaning |
| --- | --- |
| `startup.config.loaded` | The configuration was read. `appId`, `ownerId` and `domain` are shown as short hints. |
| `startup.ready` | The bridge is connected and has checked its binding. |
| `startup.failed` | Startup failed. The process exits with status 1. |
| `orca.ps.truncated` | Orca returned a truncated workspace list. |
| `feishu.connected` | The Feishu/Lark connection is up. |
| `feishu.reconnecting` / `feishu.reconnected` | The connection dropped and came back. |
| `feishu.message.rejected` | A message was dropped. `reason` says why, for example `sender_not_allowed`. |
| `feishu.policy.rejected` | The SDK's own policy dropped a message. |
| `feishu.card.action.rejected` | A card click was refused. `reason` is `invalid_action` or `sender_not_allowed`. |
| `session.routed` | A message entered a command or forwarding branch. `action` says which. |
| `session.forward.result` | The result of forwarding a message. |
| `session.queue.flushed` / `session.queue.flush.dropped` | A queued message was sent, or dropped. |
| `shell.started` | A shell job started. |
| `shutdown.signal` / `shutdown.forced` / `shutdown.timed_out` | Shutdown began, was forced by a second signal, or ran out of time. |

Messages that reached a command or a forwarding branch carry `sourceMessageId`, which links their log entries together. Error entries keep the error's type, code, HTTP status and request ID, but not the request or the response body. The App Secret, URL query strings, `Bearer` tokens, and `app_secret`, `access_token`, `refresh_token` and `password` values are replaced with `[redacted]`.

## Known limits

- One Orca runtime, one bot, one authorized user, private chat only.
- Text and rich-text (post) messages only. Images, files and other message types are dropped without a reply.
- The bridge learns about changes by polling every two seconds. A turn that starts and finishes within one poll, and was not sent from chat, is not announced.
- Events are not stored. A turn that finishes while the bridge is stopped is not announced when it starts again.
- The reply card cannot stream text while the turn runs. It shows the terminal screen and the current tool. The final answer comes from Orca's last-message field, which Orca limits to 8,000 characters.
- Permission requests are not structured. The needs-attention card shows the terminal screen and key buttons, and it has no approve or deny buttons.
- Interrupt depends on the agent CLI. If Esc does not stop the turn, the message is queued.
- `/history` shows the most recent 100 messages of the conversation. Older messages are not reachable from chat.
- Terminal handles change when `orcad` restarts. Choose the terminal again after a restart.
- Chat-mode agents in Orca (the "Chat" surface) are not supported. The CLI has no command to send them a message.
- Other Orca hosts, such as SSH or paired servers, are not supported. Only the workspaces of the local runtime are listed.
- A workspace created with `/new` needs a setup decision in some projects. The CLI cannot give one, so create those in the Orca desktop app.
- The queue holds 20 messages per terminal. The shell keeps 20 jobs.
- `@larksuite/channel` is declared as `*` in `package.json`, so a fresh install takes the latest release, which may break.
- The Feishu/Lark side has not been run end to end with a real app in this version. See the status note in the [README](../../README.md).
