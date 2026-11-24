**English** | [简体中文](../zh-CN/setup.md)

# Setup guide

This guide takes you from nothing to a working bot: create a Feishu/Lark app, run orca-feishu next to `orcad`, and have a first conversation. Every setting, command and limit is listed in the [reference](./reference.md).

Feishu and Lark are one product under two names, Feishu in China and Lark elsewhere. The steps are the same. Only the developer console address and the `FEISHU_DOMAIN` setting differ.

## Before you begin

- Orca is installed on the machine that will run orca-feishu, and `orcad` is running there. `orcad` registers its CLI at `~/.orca/cli/bin/orca-ide`. Check it with `~/.orca/cli/bin/orca-ide status --json`. The Orca desktop app does not need to be open.
- Node.js 22 or later and npm are installed on that machine.
- You have a Feishu/Lark account that can create a custom (self-built) app. If your organization reviews app releases, an administrator has to approve the version you publish in step 6.

## 1. Create the app

Console labels below follow the official English documentation and may differ slightly after a console redesign.

1. Open the developer console and create a custom app (also called an enterprise self-built app):
   - Feishu: <https://open.feishu.cn/app>
   - Lark: <https://open.larksuite.com/app>
2. Under **Basic Information > Credentials and Basic Information**, copy the **App ID** and **App Secret**. Treat the App Secret like a password: do not commit it or paste it into a chat.
3. Under **Application Capabilities > Add Application Capabilities**, add the **Bot** capability.

## 2. Grant permissions

Under **Development Configuration > Permission Management > API Permissions**, enable these permissions at the application level:

| Permission | Used for |
| --- | --- |
| `im:message.p2p_msg:readonly` | Reading private-chat messages sent to the bot |
| `im:message:send_as_bot` | Sending messages as the app |

orca-feishu also edits cards it has already sent, for example turning the picker into a "当前终端" card. The card update API accepts any one of `im:message`, `im:message:send_as_bot` and `im:message:update`, so `im:message:send_as_bot` already covers it. Feishu only allows updating messages sent within the last 14 days, and at most 5 updates per second for one message.

Only private chats are served, so no group-chat permission is needed.

## 3. Find your open_id

orca-feishu answers one user, identified by an open_id. An open_id starts with `ou_` and belongs to one app: the same person has a different open_id in another app. A value starting with `cli_` is an App ID, not an open_id.

1. Open the [API Explorer](https://open.feishu.cn/api-explorer).
2. Search for the **Send message** API. On the **Query Parameters** tab, set `user_id_type` to `open_id` and choose **Copy open_id**.
3. In the organization chart that opens, select yourself and choose **Copy Member ID**.
4. Check that the value starts with `ou_`.

Alternatively, call the **Obtain user ID via email or mobile number** API, which needs the extra permission `contact:user.id:readonly`.

## 4. Install and start

On the machine that runs `orcad`:

```bash
git clone https://github.com/nerdneilsfield/orca-feishu.git
cd orca-feishu
npm install
```

Set the variables in the shell that will start the process:

```bash
export FEISHU_APP_ID=<App ID>
export FEISHU_APP_SECRET=<App Secret>
export FEISHU_OWNER_OPEN_ID=<your open_id>
```

Add these only if they apply:

- Lark: `FEISHU_DOMAIN=lark`. Without it the bot connects to Feishu.
- The CLI is not at `~/.orca/cli/bin/orca-ide`: `ORCA_CLI=<path>`.
- You want the state file elsewhere: `STATE_FILE=<path>`.

Start it in the foreground:

```bash
npm start
```

The log shows `startup.config.loaded` and then `startup.ready` once the Feishu/Lark connection is up. If a required variable is missing, the log shows `missing required env: …` and the process exits with status 1.

If Orca cannot be reached at startup, the process still starts. Cards say "Orca 未连接" until a poll succeeds.

## 5. Turn on the long connection and subscribe

orca-feishu receives events and card clicks over a WebSocket that it opens itself, so you do not need a public address. The console only lets you save the long-connection method while a client is connected, which is why this step comes after the process is running.

1. Under **Development Configuration > Events and Callbacks > Event Configuration**, set **Subscription Method** to **Receive events using long connection** and save.
2. Under **Added Events**, add **Receive message** (`im.message.receive_v1`).
3. In the same section, under **Callback Configuration**, set **Subscription Method** to **Receive callbacks using long connection** and save.
4. Under **Subscribed Callbacks**, add **Card callback interaction** (`card.action.trigger`).

Without the callback, text messages work but card buttons do nothing.

## 6. Publish

Permission, event and callback changes take effect only after you publish a new version. Under **Application Publishing > Version Management and Publishing**, choose **Create Version**, fill in the details and request publication. If an administrator has to review it, wait for the approval.

## 7. First conversation

1. In Feishu/Lark, open a private chat with your bot and send any text. This message is not forwarded anywhere.
2. A card titled "Orca · 选择 workspace" lists the workspaces Orca knows about, five per page.
3. Press **展开** on a workspace. The card now lists its terminals. Press **切换** on one. The card becomes "Orca · 当前终端".
4. Send a text message. The bot answers "Orca 已受理（非任务完成），进展将在回复卡显示。" and the text appears in that terminal.
5. The reply card follows the turn. When the agent finishes, the bot sends "`<terminal title>` · 已完成" and the reply card shows the final answer.

To start an agent from chat instead, press **启动 agent** on the terminal list, or **新开终端** for a plain shell. The [reference](./reference.md#cards) lists all cards.

If no card arrives, see [Troubleshooting](#troubleshooting).

## Run under systemd

On Linux, a systemd user unit keeps the process running and restarts it after a failure. Keep the secrets in a file that only you can read, and create it with mode 600 before you put anything in it:

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

Edit the file and add your values:

```ini
FEISHU_APP_ID=<App ID>
FEISHU_APP_SECRET=<App Secret>
FEISHU_OWNER_OPEN_ID=<your open_id>
```

`EnvironmentFile=` reads plain `KEY=value` lines, without `export` and without quotes. Put `FEISHU_DOMAIN=lark` and any other variable from step 4 in the same file.

Create `~/.config/systemd/user/orca-feishu.service`:

```ini
[Unit]
Description=orca-feishu: drive Orca agents from Feishu/Lark

[Service]
WorkingDirectory=%h/orca-feishu
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Adjust two paths: `WorkingDirectory` is your checkout, and `ExecStart` needs the absolute path of npm (`command -v npm`). `%h` is your home directory. A systemd unit does not read your shell profile, so if Node comes from a version manager you probably also need a `PATH` line in the unit. This is an inference; it has not been tested here.

Start and watch it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

orca-feishu does not have to start after `orcad`. While Orca is unreachable, cards say "Orca 未连接", and the process recovers once a poll succeeds.

A user service normally stops when your last login session ends. `loginctl enable-linger` is meant to keep it running without a login session. This guide has not tested that on any system.

Stopping orca-feishu does not stop agents, because they run inside `orcad`. A turn that finishes while orca-feishu is stopped is not announced.

## Optional bot menu

In the developer console you can add bot menu items that send a command as text. Use the command itself as the menu name and choose **Send text message** as the action:

| Menu name | Action |
| --- | --- |
| `/sessions` | Send text message |
| `/history` | Send text message |
| `/help` | Send text message |

Some console versions send the menu name as the message and have no separate content field. If yours has one, put the same command text there. Publish a new version afterwards. orca-feishu does not read menu events: the text arrives as an ordinary private message.

## Everyday use

- **Send a prompt:** with a terminal bound, any text goes to it. A message sent while the agent is busy follows `/behavior`; see the [reference](./reference.md#when-the-agent-is-busy).
- **Switch terminal:** send `/sessions`, or press **选择终端** on any navigation row.
- **Check the binding:** send `/status`.
- **Overview:** send `/overview`.
- **Answer a prompt:** when an agent waits for input, an "Orca · 需要处理" card shows the terminal screen. Read it before pressing, because the key is sent as it is.
- **Run a host command:** send `/shell <command>`.
- **Other terminals:** when a terminal you are not bound to finishes a turn or waits for input, a short card appears with **切到这个终端**.

Only text and rich-text messages are forwarded. Other message types are ignored without a reply.

## Troubleshooting

Start with the log: `journalctl --user -u orca-feishu.service` under systemd, otherwise the terminal where you ran `npm start`.

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Exit with `missing required env: …` | The variables are not in the environment that starts the process | Export them in that shell, or fix `EnvironmentFile=`, then start again. |
| Exit with `state file is corrupt` | The state file is not valid JSON, or was written by an older version with a different format | Move it aside with `mv` and start again. The binding is lost, so choose a terminal again. |
| Exit with `could not resolve bot identity` or another Feishu/Lark error | Wrong App ID or App Secret, the Bot capability is off, or `FEISHU_DOMAIN` does not match your account | Recheck both values and the Bot capability. For a Lark account set `FEISHU_DOMAIN=lark`. |
| Running, but messages get no reply | The version is not published, `im.message.receive_v1` is not subscribed, the method is not the long connection, or the sender is not `FEISHU_OWNER_OPEN_ID` | Recheck steps 5 and 6. A log line `feishu.message.rejected` with `reason` `sender_not_allowed` means the open_id is wrong. |
| Cards arrive, buttons do nothing | `card.action.trigger` is not subscribed, or its method is not the long connection | Recheck items 3 and 4 in step 5. |
| Picker says "Orca 未连接，操作不可用" | The `orca-ide` CLI cannot run, or `orcad` is not running | Run `~/.orca/cli/bin/orca-ide status --json` as the user that runs orca-feishu. Set `ORCA_CLI` if the CLI is elsewhere. |
| Bot replies "Orca 未连接，消息未发送" | The last poll of Orca failed | Check that `orcad` is running. It recovers after the next successful poll. |
| Bot replies "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。" | The terminal was closed, or `orcad` restarted | Choose a terminal again with `/sessions`. |
| Bot replies "发送结果不确定，请到 Orca 核对，未自动重发" | The send was attempted but no clear result came back | Look at the terminal in Orca and decide whether to send again. |
| Toast "卡片已过期，请重新打开" | You pressed a button on an old card | Send `/sessions` or `/status` for a current card. |
| Toast "提示已变化，请看最新的卡" | The prompt changed after the key card was sent | Use the newest card. |

The log does not contain the App Secret or the text of your prompts. Error lines include the message of the underlying library error, so read a log before sharing it.

## Uninstall

Stop the process with Ctrl-C, or stop and remove the service:

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
```

Stopping orca-feishu does not affect any agent or terminal in Orca. It does not delete the state file or the `jobs/` directory next to it. Delete `~/.orca-feishu/` yourself if you want them gone.

## Official Feishu documents

These pages are maintained by Feishu and can change.

- [App configuration instructions](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US): bot, permission, event and callback setup.
- [How to obtain Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [Update sent message card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch): permissions and update limits.
- [Card callback communication](https://open.feishu.cn/document/feishu-cards/card-callback-communication): the 3-second response limit.
