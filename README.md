# Cork

> Bridge IM chats to coding agents (Claude Code, Codex), one persistent session per chat.

Cork is a macOS/Linux daemon that turns a Lark/Feishu, Telegram, or Slack bot into a remote front‑end for [Claude Code](https://www.anthropic.com/claude-code) or [Codex](https://openai.com/codex). Every chat (DM or group) gets its own long‑lived agent session, so the conversation survives restarts, and the web view shows each conversation and lets you talk to it.

```
You ── IM bot ──▶ cork daemon ──▶ agent session (per chat)
                                   ├─ Claude Code (Agent SDK → your `claude` CLI)
                                   └─ Codex (app-server)
```

## Status

Early/personal use. Claude sessions run your own `claude` CLI through the Agent SDK, so they use whatever that CLI is signed in with. Codex sessions run in Codex's app-server daemon, started if it is not running.

## Requirements

- **macOS or Linux** — the daemon runs under `launchd` (macOS) or `systemd --user` (Linux; run `loginctl enable-linger $USER` once so it survives logout)
- **Node.js 22+** and **pnpm**
- The **`claude`** CLI on `PATH` (Claude Code installed and signed in), and/or the **`codex`** CLI for Codex sessions
- A bot on the IM service you want to use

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

### Slack

Create a [Slack app from a manifest](https://docs.slack.dev/app-manifests/) using the YAML below and install it in your workspace.

<details>
<summary>Slack app manifest</summary>

```yaml
display_information:
  name: Cork
features:
  bot_user:
    display_name: Cork
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
oauth_config:
  scopes:
    bot:
      - channels:history
      - channels:read
      - chat:write
      - files:read
      - files:write
      - groups:history
      - groups:read
      - im:history
      - im:read
      - mpim:history
      - mpim:read
      - reactions:write
      - users:read
settings:
  socket_mode_enabled: true
  token_rotation_enabled: false
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
      - message.im
      - message.mpim
      - member_joined_channel
      - member_left_channel
```

</details>

#### Configure Cork

Run `cork setup slack` and enter these three values in order:

1. **Bot User OAuth Token** (`xoxb-…`) from **OAuth & Permissions** after installing the app.
2. **App-Level Token** (`xapp-…`) from **Basic Information → App-Level Tokens**, generated with the `connections:write` scope.
3. **Your Slack Member ID** from your own Slack profile under **More → Copy member ID**. Cork saves this member as the owner.

#### Start the Slack channel

Run `cork start`, or `cork restart` if the daemon is already running.

In the bot's **Messages** tab, send `!status` to check the session. In a channel, invite the bot and send `@Cork !status`. Slack uses a leading slash for its own command picker, so run Cork commands with `!`, such as `!new`. Commands after a bot mention also accept a slash, as in `@Cork /status`. To process messages without a mention in a channel, send `@Cork !mention-off` as an owner. Slack pushes new messages over Socket Mode once the bot joins the conversation.

By default, channel and thread messages share the channel's Cork session. A plain reply goes to the main channel; quoting a recently received thread message sends the reply back to that thread. On a cache miss (for example after a daemon restart), Cork quotes the message in the main channel instead. Set `channels.slack.threadSessions` to `true` for a separate session per thread. To place an image between paragraphs, put `![Caption](/absolute/image.png)` or `![Caption](https://example.com/image.png)` on its own line. Cork uploads local PNG, JPEG, and GIF images with `files:write` and inserts them as Slack image blocks without creating public links. Wrap paths with spaces in angle brackets: `![Caption](</absolute/my image.png>)`. Pass paths in `files` to send images, videos, or documents as separate attachments after the reply.

```bash
cork send --channel slack --chat C0123456789 --files ./image.png ./clip.mp4 ./report.pdf
```

Add `--text` for a message alongside the attachments. The Slack setting `ackReaction` defaults to `"eyes"`. Set it to `""` to disable the acknowledgment reaction.

The bot adds 👀 while handling a message and removes it when the turn ends. If you added `reactions:write` to an existing Slack app, reinstall it to grant that scope.

When Cork starts a session in `bypassPermissions` mode, it accepts Claude Code's one-time startup confirmation. After the session connects, chats with owner notices enabled can receive interactive prompts and answer them with `!pick` in Slack.

## Commands

### CLI

| Command | What it does |
| ------- | ------------ |
| `cork setup [lark\|telegram\|slack]` | Configure a channel and the default workspace |
| `cork start` / `stop` / `restart` | Run the daemon under the platform service manager (`--foreground` for debugging) |
| `cork status` | Daemon state and session count |
| `cork session list` | Sessions: chat, agent, workspace, context |
| `cork link` / `unlink` | Let one session answer another chat too, or give that chat its own session back |

### In‑chat slash commands

Handled by the daemon, not by Claude, and only for **owners**:

| Command | Effect |
| ------- | ------ |
| `/status` | This chat's session state |
| `/new [claude\|codex] <title>` | Create a new group for one task, with you in it and a session on the default (or named) agent that answers without `@bot`. Lark and Slack (needs the bot scope `groups:write`) |
| `/model [name\|n] [effort]` | List models, or switch this session's model and/or reasoning effort |
| `/compact` | Compact the conversation now |
| `/exit` | End this session's agent; the next message resumes it |
| `/reset [claude\|codex] [workspace]` | Start this chat over in a new conversation, optionally on another agent or in another workspace (an absolute or `~/` path, created if missing). The chat's settings stay; the old conversation is left where its agent keeps it |
| `/pick …` | Answer what the agent is asking (a permission, a question): `/pick 2`, `/pick 1,3`, `/pick text …`, `/pick esc`; several questions separated by `;` |
| `/mention-on` / `/mention-off` | Whether a group needs `@bot` |
| `/allow @someone` / `/disallow @someone` | Let people or bots talk to the bot in this chat |

People let in by `/allow` or the `allows` config can talk to the bot but not command it; the agent sees them as a `guest` and asks the owner before anything risky. Everyone else is turned away.

In the web session list, click the **•••** menu or right-click a row and choose **Switch to Codex** or **Switch to Claude**. This starts a new conversation in the same session and workspace. The previous transcript stays on disk. Finish the current turn and stop autopilot before switching.

### Your own slash commands

An executable in `~/.cork/commands` becomes a command named after the file — `~/.cork/commands/deploy` answers `/deploy`, runs in the daemon without a model turn, and its stdout is posted back. `chmod +x` and it is live. The `cork` skill injected into every session describes the contract, so asking Claude to write one works. Built-in commands win over a script of the same name, except `/new`: a `new` script replaces the built-in.

Scripts can use the local web API with the token in `~/.cork/web-token` as a Bearer token. `GET /api/session/status?session=<CORK_SESSION_KEY>` returns the agent, sessionId, workspace and available transcript path. `POST /api/session/agent` takes JSON with `session` (the Cork key), `agent`, and optionally `ifSessionId` to avoid resetting a changed conversation. It starts a fresh conversation using the same reset operation as `/reset`. `POST /api/session/send` takes `session` and `text` for direct agent input. Script stdout remains a chat reply.

## Configuration

State lives under `~/.cork/`: `config.json` (created by `cork setup`), `env` (extra `KEY=VALUE` env vars for every Claude session, read when a session starts), `sessions/`, `commands/` and `logs/cork.log`.

```json
{
  "defaultWorkspace": "~/Workspace",
  "claude": { "idleStopHours": 4 },
  "agent": {
    "default": "claude",
    "claude": { "remoteControl": true, "permissionMode": "bypassPermissions" },
    "codex": { "useDaemon": true, "permissionMode": "fullAccess" }
  },
  "channels": {
    "lark": { "appId": "...", "appSecret": "...", "domain": "feishu", "owners": ["ou_..."], "allows": ["ou_..."] }
  }
}
```

- `channels.slack.threadSessions` and `channels.lark.threadSessions` — default to `false`: thread messages share the main chat's session, but the model still sees their thread ID. A plain model reply goes to the main chat; to reply in a thread, quote a message received inside it. Set to `true` to give each thread its own session instead. Changing this setting does not delete or merge existing sessions. Telegram topics are unchanged.
- `idleStopHours` — stop a session nothing has happened in for this long (`0` never); the next message resumes it.
- `agent.<agent>.permissionMode` — the mode that agent's sessions start in, named as the agent names it. Claude: `auto`, `default` (Manual), `acceptEdits`, `plan`, `bypassPermissions`. Codex: `askForApproval`, `approveForMe`, `fullAccess`. Unset, it is the agent's full-access mode (`bypassPermissions` / `fullAccess`); a value that is not one of the agent's modes is logged as an error and treated as unset. In any other mode the agent asks before acting; the question is posted to chats with owner notices and answered with `/pick` (or in the web view). Cork's own tools never ask. The web view can change a running session's mode until it restarts.
- `agent.default` — the agent new sessions run. `agent.claude.remoteControl` (on by default) makes Claude sessions visible in the Claude apps; `false` turns it off. Cork does not read Claude's own settings, and sets no effort level: the agent's default applies. `agent.codex.useDaemon: false` runs a private Codex app-server instead of Codex's shared daemon.
- `owners` — may talk to the bot and run its commands. `allows` — may talk to it in every chat (`"*"` for anyone), served only in groups that have an owner in them.
- `channels.lark.defaultMentionRequired` and `channels.slack.defaultMentionRequired` — set either to `false` to let new group sessions respond without an `@mention`. Each defaults to `true`. Existing sessions keep their saved setting. `cork session create --mentionRequired true|false` overrides the default, and `/mention-on` or `/mention-off` (Slack `!mention-on` or `!mention-off`) changes it for the current chat. Threads follow their parent group's mention setting.

Set a default model in `~/.claude/settings.json`, not with `ANTHROPIC_MODEL` in `env`, which would rewrite every existing session's model on restart.

## How it works

Cork connects to Lark and Slack over WebSocket, and to Telegram through the Bot API. Each chat's messages start or resume its agent session — Claude Code through the Agent SDK, or a Codex thread through its app-server — and are sent to it as user messages. The agent replies through cork's MCP server, which reaches the daemon over a Unix socket. The design is in [DESIGN.md](./DESIGN.md) and [docs/AGENT_BACKENDS.md](./docs/AGENT_BACKENDS.md).

## Troubleshooting

- **No sessions, bot silent** — check `~/.cork/logs/cork.log`; usually a rotated app secret, or the bot is not in the chat.
- **Silent in a group** — check its mention setting with `/status` (Slack `!status`).
- **The agent never starts** (`did not start within`) — check `~/.cork/logs/cork.log`; usually the `claude` or `codex` CLI is missing from the login shell's `PATH` or not signed in.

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
