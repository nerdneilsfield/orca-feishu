**English** | [简体中文](../zh-CN/troubleshooting.md)

# Troubleshooting

Find the cause and the fix by symptom. Start with the log: `journalctl --user -u orca-feishu.service` under systemd, otherwise the terminal where you ran `orca-feishu`. Log lines look like `[orca-feishu] {"event": …}`.

The log does not contain the App Secret, the Orca token or the text of your prompts. Error lines do include the message of the underlying library error, so read a log before sharing it.

To check the Orca side, run this as the user that runs orca-feishu:

```bash
~/.orca/cli/bin/orca-ide status --json
```

If `ORCA_FEISHU_ORCA_CLI` points elsewhere, use that path. Do not open or print `~/.orca/orca-runtime.json`; it holds the token of `orcad`.

## The process exits right after starting

**The log says `orca-feishu: missing required env: …`.** A required variable is missing. It did not reach the environment of the process. Export the variables in the shell that starts it, or check `EnvironmentFile=` in the systemd unit (one `KEY=value` per line, no `export`, no quotes), or check the file given to `--env-file`.

**The log says `state file is corrupt: <path>`.** The state file is not valid JSON, has the wrong structure, or is an old version 1 file. A version 2 file is migrated and does not cause this error. Move the file away with `mv` and start again. The binding is lost, so choose a target again; the rest is rebuilt.

**The log says `could not resolve bot identity` or another Feishu/Lark error.** Most likely the App ID or App Secret is wrong, the Bot capability is off, or `ORCA_FEISHU_DOMAIN` does not match your account. Recheck both values and the Bot capability. For a Lark account set `ORCA_FEISHU_DOMAIN=lark`.

## The bot does not answer

The process runs, but a message gets no reply. Check in this order:

1. Look for `feishu.message.received` in the log. If it is missing, Feishu did not deliver the message to the process. Confirm that the app version is published, that the event `im.message.receive_v1` is added, and that the subscription method is the long connection. See [Setup](./setup.md#5-turn-on-the-long-connection-and-subscribe).
2. If `feishu.message.received` is there together with `feishu.message.rejected`, read `reason`:
   - `sender_not_allowed`: the sender's open_id is not `ORCA_FEISHU_OWNER_OPEN_ID`. Check the open_id. It starts with `ou_` and is valid only within this app.
   - `not_p2p`: the message came from a group chat. Only private chats are served.
   - `unsupported_content_type`: the message is not text or rich text, for example an image or a file. These get no reply.
   - `bot_sender`: the message came from a bot.
3. If the message was accepted and the bot answers "处理这条消息时出错，未发送，请稍后重试。", the log has a `session.failed` line. Use its `scope` and error message as the lead.

## Card buttons do nothing

You press a button and nothing happens, and the log has no `feishu.card.action.received`. The card callback is not arriving. In the developer console, confirm that **Card callback interaction** (`card.action.trigger`) is subscribed, that the method is the long connection, and that a new version was published. If text messages work and buttons do not, this is the most likely missing item.

When the button does show a message, look it up:

| Message | Cause | What to do |
| --- | --- | --- |
| "卡片已过期，请重新打开" | You pressed an old picker card; a newer picker was sent after it | Send `/sessions` and use the newest card. |
| "卡片已过期，请重新打开 /help" | The navigation card is no longer valid, for example after a target switch | Send `/help`. |
| "无操作权限" | The person who pressed is not `ORCA_FEISHU_OWNER_OPEN_ID` | Use the owner's account. |
| "请求无效，请使用最新卡片重试" | The button's payload is not a known action | Send `/sessions` or `/status` for a new card. |
| "提示已变化，请看最新的卡" | A terminal's prompt changed after this card was sent | Use the newest "Orca · 需要处理" card. |
| "这个会话已不是当前绑定" | You pressed a card of a Chat that is no longer the target | Switch back to that Chat, or use the newest card. |
| "卡片已过期，请看最新的卡" | The approval or question card you pressed is no longer valid: the request was handled, changed, or belongs to a Chat you switched away from | Use the newest card. After you switch back, the pending request gets a new card. |
| "正在处理…" | The action took more than 2.5 seconds and continues in the background | Wait for the card to update. |

## The bot says "Orca 未连接"

**Symptom.** The picker says "⚠️ Orca 未连接，操作不可用", or the bot answers "Orca 未连接，消息未发送", "Orca 未连接，关不了终端。" or similar.

**Cause.** orca-feishu reads the state of Orca every 2 seconds with `orca-ide worktree ps --json`, and the last read failed. Typical reasons: `orcad` is not running, the path in `ORCA_FEISHU_ORCA_CLI` does not exist or cannot be executed, or the user that runs orca-feishu cannot reach `orcad`.

**How to check.**

1. Run `~/.orca/cli/bin/orca-ide status --json` as the user that runs orca-feishu. If it returns a status, the CLI and `orcad` work.
2. If the command is not found or not executable, set `ORCA_FEISHU_ORCA_CLI` to the right path.
3. The log line `orca.poll.failed` marks the moment the state went from healthy to failing. It is logged once.

**What to do.** Start `orcad` or fix `ORCA_FEISHU_ORCA_CLI`. orca-feishu does not need a restart; it recovers after the next successful poll. A process that started while Orca was unreachable runs normally.

## A Chat reports the interface as unreachable or incompatible

**Symptom.** When you send a message, answer an approval, cancel or close a Chat, the bot answers one of:

- "暂时连不上 Orca 的 Chat 接口，请稍后再试。"
- "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。"

The "Chat 接口" line of `/overview` and the "Orca · 当前 Chat" card show the same state. The Chat is read-only meanwhile. Terminals are not affected.

**Unreachable.** orca-feishu cannot read `orca-runtime.json`, cannot reach the Unix socket recorded in it, or a request timed out. Check that `orcad` is running and that `ORCA_USER_DATA_PATH` points to the real user data directory of `orcad` (default `~/.orca`). The interface is probed on every successful poll and recovers without action.

**Incompatible.** The RPC of Orca lacks a method this program uses, or rejects the request format. This usually follows an Orca upgrade that changed the interface. Any call can be the one that shows it, the history read included: `/history` then falls back to the CLI. orca-feishu does not retry while the runtime ID of `orcad` stays the same. Restarting `orcad`, or restarting it after an Orca upgrade, triggers a new probe. If it is still incompatible, the Chat stays read-only: use an Orca version that matches this program, or operate the Chat in Orca. The first line of `/overview` shows the Orca version.

**Meanwhile.** Operate the Chat in the Orca desktop app, or use terminal mode.

## The bot says Orca refused the message

**Symptom.** "Orca 拒绝了这条消息，消息未发送。"

**Cause.** Orca refused the text. A Chat message over the length limit is refused this way; on Orca 1.4.268 the limit was measured at about 256 KB. Only this message is affected. The Chat does not become read-only.

**What to do.** Shorten the message and send it again.

If the bot says "当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作。这条消息未发送。" instead, the text was not refused: the Chat interface does not match this Orca. See "A Chat reports the interface as unreachable or incompatible".

## A Chat card says a request cannot be displayed

**Symptom.** The card is titled "Orca · 需要处理" and says "有一个待处理请求无法显示，请到 Orca 处理。". It has no buttons.

**Cause.** The Chat is waiting for a request that this program does not know how to show, for example a kind of request a newer Orca introduced, or one whose fields have a different shape.

**What to do.** Answer the request in the Orca desktop app. The Chat waits until then; the card then notes "这个请求已经在别处处理了。". The log line `orca.chat.request.unreadable` names the fields that did not match.

## The bot says the target is being closed, switched or sent to

**Symptom.** After a text: "这个 Chat 正在关闭，消息未发送。" ("这个终端正在关闭，消息未发送。" for a terminal) or "切换中：此消息未发送，请切换后重发。". After `/close`: "这个 Chat 正在关闭，请稍候。", "切换中，请稍后再关闭。" or "正在发送，稍后再关".

**Cause.** The message or `/close` arrived before an earlier `/close`, switch or send had returned. A message that arrives after the close could wake the closed session again, so nothing is sent to a target that is being closed, and nothing is queued for it. Text sent during a switch is not sent either.

**What to do.** Wait for "已关闭当前 Chat，已解除绑定。" and the new picker, or for the switch or send to finish, then send again. To keep talking to a target, do not close it; a refused message was not sent. If `/close` answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……", the bot treated the target as closed and listed the dropped messages; check in Orca and resend if you need to.

## A terminal handle is no longer valid

**Symptom.** The bot answers "绑定的终端已不存在，已解除绑定。请重新选择终端。" or "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。", or at startup says "上次绑定的终端已不在（Orca 可能重启过）", and then sends a picker.

**Cause.** A terminal handle (`term_<uuid>`) stops being valid when `orcad` restarts, and a closed terminal is gone. When the same terminal only got a new handle, orca-feishu picks up the new one by itself and shows no message.

**What to do.** Choose the terminal again on the new picker. When the binding is removed, the terminal's queue is dropped with it, and the bot lists what was dropped.

## Keys on the "需要处理" card have no effect

You press a key and nothing happens, or you see "终端已不存在，按键未发送" or "Orca 拒绝了这次按键".

- "提示已变化，请看最新的卡": the card belongs to a prompt that is no longer current. Use the newest card.
- "按键结果不确定，请看终端": the key was sent but no clear result came back. Look at the terminal in Orca before you decide.
- If the toast says "已发送" but the screen does not change, the agent CLI did not react to the key. orca-feishu only delivers the key to the terminal.

## A Chat is "not in the snapshot"

**Symptom.** `/status` answers "这个 Chat 会话不在快照里（可能刚建还没用过，或被隐藏）。", or a Chat you just created is missing from the picker.

**Cause.** Orca lists a Chat in its state only after the first message has been sent. A hidden workspace or Chat tab also removes the row. This does not mean the session is gone.

**What to do.** Send the Chat a message and it appears. A Chat that is already bound is not unbound in this situation.

## No completion alert, or the reply card does not update

orca-feishu learns about changes by polling every 2 seconds and has no event stream, so these cases are expected:

- A turn that ends while orca-feishu is stopped is not announced after it starts again.
- A turn that starts and ends between two polls and was not sent from this chat may not be announced.
- A Chat you just selected does not announce the turn that had already ended, and a turn that was already running then gets its card only when it ends.
- The reply card updates at most once a second, and Feishu accepts at most 5 updates per second for one message.
- In terminal mode the answer appears on the reply card only when the turn ends. When the card cannot be written, the answer is attached to the alert text.
- After a restart, a Chat that is still busy keeps its queued messages until that turn ends. A message sent right after selecting, switching or restarting, before the state has been read, is queued too.
- A terminal's queue moves only when the turn is done, not while the agent waits at a prompt.
- If polling only sees a short turn go from ended to ended, the previous turn's reply card closes as incomplete; read the text with `/history`.
- If the state file cannot be written, queued messages pause and the bot says "状态写盘失败，排队的消息暂停发送". Check the permissions and free space of the state file's directory; sending resumes on the next successful poll after the write works.
- If a terminal's agent quits while you are switched away or orca-feishu is stopped, the messages queued for it are dropped and the bot answers "终端里的 agent 已退出，这些排队消息没有发出：……". They are never typed into the shell as commands; resend them if you need to.

If nothing updates at all, first check that polling works, as described under "Orca 未连接".

## The bot says the send result is uncertain

**Symptom.** "发送结果不确定，请到 Orca 核对，未自动重发", or a queued message "不确定是否送达".

**Cause.** orca-feishu sent the request but got no clear result, for example because the request timed out. The message may have arrived.

**What to do.** Look at the terminal or Chat in Orca and decide whether to send it again. orca-feishu never resends on its own, so the same message cannot arrive twice.

## The bot says the message may be in the input box

**Symptom.** "agent 正在等待你处理提示，这条消息可能已写进输入框但没有提交，请看终端。"

**Cause.** The terminal's agent is showing a prompt. Orca types the text first and checks for a prompt only before it presses Enter, so the text may already be in the input box, unsubmitted.

**What to do.** Look at the terminal, clear the input box or answer the prompt. The message is not resent automatically.

## A shell command does not start

**Symptom.** After `/shell`, the bot answers "命令未能启动。".

**Cause.** orca-feishu could not start the shell. Typical reasons are a working directory that does not exist, or a `$SHELL` that points to a program that cannot be executed. The working directory is the directory of the current target's workspace, or the directory where orca-feishu was started when nothing is bound.

**What to do.** Check that the working directory exists. If `$SHELL` is not an absolute path, orca-feishu uses `/bin/sh`; check whether the systemd unit sets it.

## The state file is corrupt

See the entry `state file is corrupt` under "The process exits right after starting".
