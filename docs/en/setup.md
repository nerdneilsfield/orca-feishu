**English** | [简体中文](../zh-CN/setup.md)

# Setup

This guide walks you through creating and configuring a Feishu/Lark app, starting orca-feishu on the machine that runs `orcad`, and sending your first message. For every setting, command, and limit, see the [reference](./reference.md).

Feishu and Lark are the same product under two names: Feishu in China, Lark internationally. The steps are the same for both. Only the developer console address and one configuration variable differ, and the guide calls those out.

## Before you begin

You need:

- Orca with `orcad` running on the machine where orca-feishu will run. `orcad` registers its CLI at `~/.orca/cli/bin/orca-ide`. orca-feishu does not need the Orca desktop app to be open.
- Node.js 22 or later, and npm, on that machine.
- A Feishu/Lark account that can create a custom (enterprise self-built) app. If your organization restricts app publishing, an administrator must approve the app version.
- A way to set environment variables for the process: a shell, or a service unit.

## 1. Create the Feishu/Lark app

The console labels below come from the official English Feishu documentation. Labels can differ slightly after a console redesign.

1. Open the developer console and create a **custom app** (also called an enterprise self-built app):
   - Feishu (China): <https://open.feishu.cn/app>
   - Lark (international): <https://open.larksuite.com/app>
2. On **Basic Information > Credentials and Basic Information**, copy the **App ID** and **App Secret**. The App Secret works like a password. Do not commit it or paste it into a chat.
3. On **Application Capabilities > Add Application Capabilities**, add the **Bot** capability.

## 2. Enable permissions

On **Development Configuration > Permission Management > API Permissions**, enable these application-identity permissions:

| Permission | Purpose |
| --- | --- |
| `im:message.p2p_msg:readonly` | Read private-chat messages that users send to the bot |
| `im:message:send_as_bot` | Send messages as the app |

The bridge also updates cards it has already sent, for example to turn a terminal picker into a "当前终端" card. The update API accepts any one of `im:message`, `im:message:send_as_bot`, or `im:message:update`, so `im:message:send_as_bot` already covers it. Feishu limits card updates to messages sent within the last 14 days and to 5 updates per second for a single message.

The bridge handles private chats only. You do not need any group-chat permission.

## 3. Get your open_id

The bridge responds to one user, identified by an open_id. An open_id starts with `ou_` and is specific to your app: the same person has a different open_id in a different app. An ID that starts with `cli_` is the App ID, not an open_id.

1. Open the [API Explorer](https://open.feishu.cn/api-explorer).
2. Search for the **Send message** API. On the **Query Parameters** tab, set `user_id_type` to `open_id`, then select **Copy open_id**.
3. In the organization chart that opens, select yourself and choose **Copy Member ID**.
4. Check that the value starts with `ou_`.

Alternatively, call the **Obtain user ID via email or mobile number** API. It needs the extra permission `contact:user.id:readonly`.

## 4. Get the code and set the environment

Clone the repository on the machine where `orcad` runs, and install the dependencies:

```bash
git clone <repository URL> orca-feishu
cd orca-feishu
npm install
```

Set the required variables in the shell that will start the bridge:

```bash
export FEISHU_APP_ID=<your App ID>
export FEISHU_APP_SECRET=<your App Secret>
export FEISHU_OWNER_OPEN_ID=<your open_id>
```

Replace each `<…>` placeholder with the value from the previous steps. Set more variables only if they apply:

- Lark (international): `FEISHU_DOMAIN=lark`. Without it, the bridge connects to Feishu in China.
- `orcad` installed its CLI somewhere other than `~/.orca/cli/bin/orca-ide`: `ORCA_CLI=<path to orca-ide>`.
- A state file somewhere other than `~/.orca-feishu/state.json`: `STATE_FILE=<path>`.

Start the bridge in the foreground:

```bash
npm start
```

The log shows `startup.config.loaded`, then `startup.ready` once the Feishu/Lark connection is up. If a required variable is missing, the log shows `missing required env: …` and the process exits with status 1. For a long-running setup, see [Run as a systemd user service](#run-as-a-systemd-user-service).

If Orca cannot be read at startup, the bridge still starts. Its cards say "Orca 未连接" until a poll succeeds.

## 5. Configure the long connection and subscriptions

The bridge receives events and card callbacks over a long-lived WebSocket connection, so you do not need a public address. Feishu/Lark lets you save the long-connection subscription method only while a client is connected, which is why this step comes after the bridge is running.

1. On **Development Configuration > Events and Callbacks > Event Configuration**, set **Subscription Method** to **Receive events using long connection** and save.
2. In **Added Events**, add **Receive message** (`im.message.receive_v1`).
3. On **Callback Configuration** in the same section, set **Subscription Method** to **Receive callbacks using long connection** and save.
4. In **Subscribed Callbacks**, add **Card callback interaction** (`card.action.trigger`).

Without the callback, text messages still work, but the buttons on cards do nothing.

## 6. Publish the app

Permission, event, and callback changes take effect only after you publish a new app version. On **Application Publishing > Version Management and Publishing**, select **Create Version**, fill in the version details, and request publication. If your organization requires administrator review, wait for approval before you continue.

## 7. Send your first message

1. In Feishu/Lark, find your bot and open a private chat with it.
2. Send any text message. The message is not forwarded anywhere.
3. A card titled "Orca · 选择 workspace" appears, listing the workspaces Orca knows about, five per page.
4. Select **展开** (expand) on a workspace. The card now lists its terminals. Select **切换** (switch) on a terminal. The card changes to "Orca · 当前终端".
5. Send a text message. The bot replies "Orca 已受理（非任务完成），进展将在回复卡显示。", and the text appears in that terminal.
6. The reply card follows the turn. When the agent finishes, the bot sends "`<terminal title>` · 已完成" and the reply card shows the final answer.

To start an agent from chat instead, select **新开终端** (new terminal) or **启动 agent** (start agent) on the terminal card. See [Reference](./reference.md#cards).

If no card arrives, see [Troubleshooting](#troubleshooting).

## Run as a systemd user service

On Linux, a systemd user unit keeps the bridge running and restarts it after a failure. Put the variables in a file that only your user can read. Create the file with mode 600 first, then open it in an editor:

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

Put these lines in the file, with your values:

```ini
FEISHU_APP_ID=<your App ID>
FEISHU_APP_SECRET=<your App Secret>
FEISHU_OWNER_OPEN_ID=<your open_id>
```

`EnvironmentFile=` reads `KEY=value` lines, without `export` and without quotes. Add `FEISHU_DOMAIN=lark` or other variables from section 4 to the same file.

Create `~/.config/systemd/user/orca-feishu.service`:

```ini
[Unit]
Description=orca-feishu: Orca terminals in Feishu/Lark

[Service]
WorkingDirectory=%h/orca-feishu
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Adjust the three paths to your system: `WorkingDirectory` is the checkout, and `ExecStart` is the absolute path of npm (`command -v npm`). `%h` is your home directory. Then start the service:

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

The bridge does not need to start after `orcad`. If Orca is not up yet, the bridge reports "Orca 未连接" and recovers once Orca answers. To keep a user service running after you log out, enable lingering for your user with `loginctl enable-linger`; this is a systemd setting, and this guide has not tested it on your system.

Stopping or restarting the bridge does not stop agents, because they run in `orcad`. A turn that finishes while the bridge is stopped is not announced.

## Optional bot menu

In the Feishu/Lark developer console, configure three bot menu items. Use the exact command as the **menu name** and choose **Send text message** as the action:

| Menu name | Action |
| --- | --- |
| `/sessions` | Send text message |
| `/history` | Send text message |
| `/help` | Send text message |

Some console versions send the menu name itself and do not provide a separate message-content field. If your console offers a separate text field, configure it according to the actual UI, keeping the command text exact. Save and publish the app version as required by the console. The bridge does not change these settings or handle raw menu events; menu text follows the normal private-chat path.

See the [Pairlet menu configuration notes](https://github.com/heypandax/pairlet/blob/main/docs/FEISHU-BOT-MENU.md) for the menu-name behavior reported on a real device.

## Daily use

- **Send a prompt:** while a terminal is bound, any text message goes to it. A message sent while the agent is busy is queued by default; see `/behavior` in the [reference](./reference.md#chat-commands).
- **Choose a terminal:** send `/sessions`, or select **选择终端** (choose terminal) on the current-terminal card.
- **Check the binding:** send `/status`.
- **Overview:** send `/overview` for Orca's state, the host, and every workspace and agent.
- **Help:** send `/help`. It works without a bound terminal.
- **Read history:** send `/history` for the latest 10 messages, then `/history more` for earlier ones.
- **Answer a prompt:** when an agent waits for input, a "Orca · 需要处理" card shows the terminal screen. Press the key the screen asks for. Read the screen before you press: the key is sent as it is.
- **Run a host command:** send `/shell <command>`. Commands that match the confirmation list ask first; see [Reference](./reference.md#shell).
- **Other terminals:** when a terminal you did not pick finishes a turn or waits for input, a short card appears with **切到这个终端** (switch to this terminal).

Only text and rich-text messages are forwarded. Other message types are ignored.

## Troubleshooting

Start with the bridge log. Under systemd, use `journalctl --user -u orca-feishu.service`. Otherwise, read the terminal where you ran `npm start`.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The process exits with `missing required env: …` | The variables are not in the environment that starts the process | Export them in that shell, or fix `EnvironmentFile=`, then start again. |
| The process exits with `state file is corrupt` | The state file is not valid JSON, or it was written by the Paseo version of this project | Move the file aside (`mv`) and start again. The binding is lost, so choose the terminal again. Do not delete the file without a copy. |
| The process exits with `could not resolve bot identity`, or a similar Feishu/Lark error | Wrong App ID or App Secret, the Bot capability is off, or `FEISHU_DOMAIN` does not match your account | Check both values and the Bot capability. For a Lark account, set `FEISHU_DOMAIN=lark`. |
| The bridge is running, but messages get no reply | The app version is not published, `im.message.receive_v1` is not subscribed, the subscription method is not the long connection, or the sender is not `FEISHU_OWNER_OPEN_ID` | Recheck sections 5 and 6. The log line `feishu.message.rejected` with `reason` `sender_not_allowed` means the open_id is wrong. |
| The card arrives but its buttons do nothing | The `card.action.trigger` callback is not added, or its subscription method is not the long connection | Recheck steps 3 and 4 of section 5. |
| The picker card says "Orca 未连接，操作不可用" | The bridge cannot run the `orca-ide` CLI, or `orcad` is not running | Check that `~/.orca/cli/bin/orca-ide status --json` works for the user that runs the bridge. Set `ORCA_CLI` if the CLI is elsewhere. |
| The bot replies "Orca 未连接，消息未发送" | The CLI failed on the last poll | Check that `orcad` is running. The bridge recovers on its own after the next successful poll. |
| The bot replies "当前终端不可用（不存在或已关闭）" | The terminal was closed, or `orcad` restarted | Choose a terminal again with `/sessions`. |
| The bot replies "发送结果不确定，请到 Orca 核对，未自动重发" | The send was attempted, but no clear result came back | Look at the terminal in Orca and decide whether to send the text again. |
| A card says "卡片已过期，请重新打开" | You clicked an old card | Send `/sessions` or `/status` to get a current card. |
| A key card says "提示已变化，请看最新的卡" | The prompt changed after the card was sent | Use the newest key card. |

The log does not write the App Secret, the message text of forwarded prompts, or the full request bodies of errors. Error lines include the message of the underlying library error, so review a log before you share it.

## Uninstall

Stop the process (Ctrl-C), or stop and disable the service:

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
```

Stopping the bridge closes its Feishu/Lark connection and does not affect any agent or terminal in Orca. The state file and the `jobs/` directory next to it are not deleted. To remove them, delete `~/.orca-feishu/` yourself after you have checked it.

## Further reading

These pages come from outside this project. They can change without notice.

- Feishu: [App configuration instructions](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US), the official steps for bot, permission, event, and callback setup.
- Feishu: [How to obtain Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid).
- Feishu: [Update sent message card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch), including the permission list and update limits.
- Feishu: [Card callback communication](https://open.feishu.cn/document/feishu-cards/card-callback-communication), including the 3-second response limit.
- OpenClaw: [Feishu setup](https://docs.openclaw.ai/channels/feishu/setup), a Feishu/Lark bot setup for another agent gateway. It shows the Feishu versus Lark choice.
- AstrBot: [Connect Feishu](https://docs.astrbot.app/platform/lark.html), a Chinese-language walkthrough with screenshots. It confirms that both the China and international editions support the long connection.
