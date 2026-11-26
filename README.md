<p align="center">
  <img src="docs/assets/logo.svg" alt="orca-feishu: Drive Orca agents from Feishu/Lark" width="480">
</p>

**English** | [简体中文](docs/zh-CN/README.md)

# orca-feishu

orca-feishu is a standalone Node process that runs on the same machine as `orcad`, the headless runtime of Orca IDE, and lets one Feishu or Lark user drive the agents in [Orca](https://github.com/stablyai/orca) from a private chat. From the chat you pick a workspace and a session, send prompts, read replies, answer an agent's approval requests and questions, get a message when a turn ends, and run shell commands on the host.

It is meant for this setup: workspaces and agents live in `orcad` on a server, and the Orca desktop app sits on a laptop that is often closed. orca-feishu does not need the desktop app to be online.

> **Status:** experimental. Terminal mode has been run against a real `orcad`, and the Chat-mode RPC was checked on Orca 1.4.268. The Feishu/Lark connection was replaced by a stand-in in those runs, so a real app with real messages and card buttons has not been run end to end.

## Two kinds of agent

orca-feishu drives two kinds of agent in Orca. The picker lists both under the same workspace and you use them the same way. They differ in what the reply card shows and how you answer an agent's prompt.

| | Terminal mode | Chat mode |
| --- | --- | --- |
| What the agent is | An agent CLI (claude, codex, and others) running in an Orca terminal | A structured session hosted by Orca |
| How it is driven | The `orca-ide` CLI | The CLI plus `orcad`'s Unix socket RPC (an undocumented protocol) |
| Reply card | The last 20 lines of the terminal screen | Assistant text and tool calls |
| When the agent needs you | The screen is shown and you answer with key buttons | Approvals and single-choice questions get option buttons |
| Cancel | No cancel button | A "取消" button on the reply card cancels that one turn |
| History | The latest 100 messages | Can be paged back without a fixed limit |

Chat mode depends on the undocumented RPC. When the RPC is unreachable, or does not match the installed Orca version, Chat sessions become read-only: you can still select them and read their history, but you cannot send messages, answer approvals, cancel, or close.

## Requirements

- A machine with Orca installed and `orcad` running. The Orca desktop app does not need to be open.
- Node.js 22 or later, and npm.
- A Feishu or Lark account that can create a custom (self-built) app.

## Shortest path to a running bot

1. In the Feishu/Lark developer console, create a custom app, add the Bot capability, grant the permissions, and collect the App ID, the App Secret and your own open_id. See [Setup](docs/en/setup.md#1-create-the-app).
2. On the machine that runs `orcad`, install globally:

   ```bash
   npm install -g https://github.com/nerdneilsfield/orca-feishu/releases/latest/download/orca-feishu.tgz
   ```

3. Set the environment variables and start. For Lark (international), also set `ORCA_FEISHU_DOMAIN=lark`. You can instead put the variables in a file and load it with `orca-feishu --env-file <path>`.

   ```bash
   export ORCA_FEISHU_APP_ID=<App ID>
   export ORCA_FEISHU_APP_SECRET=<App Secret>
   export ORCA_FEISHU_OWNER_OPEN_ID=<your open_id>
   orca-feishu
   ```

4. With the process running, subscribe to the long-connection events and the card callback in the developer console, and publish the app version. See [Setup](docs/en/setup.md#5-turn-on-the-long-connection-and-subscribe).
5. Open a private chat with the bot in Feishu/Lark and send any text. The bot answers with a card titled "Orca · 选择 workspace".

## Documentation

- [Setup](docs/en/setup.md): create the Feishu/Lark app, install, configure, first conversation, systemd, upgrade.
- [Usage](docs/en/usage.md): tasks in order: pick a session, send messages, answer prompts, cancel, read history, manage terminals and Chats, run shell commands.
- [Reference](docs/en/reference.md): environment variables, commands, cards and buttons, queue rules, reply texts, the state file, the differences between the two modes, known limits.
- [Troubleshooting](docs/en/troubleshooting.md): find the cause and the fix by symptom.

## Derived from

orca-feishu is derived from [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu). It keeps the chat interaction and replaces everything below it with Orca. This repository is <https://github.com/nerdneilsfield/orca-feishu>.

## License

MIT. See [LICENSE](LICENSE).
