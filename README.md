<p align="center">
  <img src="docs/assets/logo.svg" alt="orca-feishu: Orca terminals in Feishu/Lark" width="480">
</p>

**English** | [简体中文](docs/zh-CN/README.md)

# orca-feishu

Drive the coding agents in your [Orca](https://github.com/stablyai/orca) terminals from a Feishu/Lark private chat. Pick a workspace and a terminal, send prompts, read the reply on your phone, answer a prompt that waits for a key press, get told when a turn ends, and run shell commands on the host.

orca-feishu is a standalone Node process. It runs on the same machine as `orcad`, Orca's headless runtime, and controls it through the `orca-ide` CLI. It does not need the Orca desktop app to be open.

> **Status:** experimental. The Orca side has been run against a real `orcad`, with a stand-in for the Feishu/Lark connection. The Feishu/Lark side (a real app, real messages, card buttons) has not yet been run end to end with this version.

## Highlights

- Lists workspaces and their terminals as cards. Pick a terminal, and your text messages go to it.
- Opens terminals, starts agent CLIs (claude, codex, and others) in them, creates workspaces, and closes terminals, all from chat.
- Updates one reply card while the agent works, then sends a short notification when the turn ends.
- Shows the terminal screen with buttons when an agent waits for input: digits, arrows, Tab, Enter, Esc, y and n.
- Queues messages sent while the agent is busy, and sends them one per turn.
- Tells you when another terminal finishes a turn or waits for input, with a button to switch to it.
- Runs host shell commands with `/shell`, and asks for one confirmation before dangerous ones.
- Accepts messages and card clicks from exactly one Feishu/Lark user, in a private chat only.
- Works with both Feishu (China) and Lark (international) through one setting.

## Overview

Orca runs coding agents in terminals inside workspaces. With `orcad` on a server, those agents keep running when the desktop app on your laptop is closed. orca-feishu connects one Feishu/Lark bot to that runtime, so a chat message reaches the terminal you picked.

It is a remote control, not a new agent runtime. It opens or closes a terminal only when you ask it to. Its replies and card labels are in Chinese. Version 0.3 supports one Orca runtime, one bot, and one authorized user.

## Installation

You need:

- `orcad` running on this machine. Orca registers its CLI at `~/.orca/cli/bin/orca-ide` when it starts.
- Node.js 22 or later, and npm.
- A Feishu/Lark custom app. [Setup](docs/en/setup.md) walks you through it.

```bash
git clone <repository URL> orca-feishu
cd orca-feishu
npm install
```

The entry point runs through `tsx`, which `npm install` provides. There is no build step.

## Quick start

Complete the app setup in [Setup](docs/en/setup.md) first. Then:

1. Export the required variables in the shell that starts the bridge. For a service, put them in an environment file instead; see [Setup](docs/en/setup.md#run-as-a-systemd-user-service).

   ```bash
   export FEISHU_APP_ID=<your App ID>
   export FEISHU_APP_SECRET=<your App Secret>
   export FEISHU_OWNER_OPEN_ID=<your open_id, starting with ou_>
   ```

2. Start the bridge.

   ```bash
   npm start
   ```

   The log line `startup.ready` means the bridge is connected to Feishu/Lark.

3. Send any text message to the bot in a private chat. You get the "Orca · 选择 workspace" card, and the message is not forwarded.
4. Open a workspace, choose a terminal, and send text. Send `/help` for the list of commands.

Configuration is read once, at startup. After you change a variable, stop the process and start it again.

If a required variable is missing, the process logs `missing required env: …` and exits with status 1.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | Yes | none | App ID of the Feishu/Lark app |
| `FEISHU_APP_SECRET` | Yes | none | App Secret of the Feishu/Lark app |
| `FEISHU_OWNER_OPEN_ID` | Yes | none | open_id of the one authorized user |
| `FEISHU_DOMAIN` | No | `feishu` | `feishu` for China, `lark` for international, or a full URL for a private deployment |
| `ORCA_CLI` | No | `~/.orca/cli/bin/orca-ide` | Path of the `orca-ide` CLI |
| `STATE_FILE` | No | `~/.orca-feishu/state.json` | Binding, queue and other state. Shell job files go in `jobs/` next to it |

The [reference](docs/en/reference.md) documents every variable, command, card, and limit.

## Documentation

- [Setup](docs/en/setup.md): create the Feishu/Lark app, start the bridge, run it as a systemd user service, and send your first message.
- [Reference](docs/en/reference.md): configuration, chat commands, cards, message handling, state file, logs, and known limits.
- Report problems in the issue tracker of this repository.

## Development

```bash
npm install
npm run typecheck
npm test
```

The tests use fake Orca and Feishu/Lark ports. They check logic only. They do not replace a run against a real app and a real `orcad`.

## License

MIT. See [LICENSE](LICENSE).
