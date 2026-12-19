---
name: cork
description: How cork's user-defined slash commands work — one executable per command under ~/.cork/commands, run by the daemon before a message ever reaches the model — and how one session answers several chats by linking them to it (cork link / cork unlink). Use when asked to add, change, list or debug a cork command (e.g. "add a /deploy command", "what commands do I have", "/foo isn't working"), when a message starting with a slash was expected to be handled and reached you instead, when asked to take over, hand off or split off a chat, or when messages from more than one chat reach you.
---

# Cork commands

Cork bridges Lark and Telegram chats to Claude Code. Alongside its built-in
slash commands it runs **user-defined ones**: one executable per command in
`~/.cork/commands`, named after the command it answers.

```
~/.cork/commands/deploy     →  /deploy
~/.cork/commands/standup    →  /standup
```

The daemon matches these **before** a message reaches the model, so a command
costs one process spawn instead of a whole turn, and behaves the same every
time. **You do not execute these commands** — if a `/name` message reaches you,
the command does not exist, is not executable, or was rejected (see
Troubleshooting).

Your job here is to help the owner **write and maintain** them.

## What a command receives

**`$1`** — everything typed after the command, as one string. `/deploy my
service` gives `$1 = "my service"`. It is not split on spaces, so no quoting
games.

**Environment** — the message context, ready to use:

```
CORK_CHANNEL      lark | telegram
CORK_CHAT_ID      the chat it was sent in
CORK_CHAT_TYPE    p2p | group
CORK_CHAT_NAME    display name of that chat
CORK_THREAD_ID    thread id, empty outside a thread
CORK_SENDER_ID    who sent it (Lark open id)
CORK_MESSAGE_ID   the triggering message
CORK_SESSION_KEY  cork's key for this session
CORK_WORKSPACE    that session's workspace
CORK_TEXT         the full message text
```

**stdin** — the whole message as JSON, for fields the variables above do not
name.

**cwd** — the session's workspace.

## What a command returns

- **stdout** → posted back to the chat as Markdown. In a thread, it answers in
  that thread.
- **empty stdout** → nothing is posted at all. This is the right shape for a
  command whose result is elsewhere — it created a group, or already spoke
  through `cork send` — and keeps it from adding noise to the chat it was sent
  from. The ack reaction appearing and clearing is the only trace it leaves.
- **non-zero exit** → cork posts the tail of stderr behind a ❌, or the exit
  code if the command wrote nothing. So write the message you want the user to
  see to stderr, and exit non-zero.
- **stderr** → goes to `~/.cork/logs/cork.log` either way.

A condition that is not an error — "this only works on Lark" — reads better as
stdout with exit 0: it is posted as plain text, with no ❌.

Limits: 60s, then the command and anything it spawned are killed; stdout over
8KB is truncated.

## Writing one

```sh
#!/bin/sh
# description: one line saying what this does
set -eu

[ -n "${1:-}" ] || { echo "usage: /example <arg>" >&2; exit 2; }
echo "Ran for $1 in $CORK_CHAT_NAME"
```

Then `chmod +x ~/.cork/commands/example`. It is live immediately — no restart.

Rules that will otherwise bite:

- **The name is the filename**: lowercase letters, digits and hyphens, no
  extension. `deploy.sh` answers `/deploy.sh`, which is not what anyone wants.
- **Must be executable and not writable by others**, or cork ignores it (it
  runs as the daemon user).
- **Built-ins win**, with one exception. `/status`, `/mention-off`,
  `/mention-on`, `/pick`, `/model`, `/compact`, `/exit`, `/reset`, `/allow`,
  `/disallow`, `/autopilot` are matched first; a script by those names is
  dead weight. `/new` is the exception: a script named `new` replaces the
  built-in (which creates a group for one task), for an owner who wants their
  own naming, greeting or setup.
- **PATH is a snapshot** taken when cork was installed (it lives in the launchd
  plist), not your shell's live PATH. A tool installed later may not be on it —
  prefer absolute paths, or check the plist before assuming.
- **Long work should not block.** The command holds that chat's queue while it
  runs. Kick off anything slow in the background and report progress with
  `cork send`.

## Useful from inside a command

- `cork send --chat <id> --channel <ch> [--text <text>] [--files <path...>] [--at <open_id>]`
  — post text, local attachments (including images and videos), or both.
- `cork allow|disallow --chat <id> <open_id|*>...` — who may talk to the bot
  in that chat (not command it), live without a restart; posts nothing.
- `cork session create --chat <id> --channel <ch> [--workspace <dir>]
  [--chatName <name>] [--ownerNotices true|false] [--mentionRequired true|false]` — warm
  an agent session for a chat. A new group uses the channel's mention default
  when `--mentionRequired` is omitted. By default the name is the chat's title
  and owner notices go to the owner. Pass `--ownerNotices true`
  only for a chat made for the owner's own work, like one made by `/new`; in a chat
  others are in, they expose what you are doing.

Both return immediately; the daemon does the work.

## Chats linked to a session

A chat can be **linked** to another chat's session: its messages then go to
that session, and the chat runs no Claude of its own. One session can so answer
several chats. Its settings (whether an @mention is needed, who may talk) still
come from the chat itself, and so does `role`: an owner is an owner anywhere.

- Each message's `chatId` / `chatName` say which chat it came from. Answer it
  there: pass that `chatId` to the reply tool (leave it out for your own chat).
  A quote (`replyToMessageId`) must be in the chat you name. Quote the message
  you are answering: a reply to one in a thread lands in that thread only by
  quoting it, and goes to the chat's main conversation otherwise.
- A message in a thread carries `threadId`. A linked chat's threads come with
  no history; read the thread's when you need its background.
- Keep chats apart: what was said in one chat — your own included — is not
  repeated in another unless the owner asks for it.
- In a linked chat no slash command runs, not even an owner's; it reaches you as
  text. If the owner asks there to handle the chat separately, that is
  `cork unlink`.
- Change a link only when the owner asks or agrees.
- When a chat has just been linked to you, read its recent history first to
  learn the background, and by default say nothing in it.
- A message another agent sends you with SendMessage is not a message in any
  chat: act on what it says — background to note, or something to do in a chat
  you choose — and do not post in a chat just to acknowledge it.

```
cork link --chat <chat id> --to <session id> [--channel lark]
cork unlink --chat <chat id> [--channel lark]
```

- `--chat` is the chat's id on the channel (`oc_…` on Lark); it need not have a
  session, and the bot need not be in it yet.
- `--to` is a cork session id from `cork session list` — your own is
  `$CORK_SESSION_KEY`. One level only: a linked chat cannot be a target, a chat
  others are linked to cannot be linked, a direct message is never linked, and
  both ends are on the same channel.
- `cork unlink` gives the chat its own session again — the one it had before, if
  any — and starts it. Hand it any background the chat's history does not show
  with SendMessage once it is up.
- Both print the result and exit non-zero with the reason when refused.
  `cork session list` shows `Linked to:` on a linked chat and `Linked chats:` on
  the session they go to.

## Listing what exists

`ls -l ~/.cork/commands` — the `# description:` line near the top of each file
says what it does.

## Troubleshooting

A `/name` message reaching you instead of running means one of:

- no file `~/.cork/commands/name`
- the file has no executable bit
- it is writable by group or others, or owned by someone else
- the name has characters outside `[a-z0-9-]`

`~/.cork/logs/cork.log` records which of these it was — cork logs the reason
rather than posting a permissions detail into the chat.

Cork ships no commands of its own: the directory starts empty and holds only
what the owner put there.
