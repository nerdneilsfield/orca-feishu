<p align="center">
  <img src="docs/assets/logo.svg" alt="orca-feishu: Drive Orca agents from Feishu/Lark" width="480">
</p>

**English** | [简体中文](docs/zh-CN/README.md)

# orca-feishu

orca-feishu is a Node process that lets you drive the coding agents running in [Orca](https://github.com/stablyai/orca) terminals from a private chat in Feishu or Lark.

## Why it exists

Orca's desktop app often runs on a laptop that is closed most of the time, while the workspaces and agents live on a server, inside `orcad`, Orca's headless runtime. orca-feishu runs on that server next to `orcad`. It talks to Orca through the `orca-ide` CLI, so it works with the laptop shut. You use your phone to see what an agent is doing, answer it, and start the next job.

## Features

- Lists workspaces and their terminals as cards. Pick one terminal, and your text messages go to it.
- Opens terminals, starts agent CLIs (claude, codex, and others), creates workspaces, and closes terminals from chat.
- Keeps one reply card per turn up to date while the agent works, and sends a short message when the turn is done.
- When an agent waits for input, shows the terminal screen with key buttons: 1 to 4, arrows, Tab, Enter, y, n, Esc.
- Handles messages sent while the agent is busy in one of three ways: queue them, send them straight in, or interrupt first.
- Tells you when a terminal you are not bound to finishes a turn or waits for input, with a button to switch to it.
- Shows the recent conversation (`/history`), an overview of Orca and the host (`/overview`), and runs shell commands on the host (`/shell`) with a confirmation step for dangerous ones.
- Serves exactly one Feishu/Lark user, in a private chat only. Works with Feishu (China) and Lark (international).

> **Status:** experimental. The Orca side has been run against a real `orcad` with a stand-in for the Feishu/Lark connection. The Feishu/Lark side (a real app, real messages, card buttons) has not been run end to end.

## Requirements

- A machine with Orca installed and `orcad` running. The Orca desktop app does not need to be open.
- Node.js 22 or later and npm.
- A Feishu or Lark account that can create a custom (self-built) app, and its App ID, App Secret and your open_id.

## Quick start

```bash
git clone https://github.com/nerdneilsfield/orca-feishu.git
cd orca-feishu
npm install

export FEISHU_APP_ID=<App ID>
export FEISHU_APP_SECRET=<App Secret>
export FEISHU_OWNER_OPEN_ID=<your open_id>
# Lark (international) only: export FEISHU_DOMAIN=lark

npm start
```

Then send any message to the bot in a private chat. It answers with a card for choosing a workspace. The [setup guide](docs/en/setup.md) covers creating the Feishu/Lark app, permissions, subscriptions and running under systemd.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | yes | | App ID of the Feishu/Lark app |
| `FEISHU_APP_SECRET` | yes | | App Secret of the app |
| `FEISHU_OWNER_OPEN_ID` | yes | | open_id of the one user the bot serves |
| `FEISHU_DOMAIN` | no | Feishu (China) | `lark` for Lark, or a full URL for a private deployment |
| `ORCA_CLI` | no | `~/.orca/cli/bin/orca-ide` | Path of the `orca-ide` CLI |
| `STATE_FILE` | no | `~/.orca-feishu/state.json` | Where the state is saved |

The [reference](docs/en/reference.md) describes every variable, command, card and limit.

## Documentation

- [Setup guide](docs/en/setup.md): Feishu/Lark app, installation, systemd, first conversation, troubleshooting.
- [Reference](docs/en/reference.md): configuration, commands, cards, queue rules, state file, known limits.

## Derived from

orca-feishu is derived from [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu). It keeps the chat interaction and replaces everything below it.

## License

MIT. See [LICENSE](LICENSE).
