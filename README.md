# Cork

> Bridge Lark/Feishu chats to Claude Code, one persistent session per chat.

Cork is a macOS/Linux daemon that turns a Lark/Feishu bot into a remote front‑end for [Claude Code](https://www.anthropic.com/claude-code). Every chat (DM or group) gets its own long‑lived `claude` process running in a `tmux` session, so the conversation survives restarts and you can attach a real terminal whenever you want to look over its shoulder.

```
You ── Lark/Feishu ──▶ cork daemon ──▶ tmux ──▶ claude code (per chat)
```

## Status

Early/personal use. Cork relies on the experimental Claude Code [channel](https://docs.claude.com/en/docs/claude-code/channels) protocol via `--dangerously-load-development-channels`, which may break when channels graduate out of research preview. Only the Lark/Feishu adapter ships today.

## Requirements

- **macOS or Linux** — the daemon runs under `launchd` (macOS) or `systemd --user` (Linux; run `loginctl enable-linger $USER` once so it survives logout)
- **Node.js 22+** and **pnpm**
- **`tmux`** and the **`claude`** CLI on `PATH` (Claude Code installed and signed in)
- A Feishu or Lark account that can register a personal bot

## Install

```bash
pnpm add -g --allow-build=cork github:kxfeng/cork
```

`--allow-build=cork` is needed because pnpm 10+ blocks build scripts of git-hosted packages. Re-run the same command to upgrade.

## Quick start

```bash
cork setup        # interactive: QR‑code login + Lark bot creation
cork start        # background daemon
cork status       # check daemon
cork session list # sessions, with the command to attach each one's terminal
```

Then `@‑mention` your bot in Lark and it replies with whatever Claude says back.

## Commands

### CLI

| Command | What it does |
| ------- | ------------ |
| `cork setup` | Configure the default workspace and log the Lark bot in |
| `cork start` / `stop` / `restart` | Run the daemon under the platform service manager (`--foreground` for debugging) |
| `cork status` | Daemon state and session count |
| `cork session list` | Sessions: chat, workspace, Claude context, `tmux attach` command |
| `cork link` / `unlink` | Let one session answer another chat too, or give that chat its own session back |

### In‑chat slash commands

Handled by the daemon, not by Claude, and only for **owners**:

| Command | Effect |
| ------- | ------ |
| `/status` | This chat's session state |
| `/new [path]` | Start a fresh Claude session, optionally in another directory |
| `/model [name\|n]` | List models, or switch this session only |
| `/compact [instructions]` | Compact the conversation now |
| `/exit` | End this session's Claude; the next message resumes it |
| `/pick <n>` / `/pick esc` | Answer a dialog Claude is showing |
| `/screen` | Send the visible tmux pane as a PNG to this Lark chat or thread. Does not start a stopped session. |
| `/mention-on` / `/mention-off` | Whether a group needs `@bot` |
| `/allow @someone` / `/disallow @someone` | Let people or bots talk to the bot in this chat |

People let in by `/allow` or the `allows` config can talk to the bot but not command it; Claude sees them as a `guest` and asks the owner before anything risky. Everyone else is turned away.

### Your own slash commands

An executable in `~/.cork/commands` becomes a command named after the file — `~/.cork/commands/deploy` answers `/deploy`, runs in the daemon without a model turn, and its stdout is posted back. `chmod +x` and it is live. The `cork` skill injected into every session describes the contract, so asking Claude to write one works.

## Configuration

State lives under `~/.cork/`: `config.json` (created by `cork setup`), `env` (extra `KEY=VALUE` env vars for every Claude session, read on `cork restart`), `sessions/`, `commands/` and `logs/cork.log`.

```json
{
  "defaultWorkspace": "~/Workspace",
  "claude": { "permissionMode": "bypassPermissions", "extraArgs": [], "idleStopHours": 4 },
  "channels": {
    "lark": { "appId": "...", "appSecret": "...", "domain": "feishu", "owners": ["ou_..."], "allows": ["ou_..."] }
  }
}
```

- `idleStopHours` — stop a session nothing has happened in for this long (`0` never); the next message resumes it.
- `owners` — may talk to the bot and run its commands. `allows` — may talk to it in every chat (`"*"` for anyone), served only in groups that have an owner in them.

Set a default model in `~/.claude/settings.json`, not with `ANTHROPIC_MODEL` in `env`, which would rewrite every existing session's model on restart.

## How it works

Cork connects to Lark over WebSocket and listens on a Unix socket. Each chat's messages start (or resume) a `claude` in its own `tmux` window, loaded with cork's channel MCP server, which connects back to the socket: Lark → cork → channel MCP → Claude, and replies back the same way. The full design is in [DESIGN.md](./DESIGN.md).

## Troubleshooting

- **No sessions, bot silent** — check `~/.cork/logs/cork.log`; usually a rotated app secret, or the bot is not in the chat.
- **Silent in a group** — groups need an `@‑mention` unless `/mention-off`.
- **Claude never connects** (`session starting timeout`) — attach the session from `cork session list` and look for a stuck dialog.

## Development

```bash
git clone https://github.com/kxfeng/cork.git && cd cork && pnpm boot   # first time
git pull && pnpm boot && cork restart                                # upgrade
pnpm run dev    # tsx, no rebuild
pnpm run test   # vitest
pnpm run build
```

`pnpm boot` installs dependencies, builds `dist/` and links the global `cork` to this checkout. A running cork executes out of `dist/` and picks up a rebuild on `cork restart`.

## License

MIT
