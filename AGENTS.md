# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` points here; keep project guidance in this file only.

## What this project is

orca-feishu lets one Feishu/Lark user drive the coding agents running in [Orca IDE](https://github.com/stablyai/orca) from a private chat: pick a workspace and a terminal, send prompts, watch the reply, answer permission prompts, get told when a turn ends, and run shell commands on the host.

The code started as paseo-feishu, a Paseo daemon plugin. It is being ported to an Orca plugin. Until the port lands, `server/paseo.ts`, `paseo-plugin.json`, `server/shim.ts`, the `@getpaseo/*` dependencies, the README and `docs/` still describe Paseo. The port plan and its progress are in `docs/plans/2026-11-24-orca-port.md`; read it before changing anything on the Orca side.

## Requirements from the owner

- Keep the existing architecture and the chat interaction (commands, cards, two-level picker, message queue, live reply card, notifications, `/shell`). Replace Paseo with Orca underneath; do not redesign the Feishu side.
- Managing several workspaces and several terminals from chat must be convenient. This is the main feature Orca adds over the Paseo version.
- Orca can do less than Paseo in places. Where it does, say so in the plan's gap table and in user-facing text; do not fake the missing behavior.
- Use a mature, maintained library for anything one exists for. Check its current API (context7 or its source) before using it. Hand-write only when no library fits, and say why. Dependencies may be added or removed freely.
- Orca is reached only through its plugin Host API (`trusted-worker` profile). Do not use Orca's internal JSON-RPC socket, its Electron IPC, or its "Chat" agent surface. Agents are CLIs (claude, codex, ...) running in Orca terminals.

## Commands

```bash
npm install
npm run typecheck                         # tsc --noEmit
npm test                                  # vitest run
npx vitest run test/session.test.ts       # one file
npx vitest run test/session.test.ts -t "queue"   # one test by name
```

There is no build step and no linter. Orca transpiles the worker's `.ts` files as it loads them.

Loading the plugin into a running Orca for a real check (the Linux CLI is `orca-ide`; a bare `orca` on Linux is usually the GNOME screen reader):

```bash
orca-ide plugin types .        # writes Orca typings to .orca/types/
orca-ide plugin dev load .     # loads this folder, stays attached and prints worker logs
orca-ide plugin logs
```

## Architecture

One Node process, started by the host, holds a long-lived Feishu WebSocket and translates between chat and the host's agents. The layers, outermost first:

- `index.server.ts` is the entry point. It reads configuration, builds every component, and returns the cleanup the host calls on unload.
- `server/channel.ts` owns Feishu: the `@larksuite/channel` connection, owner allowlist, private-chat-only check, card action validation, and the 3-second card callback deadline. It knows nothing about the host.
- `server/session.ts` is the orchestrator. It routes text and card actions, owns the binding (which target the chat is talking to), the picker, the message queue, `/shell`, and every command. It talks to the host only through the port type in `server/contracts.ts`.
- `server/cards.ts` builds Feishu card JSON (schema 2.0). Pure functions; no I/O.
- `server/live-replies.ts` keeps one reply card per turn updated, at most once a second.
- `server/notifications.ts` turns host events (turn ended, needs attention) into chat messages and cards.
- `server/history.ts` serves `/history`.
- `server/store.ts` persists state (binding, dedup table, queue, shell jobs) with a temp-file-plus-rename write. `server/shell.ts` runs detached host shell commands and guards dangerous ones behind a confirmation card. `server/log.ts` redacts secrets.
- The host adapter (`server/paseo.ts` today, an Orca adapter after the port) is the only file that may import host SDK types.

`server/contracts.ts` is the seam: the port interface, persisted state shape, card action union and card builder signatures. A change to the port or to `PersistedState` touches several files; change the contract first.

How Orca differs from Paseo, which shapes the port:

- The unit the chat binds to is a terminal in a workspace, identified by a terminal id that stops being valid when Orca restarts. Paseo's unit was an agent with a stable id.
- Orca gives terminal text (`terminal.read`, newest 2000 lines, plain text), not a structured timeline. There are no message items, tool-call items, turn ids or cursors.
- Agent state comes from the `agent.status.changed` event and `agents.list`: `working`, `blocked`, `waiting`, `done`. `blocked` means the CLI is showing a prompt; Orca does not expose the request or an approve/deny call. The only way to answer is `terminal.sendText`.
- An Orca worker may be stopped when idle unless the manifest contributes a hook or a status bar item.

## Tests

Tests are vitest, in `test/`, one file per server module, against hand-written fakes of the channel and the host port. `test/fake-shell.ts` is a helper, not a test. No test touches Feishu or a real host.

## Gotchas

- Feishu card callbacks must be answered within 3 seconds. Anything slow runs after the callback returns and updates the card afterwards.
- Only the configured owner's private chat is served. Do not loosen `channel.ts` checks to make something work.
- `/shell` runs arbitrary commands as the user. The dangerous-command confirmation in `server/shell.ts` is a real guard, not ceremony.
- `.cw/` and `package-lock.json` are git-ignored on purpose.

## Counterweight

Coding implementation and modification tasks follow these rules:

1. Do not add an abstraction, dependency, config knob, fallback, retry, cache,
   or compatibility layer without a current requirement, a reachable caller, or
   an observed failure.
2. Do not write a plan, design document, or task list for work whose correct
   diff is already apparent.
3. Do not add a permanent test unless the behavior deserves future protection
   and its expected result comes from outside the implementation.
4. Do not put throwaway scripts, reproducers, or fixtures in the project's test
   tree. Use /tmp or an uncommitted scratch path.
5. Do not drop a security, accessibility, data-loss, or trust-boundary guard in
   pursuit of a smaller diff.

These rules yield to an explicit user request for more process. Language and
framework skills may be combined with them freely. Do not enable a general
planning or orchestration workflow by default.
