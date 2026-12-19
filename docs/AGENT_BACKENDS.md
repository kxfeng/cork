# Agent backends

Cork drives coding agents through a structured protocol instead of a terminal
UI. Each agent product is one *backend* behind a common interface; everything
above it — chats, commands, dialogs, autopilot, the web view — talks only to
that interface.

Supported backends: `claude` (Claude Code via the Agent SDK) and `codex`
(Codex via app-server). The tmux/TUI runtime is removed.

## Why

The TUI runtime read Claude Code's screen to find dialogs, walked pickers with
arrow keys, typed slash commands into a pane and waited on a startup handshake.
Each of those broke when the TUI changed. Both vendors' own apps drive their
CLI through a structured protocol; cork does the same.

## Layering

```
chat channels (Lark / Slack / Telegram)
        │
dispatcher / commands / web / autopilot      ← unchanged contract
        │
SessionManager                               ← owns cork sessions, queues, routing
        │
src/agent: AgentBackend → AgentSession       ← this document
        │
claude backend          codex backend
(Agent SDK → claude)    (app-server JSON-RPC → codex)
```

## Interface (`src/agent/types.ts`)

Everything cork does with an agent goes through this interface; nothing
outside `src/agent/` runs an agent's CLI or reads its files.

A backend creates sessions, and answers for a conversation it is not running:

- `start(opts)`: a new conversation, or `resume` an existing one by its
  backend id (Claude session id / Codex thread id).
- `opts` carries the workspace, extra readable directories, the model,
  permission mode, environment, and the cork MCP server to attach.
- `canResume(id, workspace, used)`: whether that conversation can be picked up.
- `conversationInfo(id, workspace)`: its log on disk, when it last moved, and
  the context usage (model, tokens on the last request, window) — read without
  starting it. `/status`, `cork session list`, the web view's history, the
  autopilot evaluator's transcript and the restart wake-up all come from here.
- `permissionModes`, `fullAccessMode`: the agent's own permission modes (id,
  label, hint) and the one in which nothing asks. Cork has no modes of its
  own; the config, the web view's menu and `setPermissionMode` use these ids.
- `historyItems(row)`: what one row of that log shows — something said, the
  model's text, a tool call, a note — as `HistoryItem`s (`src/agent/history.ts`).
  The web view pages through the file and draws these; it knows no log format.
- `judgeCommand(request)`: the one-shot, read-only CLI run that answers a
  question with JSON against a schema (the autopilot evaluator), and how to
  read its answer.

### Adding an agent

1. `AGENT_KINDS` and `AGENTS` (name, CLI) in `src/agent/types.ts`.
2. A backend and session implementing the interface (its log's rows included:
   `historyItems`), and its entry in `BACKENDS` (`src/agent/index.ts`).
3. Its evaluator model in `EVALUATOR_MODEL` (`session/manager.ts`) and config.

The `Record<AgentKind, …>` tables do not compile until the new kind has an
entry, so none of them is missed; `/new <agent>`, the web view's agent choice
and the PATH the CLIs are found on follow from the list.

A session exposes:

- `send(text)`: a user message. Queued by the backend while a turn runs.
- `interrupt()`, `setModel(id)`, `listModels()`, `setEffort(level)`,
  `setPermissionMode(mode)`, `compact()`, `close()`.
- `close()` ends the session's work as quitting the agent's own TUI would:
  Claude's CLI process exits; Codex interrupts a turn in progress, then
  unsubscribes from the thread (the shared daemon would otherwise run the turn
  to its end). A shell command the turn already started is not killed — the
  app-server has no call for that — but the turn takes no further step.
- `id`: the backend's conversation id, persisted so the conversation resumes.
- `transcriptPath()`: where the backend writes its own log (may be null).
- `enableRemote(name)`: optional; make the session visible in the vendor's
  remote apps. Returns a URL or null when unsupported.
- `capabilities`: which of the optional operations exist.

and emits events:

| event | payload |
|---|---|
| `turnStarted` | – |
| `text` | assistant text (final, per message) |
| `toolUse` | tool name, short input summary |
| `turnCompleted` | context tokens, model, outcome (done / interrupted / failed), and for a failure: `cutOff` (safe to retry) or `needsUser` (billing, login) |
| `request` | an `AgentRequest` that needs a person (below) |
| `requestResolved` | id: no longer pending (answered, withdrawn, or lost) |
| `compacted` | tokens before/after, if known |
| `model` | the model in use changed |
| `error` | message; `fatal` when the session is gone |
| `exited` | the process ended |

## Dialogs: `AgentRequest`

Every prompt that needs a person — a permission, a question, anything else a
backend surfaces — becomes one shape:

```ts
{
  id: string,
  title: string,
  detail: string,           // command, files, or context (short)
  questions: [{             // usually one; Claude/Codex questions can be several
    prompt: string,
    options: [{ label: string, hint?: string }],
    multiSelect: boolean,
    allowsText: boolean,    // a free-text answer is accepted
  }],
}
```

The answer is, per question, the picked option indexes or free text; or a
cancel. Cork does not know what an option means: each backend builds its own
options and translates the pick back into its protocol. For example, a Claude
permission offers Allow / Allow always (with the suggested rule) / Deny; a
Codex command approval offers Allow / Allow for this session / Always allow
commands with this prefix (when Codex proposes one) / Deny.

### Answering

Every surface ends at one call, `SessionManager.answerRequest(key, id,
RequestAnswer)`; how the answer is collected is the surface's business.

- Chat, as text (`session/requests.ts`): the request is posted with its
  detail, questions and numbered options in one code block, and answered in one message —
  `/pick 2`, `/pick 1,3` (multi-select), `/pick text …` (free text; plain
  text also works where options are not required), `/pick esc` (cancel).
  Several questions: one answer each, in order, separated by `;`
  (`/pick 2; 1,3; text blue`). `/pick` answers the oldest pending request.
- Chat, as a card (Lark, `channels/lark/request-card.ts`): a channel with
  `sendRequest` posts the request with controls — one button per option for a
  single choice, otherwise a form (select, multi-select, text input, Submit) —
  plus Cancel and the `/pick` line. A click arrives as `card.action.trigger`
  over the same long connection; only an owner's click counts, and the
  callback's response replaces the card with the outcome. A request settled
  any other way (`/pick`, the web view, withdrawn) gets its card updated too.
  Needs the app's card callback subscribed in the Lark console (long
  connection, `card.action.trigger`). The same callback serves menus
  (`Channel.sendMenu`): `/model` sends a form with a model select (by model id) and
  an effort select, both on the current values, and Apply runs
  `/model <id> <effort>` as if the owner had typed it. Cards carry no typing
  hints: `/model …` and `/pick` still work, unadvertised.
- Web view: a card per pending request (`/api/session/requests`, answered
  with `/api/session/answer`).

The agent waits without a timeout. A request answered or withdrawn elsewhere
is simply no longer pending; nothing is posted about it.

Requests are posted where owner notices go (`ownerNotices` chats).


## The cork MCP server

Replies still go out through cork's MCP server (`src/channel-mcp`), started per
session by the backend. It reaches the daemon over the existing Unix socket,
reconnecting for as long as it lives (a Codex thread outlives a cork restart),
and identifies its session by the `CORK_SESSION_KEY` in the MCP server's own
`env` entry — set per server, so a shared Codex daemon does not mix them up.

- Claude: `mcpServers` in the SDK options.
- Codex: per-thread `config` overrides on `thread/start` / `thread/resume`
  (`mcp_servers.cork-channel.*`, `default_tools_approval_mode = "approve"`).
  Nothing is written to the user's Codex config. The chat instructions are
  also passed as `developerInstructions`.

Incoming chat messages are sent as user turns, wrapped in the same
`<channel source="cork-channel" …>` tag the model already knows.

When a turn that took a chat message ends without a reply, the session watcher
(`session/watcher.ts`) reminds the model once, then clears the acks. "Replied"
is what the daemon saw arrive on the socket, not a tool event, so it holds for
any agent. The same watcher runs autopilot (nudges, self-checks, compaction
notes, restarts) from the event stream.

## Backends

### claude

- `@anthropic-ai/claude-agent-sdk` `query()` in streaming-input mode, running
  the user's own `claude` binary (`pathToClaudeCodeExecutable`), so the
  subscription login is used.
- `canUseTool` → `request` events.
- `setModel`, `applyFlagSettings({effortLevel})`, `setPermissionMode`,
  `interrupt`, `supportedModels`.
- `/compact` is sent as a message; `compact_boundary` → `compacted`.
- The PreCompact hook stays, through a settings file passed to the CLI.
- Remote: `enableRemoteControl(true, name)` exists at runtime but is not in the
  SDK's types (anthropics/claude-agent-sdk-typescript#460). Feature-detected;
  on unless `agent.claude.remoteControl` is false. Cork reads none of the
  user's Claude settings itself, and sets no effort level.
- Transcript: `~/.claude/projects/<slug>/<session>.jsonl`, as before.

### codex

- Codex's managed app-server daemon
  (`~/.codex/app-server-control/app-server-control.sock`, WebSocket over a
  Unix socket), started with `codex app-server daemon start` when it is not
  running. Sessions are then visible to Codex's remote apps when the user has
  turned remote control on; cork never changes that setting.
  `codex.useDaemon: false` runs a private `codex app-server` over stdio
  instead.
- One thread per cork session; `thread/start`, `thread/resume`, `turn/start`,
  `turn/steer` while a turn runs, `turn/interrupt`, `model/list`,
  `thread/compact/start`.
- Approval and question server-requests → `request` events. In Codex's default
  collaboration mode questions are asked as plain text, so they arrive as an
  ordinary reply and the next message answers them.
- After a disconnect or daemon restart cork reconnects and resumes each bound
  thread (a thread has one writer at a time; Codex enforces it).
- Transcript: the thread's rollout file. A running thread names it in
  `thread/start|resume`; for a stopped one, `thread/read` returns its `path`
  and `updatedAt` without loading it (`conversationInfo`) — cork never works
  the path out under `~/.codex` itself.

## Configuration

```jsonc
"agent": {
  "default": "claude",                 // backend for new sessions
  "claude": { "remoteControl": true },
  "codex":  { "useDaemon": true }
}
```

Each backend's starting mode is `agent.<kind>.permissionMode`, one of that backend's own `permissionModes` (its `fullAccessMode` unless set). A
session records its backend in `session.json` (`agent`), defaulting to
`claude` for existing records, which resume by their stored session id.

## Commands

`/pick`, `/model [n|name] [effort]`, `/compact`, `/exit`, `/status` work for every
agent. `/reset [claude|codex] [workspace]` starts the chat over in a new
conversation, switching agent or workspace when named. `/new [claude|codex] <title>` creates a group for one task with a session
on the default or named agent. `/screen` is gone.

## What went away

tmux and its server, the Channels flag and startup handshake, startup-dialog
answering, screen reading (`dialog.ts`, `model-picker.ts`), keypress
interruption, `/screen`, the web terminal (the web view keeps its chat mode
and gains a message box and request cards), the Stop hook.

## Migration

Records keep their keys and Claude session ids; a record without `agent` is a
Claude session. On first start the new daemon ends the tmux server an older
cork left behind; each session resumes under the new runtime on its next
message.
