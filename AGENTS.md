# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` points here; keep project guidance in this file only.

## What this project is

orca-feishu lets one Feishu/Lark user drive the coding agents running in [Orca IDE](https://github.com/stablyai/orca) from a private chat: pick a workspace and a terminal, send prompts, watch the reply, answer permission prompts, get told when a turn ends, and run shell commands on the host.

It is a standalone Node process that runs on the same machine as `orcad`, Orca's headless runtime, and controls it through the `orca-ide` CLI with `--json`. It supports two agent kinds: agent CLIs in Orca terminals (driven through the CLI) and Orca-hosted Chat sessions (driven through `orcad`'s Unix socket RPC; the client is `server/orca-rpc.ts`). When the RPC is unavailable or incompatible, Chat falls back to read-only. The owner's Orca desktop app runs on a laptop that is often asleep; this process must not depend on it.

The code was ported from paseo-feishu; the design and the verified facts about the Orca CLI are in `docs/plans/2026-11-24-orca-port.md`.

## Requirements from the owner

- Keep the existing architecture and the chat interaction (commands, cards, two-level picker, message queue, live reply card, notifications, `/shell`). Replace Paseo with Orca underneath; do not redesign the Feishu side.
- Managing several workspaces and several terminals from chat must be convenient. This is the main feature Orca adds over the Paseo version.
- Orca can do less than Paseo in places, and the owner accepts that: the desktop app comes first and Feishu is a temporary phone remote. Say what is missing in the plan's gap table and in user-facing text; do not fake it.
- Use a mature, maintained library for anything one exists for. Check its current API (context7 or its source) before using it. Hand-write only when no library fits, and say why. Dependencies may be added or removed freely.
- Reach Orca through the `orca-ide` CLI, and for Chat sessions also through `orcad`'s Unix socket RPC (`server/orca-rpc.ts`; an undocumented protocol, see `docs/plans/2026-11-25-chat-support.md`). Not an Orca plugin (plugins run only in the desktop app and cannot write to or read from terminals on a remote runtime). Terminal-mode agents are CLIs (claude, codex, ...) in Orca terminals; Chat-mode agents are sessions Orca hosts.

## Commands

```bash
npm install
npm run typecheck                         # tsc --noEmit
npm test                                  # vitest run
npm run build                             # tsup: bundle the CLI into dist/cli.js (the published bin)
npm run dev                               # tsx cli.ts, run from source
npx vitest run test/session.test.ts       # one file
npx vitest run test/session.test.ts -t "queue"   # one test by name
```

There is no linter.

The Orca CLI on this machine is `~/.orca/cli/bin/orca-ide`, registered by `orcad` itself and matched to its version. A bare `orca` on Linux is usually the GNOME screen reader. Useful when working on the adapter:

```bash
~/.orca/cli/bin/orca-ide status --json
~/.orca/cli/bin/orca-ide worktree ps --json     # workspaces and their agents in one call (default --limit 200)
~/.orca/cli/bin/orca-ide skills get orca-cli    # the CLI guide for the installed version
```

## Architecture

One Node process holds a long-lived Feishu WebSocket and translates between chat and Orca's agents. The layers, outermost first:

- `index.server.ts` is the entry point. It reads configuration from the environment, builds every component, and shuts them down on SIGINT/SIGTERM.
- `server/channel.ts` owns Feishu: the `@larksuite/channel` connection, owner allowlist, private-chat-only check, card action validation, and the 3-second card callback deadline. It knows nothing about the host.
- `server/session.ts` is the orchestrator. It routes text and card actions, owns the binding (which target the chat is talking to), the picker, the message queue, `/shell`, and every command. It talks to the host only through the port type in `server/contracts.ts`.
- `server/cards.ts` builds Feishu card JSON (schema 2.0). Pure functions; no I/O.
- `server/live-replies.ts` keeps one reply card per turn updated, at most once a second.
- `server/notifications.ts` turns host events (turn ended, needs attention) into chat messages and cards.
- `server/history.ts` serves `/history`.
- `server/store.ts` persists state (binding, dedup table, queue, shell jobs) with a temp-file-plus-rename write. `server/shell.ts` runs detached host shell commands and guards dangerous ones behind a confirmation card. `server/log.ts` redacts secrets.
- The Orca adapter (`server/orca.ts`) is the only file that runs the CLI or knows its JSON. For Chat sessions it goes through `server/orca-rpc.ts`, the only file that talks to `orcad`'s Unix socket RPC.

`server/contracts.ts` is the seam: the port interface, persisted state shape, card action union and card builder signatures. A change to the port or to `PersistedState` touches several files; change the contract first.

How Orca differs from Paseo, which shapes the port:

- In terminal mode the unit the chat binds to is a terminal in a workspace, identified by a handle (`term_<uuid>`) that stops being valid when `orcad` restarts. Paseo's unit was an agent with a stable id. In Chat mode it is a Chat session, identified by its session id.
- There is no event stream. The adapter polls `worktree ps --json` and turns differences between snapshots into status events.
- Pass user-controlled CLI values as one argument, `--text=<value>`. With `--text <value>` the CLI parses a value starting with `--` as another flag (`--help` prints help).
- Agent state is `working`, `waiting`, `blocked` or `done`. `waiting` and `blocked` both mean the CLI is showing a prompt. Orca does not expose the request or an approve/deny call; the answer is a key press sent with `terminal send`.
- Orca's CLI guide tells agents never to type into another agent's terminal or answer its prompts. That rule is for agents. This project relays the owner's own input from their phone, which is the case the guide leaves to a person.

## Tests

Tests are vitest, in `test/`, one file per server module, against hand-written fakes of the channel and the host port. `test/fake-shell.ts` is a helper, not a test. No test touches Feishu or a real host.

## Gotchas

- Feishu card callbacks must be answered within 3 seconds. Anything slow runs after the callback returns and updates the card afterwards.
- Only the configured owner's private chat is served. Do not loosen `channel.ts` checks to make something work.
- `/shell` runs arbitrary commands as the user. The dangerous-command confirmation in `server/shell.ts` is a real guard, not ceremony.
- `.cw/` and `package-lock.json` are git-ignored on purpose.
- Never log or echo Orca's `authToken` (from `orca-runtime.json`). It authenticates every RPC call; `server/orca-rpc.ts` keeps it in a local variable and `server/log.ts` redacts it, and the Feishu chat is not covered by log redaction.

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
