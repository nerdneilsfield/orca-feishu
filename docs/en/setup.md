**English** | [简体中文](../zh-CN/setup.md)

# Setup

This guide takes you from nothing to a working bot: create a Feishu/Lark app, install orca-feishu on the machine that runs `orcad`, have a first conversation, and then hand the process to systemd. For daily use see [Usage](./usage.md), for every setting see [Reference](./reference.md), and when something fails see [Troubleshooting](./troubleshooting.md).

Feishu and Lark are one product under two names, Feishu in China and Lark elsewhere. The steps are the same. Only the developer console address and the `ORCA_FEISHU_DOMAIN` setting differ.

## Before you begin

- Orca is installed on the machine that will run orca-feishu, and `orcad` is running there. `orcad` registers its CLI at `~/.orca/cli/bin/orca-ide`. If `~/.orca/cli/bin/orca-ide status --json` returns a status, both the CLI and `orcad` work. The Orca desktop app does not need to be open.
- Node.js 22 or later and npm are installed on that machine.
- You have a Feishu/Lark account that can create a custom (self-built) app. If your organization reviews app releases, an administrator has to approve the version you publish in step 6.

Chat mode needs no extra setup. orca-feishu reads the socket address and token of `orcad` from `~/.orca/orca-runtime.json`. That file holds a token: do not open it or paste its content anywhere.

## 1. Create the app

Create a separate Feishu/Lark app for this project. Do not share one app's credentials with other programs. Console labels below follow the official English documentation and may differ slightly after a console redesign.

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

On the machine that runs `orcad`, install globally from the latest GitHub Release (Node.js 22 or later):

```bash
npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
```

This installs the command `orca-feishu`. `orca-feishu --help` prints its usage. To install one exact version, use that release's own asset: `npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/download/v<version>/orca-feishu-<version>.tgz`.

All configuration comes from environment variables. The three required ones can be set in the shell that starts the process:

```bash
export ORCA_FEISHU_APP_ID=<App ID>
export ORCA_FEISHU_APP_SECRET=<App Secret>
export ORCA_FEISHU_OWNER_OPEN_ID=<your open_id>
```

You can also write the variables into a file and load it with `--env-file`. Put one `KEY=value` per line, without `export` and without quotes. Set the file's mode to 600, because it holds the App Secret:

```bash
orca-feishu --env-file <path to file>
```

Set these only if they apply:

- Lark: `ORCA_FEISHU_DOMAIN=lark`. Without it the bot connects to Feishu.
- The CLI is not at `~/.orca/cli/bin/orca-ide`: `ORCA_FEISHU_ORCA_CLI=<path>`.
- The user data directory of `orcad` is not `~/.orca`: `ORCA_USER_DATA_PATH=<directory>`.
- You want the state file elsewhere: `ORCA_FEISHU_STATE_FILE=<path>`.

[Reference](./reference.md#environment-variables) describes each variable. Start it in the foreground:

```bash
orca-feishu
```

The log shows `startup.config.loaded`, and `startup.ready` once the Feishu/Lark connection is up. If a required variable is missing, the log shows `orca-feishu: missing required env: …` and the process exits with status 1.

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
3. Press **展开** on a workspace. The card now lists its terminals and Chats. Press **切换** on one. For a terminal the card becomes "Orca · 当前终端", for a Chat it becomes "Orca · 当前 Chat".
4. Send a text message. The bot answers "Orca 已受理（非任务完成），进展将在回复卡显示。" and the text appears in that terminal or Chat.
5. The reply card follows the turn. When the turn ends, the bot sends "`<title>` · 已完成" and the reply card shows the final answer.

To start an agent from chat, press **启动 agent** on the list; for a plain shell, press **新开终端**. [Usage](./usage.md) covers the rest.

## Run under systemd

On Linux, a systemd user unit keeps the process running and restarts it after a failure. Keep the secrets in a file that only you can read, and create it with mode 600 before you put anything in it:

```bash
mkdir -p ~/.config/orca-feishu
touch ~/.config/orca-feishu/env
chmod 600 ~/.config/orca-feishu/env
```

Edit the file and add your values:

```ini
ORCA_FEISHU_APP_ID=<App ID>
ORCA_FEISHU_APP_SECRET=<App Secret>
ORCA_FEISHU_OWNER_OPEN_ID=<your open_id>
```

`EnvironmentFile=` reads plain `KEY=value` lines, without `export` and without quotes. Put `ORCA_FEISHU_DOMAIN=lark` and any other variable from step 4 in the same file.

Create `~/.config/systemd/user/orca-feishu.service`:

```ini
[Unit]
Description=orca-feishu: drive Orca agents from Feishu/Lark

[Service]
EnvironmentFile=%h/.config/orca-feishu/env
ExecStart=/usr/bin/orca-feishu
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`ExecStart` needs the absolute path of the globally installed `orca-feishu`. Find it with `command -v orca-feishu`. If Node comes from a version manager, the path differs with the manager and the Node version. `%h` is your home directory. A systemd unit does not read your shell profile, so if Node comes from a version manager you probably also need a `PATH` line in the unit so the command can find `node`. This is an inference; it has not been tested here.

Start and watch it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now orca-feishu.service
journalctl --user -u orca-feishu.service -f
```

orca-feishu does not have to start after `orcad`. While Orca is unreachable, cards say "Orca 未连接", and the process recovers once a poll succeeds.

A user service normally stops when your last login session ends. `loginctl enable-linger` is meant to keep it running without a login session. This guide has not tested that on any system, so verify it yourself.

Stopping orca-feishu does not stop agents, because they run inside `orcad`. A turn that finishes while orca-feishu is stopped is not announced.

## Upgrade

Install the latest release again, then restart the process:

```bash
npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
systemctl --user restart orca-feishu.service
```

Without systemd, stop the foreground process and run `orca-feishu` again.

That `latest` link always points at the newest stable release. A prerelease, one whose version contains a `-` such as `0.5.0-rc.1`, is marked as a prerelease on the Release page and is never the release that link serves. To try one, install that release on its own: `npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/download/v<version>/orca-feishu-<version>.tgz`.

Older versions used `FEISHU_*`, `STATE_FILE` and `ORCA_CLI`. These are no longer read. When you upgrade, rename the variables in your environment file: `ORCA_FEISHU_APP_ID`, `ORCA_FEISHU_APP_SECRET`, `ORCA_FEISHU_OWNER_OPEN_ID`, `ORCA_FEISHU_DOMAIN`, `ORCA_FEISHU_STATE_FILE`, `ORCA_FEISHU_ORCA_CLI`. The default state file path did not change, so if you never set `STATE_FILE`, leave it alone.

The state file carries a version number. When orca-feishu reads a version 2 file, it migrates it to version 3: the existing binding is recognized as a terminal binding, and the queue and everything else stay as they were. A version 1 file cannot be migrated, and the process exits with `state file is corrupt`; see [Troubleshooting](./troubleshooting.md#the-process-exits-right-after-starting).

## Optional: bot menu

In the developer console you can add bot menu items that send a command as text. Use the command itself as the menu name and choose **Send text message** as the action:

| Menu name | Action |
| --- | --- |
| `/sessions` | Send text message |
| `/history` | Send text message |
| `/help` | Send text message |

Some console versions send the menu name as the message and have no separate content field. If yours has one, put the same command text there. Publish a new version afterwards. orca-feishu does not read menu events: the text arrives as an ordinary private message.

## Uninstall

Stop the process with Ctrl-C, or stop and remove the service:

```bash
systemctl --user disable --now orca-feishu.service
rm ~/.config/systemd/user/orca-feishu.service
npm uninstall -g orca-feishu
```

Stopping orca-feishu does not affect any agent or terminal in Orca. It does not delete the state file or the `jobs/` directory next to it. Delete `~/.orca-feishu/` yourself if you want them gone.

## Official Feishu documents

These pages are maintained by Feishu and can change.

- [App configuration instructions](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US): bot, permission, event and callback setup.
- [How to obtain Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [Update sent message card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch): permissions and update limits.
- [Card callback communication](https://open.feishu.cn/document/feishu-cards/card-callback-communication): the 3-second response limit.
