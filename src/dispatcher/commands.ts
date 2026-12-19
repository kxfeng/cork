import fs from "node:fs";
import type { Channel, CreatedChat, IncomingMessage } from "../channels/types.js";
import type { SessionManager } from "../session/manager.js";
import { collectStatus, formatStatusMarkdown } from "../session/status.js";
import { findScriptCommand, runScriptCommand } from "./script-commands.js";
import {
  loadAutopilot,
  updateAutopilot,
  stopAutopilot,
  isRunning,
  readGoal,
  goalFilePath,
  archiveRun,
  saveAutopilot,
  headline,
} from "../session/autopilot.js";
import { sessionDir } from "../session/store.js";
import { formatDuration } from "../session/watcher.js";
import { formatTokens } from "../session/transcript.js";
import { parsePick, describeAnswer } from "../session/requests.js";
import { AGENT_KINDS, isAgentKind, shownModels, type AgentKind, type ModelInfo } from "../agent/types.js";
import { resolveWorkspacePath } from "../config/loader.js";
import { readableTime } from "../time.js";
import { getLogger } from "../logger.js";

const logger = getLogger("commands");

export interface CommandResult {
  handled: boolean;
}

/**
 * Send a command reply to the originating thread, using its root when known.
 */
function commandReplyTarget(message: IncomingMessage) {
  return (message.sourceThreadId ?? message.threadId)
    ? { replyToMessageId: message.threadRootId ?? message.messageId, replyInThread: true }
    : undefined;
}

/**
 * A used card's last line: whether the command worked, nothing more. A
 * failure keeps its reason, since there is nothing else to go on.
 */
export function outcomeLine(reply: string): string {
  const failed = reply
    .split("\n")
    .filter((l) => /^(⚠️|❌)/.test(l))
    .map((l) => l.replace(/^(⚠️|❌)\s*/, ""));
  return failed.length ? `❌ ${failed.join("; ")}` : "✅ Done";
}

async function sendCmdReply(
  channel: Channel,
  message: IncomingMessage,
  content: string
): Promise<unknown> {
  // A command chosen on a menu answers in the menu's place, once.
  const menu = message.menu;
  if (menu && channel.settleMenu) {
    message.menu = undefined;
    try {
      return await channel.settleMenu(menu.messageId, menu.title, outcomeLine(content), { command: menu.command, values: menu.values });
    } catch (err) {
      logger.warn("menu not settled, replying instead", { err: (err as Error).message });
    }
  }
  return channel.sendReply(message.chatId, content, commandReplyTarget(message));
}

export async function handleCommand(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  // `commandText` where the channel provides one: in a group the bot must be
  // named to be reached at all, so a command arrives as "@bot /status" and
  // would match nothing. That field is the same message with our own leading
  // mention removed; `message.text` keeps it, since the model should see what
  // was actually said.
  if (message.fromOwner === false) return { handled: false };
  const text = (message.commandText ?? message.text).trim();

  if (text === "/status") {
    return handleStatus(channel, message, sessionManager);
  }

  if (text === "/new" || text.startsWith("/new ")) {
    // How a task's group is made is the owner's to replace: a script at
    // ~/.cork/commands/new runs instead, under the usual script contract.
    if (findScriptCommand("new")) return handleScript(channel, message, sessionManager, text);
    // `/new [<agent>] <title>`: the agent word is optional.
    const rest = text.slice("/new".length).trim();
    const first = rest.split(/\s+/, 1)[0].toLowerCase();
    const pick = isAgentKind(first) ? first : undefined;
    const title = pick ? rest.slice(first.length).trim() : rest;
    return handleNewChat(channel, message, sessionManager, pick ?? sessionManager.defaultAgent(), title);
  }

  if (text === "/reset" || text.startsWith("/reset ")) {
    return handleReset(channel, message, sessionManager, text.slice("/reset".length).trim());
  }

  if (text === "/mention-off") {
    return handleMentionOff(channel, message, sessionManager);
  }

  if (text === "/mention-on") {
    return handleMentionOn(channel, message, sessionManager);
  }

  if (text === "/pick" || text.startsWith("/pick ")) {
    return handlePick(channel, message, sessionManager, text.slice(5).trim());
  }

  if (text === "/model" || text.startsWith("/model ")) {
    return handleModel(channel, message, sessionManager, text.slice(6).trim());
  }

  if (text === "/compact") {
    return handleCompact(channel, message, sessionManager);
  }

  if (text === "/exit") {
    return handleExit(channel, message, sessionManager);
  }

  if (text === "/allow" || text.startsWith("/allow ")) {
    return handleAllow(channel, message, sessionManager, "allow");
  }

  if (text === "/disallow" || text.startsWith("/disallow ")) {
    return handleAllow(channel, message, sessionManager, "disallow");
  }

  if (isAutopilotCommand(text)) {
    return handleAutopilot(channel, message, sessionManager, text);
  }

  // Built-ins are matched above, so a user script can never shadow one.
  return handleScript(channel, message, sessionManager, text);
}

/**
 * `/allow @A @B` and `/disallow @A`: who may talk to the bot in this chat
 * without commanding it. Answered by cork alone — it is a list edit, and a model turn
 * would only make it slow.
 *
 * The targets are the message's own @mentions, this bot's excluded. Only an
 * owner gets here (see handleCommand), and nothing here can make anyone an
 * owner.
 */
async function handleAllow(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  verb: "allow" | "disallow"
): Promise<CommandResult> {
  const targets = (message.mentions ?? []).filter((m) => !m.self);
  const reply = (t: string) => sendCmdReply(channel, message, t).then(() => ({ handled: true }));
  if (!channel.admitsEverywhere) return reply(`⚠️ /${verb} is not supported on this channel`);
  if (targets.length === 0) {
    return reply(
      verb === "allow"
        ? "Nothing to allow — mention who to add"
        : "Nothing to disallow — mention who to remove"
    );
  }
  const ids = targets.map((t) => t.id);
  const admitted = channel.admitsEverywhere.bind(channel);
  const change =
    verb === "allow"
      ? sessionManager.updateAllows(message, ids, [], admitted)
      : sessionManager.updateAllows(message, [], ids, admitted);
  // One line. Whoever changed is named with their id, so the right person can
  // be checked; whoever was already so gets just a name — nothing changed for
  // them, but leaving them out would read as someone mentioned and missed.
  const nameOf = (id: string) => targets.find((t) => t.id === id)?.name ?? id;
  const withIds = (list: string[]) => list.map((id) => `${nameOf(id)} (${id})`).join(", ");
  const names = (list: string[]) => list.map(nameOf).join(", ");
  const changed = verb === "allow" ? change.added : change.removed;
  const done = verb === "allow" ? "Allowed" : "Disallowed";
  if (changed.length === 0) {
    return reply(`Already ${done.toLowerCase()}: ${names(change.unchanged)}`);
  }
  return reply(
    `${done}: ${withIds(changed)}` +
      (change.unchanged.length ? ` · already: ${names(change.unchanged)}` : "")
  );
}


/**
 * Answer `/name …` from ~/.cork/commands/name when such an executable exists.
 * Anything else falls through to claude, unchanged.
 */
async function handleScript(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  text: string
): Promise<CommandResult> {
  if (!text.startsWith("/")) return { handled: false };

  const space = text.search(/\s/);
  const name = (space === -1 ? text : text.slice(0, space)).slice(1);
  const args = space === -1 ? "" : text.slice(space + 1).trim();

  const file = findScriptCommand(name);
  if (!file) return { handled: false };

  const session = sessionManager.getSession(
    message.channel,
    message.chatId,
    message.threadId
  );
  // "" when this chat has no session yet — a script gets an empty
  // CORK_SESSION_KEY rather than an id that addresses nothing.
  const key =
    session?.key ??
    sessionManager.sessionKeyFor(
      message.channel,
      message.chatId,
      message.threadId
    ) ??
    "";
  const workspace = session?.meta.workspace ?? sessionManager.defaultWorkspace();

  const { reply } = await runScriptCommand(
    name,
    file,
    args,
    message,
    key,
    workspace
  );

  if (reply) await sendCmdReply(channel, message, reply);
  return { handled: true };
}

async function handleStatus(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  const session = sessionManager.getSession(message.channel, message.chatId, message.threadId);

  let reply = `📊 **Session Status**\n`;

  if (session) {
    reply += formatStatusMarkdown(
      collectStatus(session.key, session.meta, (await sessionManager.conversationInfo(session.key, session.meta)).usage)
    );
  } else {
    reply += `No session yet (send a message to start one)`;
  }

  await sendCmdReply(channel, message, reply);
  return { handled: true };
}

/** What the owner sees first in a group made by /new. */
const NEW_CHAT_GREETING = "How can I help you today?";

/**
 * `/new [claude|codex] <title>`: a new group for one task, on the default
 * agent or the one named. The channel creates it with the sender in it; they
 * are greeted there, and its session is warmed and answers without an
 * @mention. This chat gets one line with a link to it.
 */
async function handleNewChat(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  agent: AgentKind,
  title: string
): Promise<CommandResult> {
  if (!title) {
    await sendCmdReply(channel, message, "Usage: `/new [claude|codex] <title>`");
    return { handled: true };
  }
  if (!channel.createChat) {
    await sendCmdReply(channel, message, "ℹ️ /new is not supported on this channel");
    return { handled: true };
  }
  let chat: CreatedChat;
  try {
    chat = await channel.createChat(title, message.senderId);
  } catch (err) {
    logger.warn("could not create a chat", { err: (err as Error).message });
    await sendCmdReply(channel, message, `❌ Could not create the group: ${(err as Error).message}`);
    return { handled: true };
  }
  logger.info("created a chat", { chatId: chat.chatId, agent });
  sessionManager.prepareSession({
    channel: message.channel,
    chatId: chat.chatId,
    chatName: chat.chatName,
    mentionRequired: false,
    ownerNotices: true,
    agent,
  });
  // The new group says it all: its greeting @-mentions the owner, and the chat
  // it was asked from gets nothing on success (a failure is said above).
  await channel
    .sendReply(chat.chatId, NEW_CHAT_GREETING, { atUserIds: [message.senderId] })
    .catch((err) => logger.warn("greeting not sent", { chatId: chat.chatId, err: (err as Error).message }));
  return { handled: true };
}

/** The session of the chat a command was sent in, or a reply saying there is none. */
async function sessionFor(channel: Channel, message: IncomingMessage, sessionManager: SessionManager) {
  const session = sessionManager.getSession(message.channel, message.chatId, message.threadId);
  if (!session) await sendCmdReply(channel, message, "ℹ️ No session here yet — say something first.");
  return session;
}

/**
 * `/pick …` — answer what the agent is asking: `/pick 2`, `/pick 1,3`,
 * `/pick text …`, `/pick esc`; one answer per question, separated by `;`.
 * The text is only one way to build the answer; anything that can build a
 * RequestAnswer (a card's buttons, the web view) ends at the same call.
 */
async function handlePick(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  arg: string
): Promise<CommandResult> {
  const session = await sessionFor(channel, message, sessionManager);
  if (!session) return { handled: true };

  const request = sessionManager.currentRequest(session.key);
  if (!request) {
    await sendCmdReply(channel, message, "ℹ️ Nothing is waiting for an answer.");
    return { handled: true };
  }
  const answer = parsePick(arg, request);
  if ("error" in answer) {
    await sendCmdReply(channel, message, `⚠️ Not answered — ${answer.error}`);
    return { handled: true };
  }
  const ok = sessionManager.answerRequest(session.key, request.id, answer);
  await sendCmdReply(
    channel,
    message,
    ok ? describeAnswer(request, answer) : "ℹ️ That request is no longer waiting."
  );
  return { handled: true };
}

/** Words `/model` reads as an effort rather than a model name. */
const EFFORT_WORDS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

const MODEL_HINT = "`/model <n|name> [effort]` to switch — `/model 2 high`, or `/model high` for the effort alone";

/** The models as a code block, for a channel without menus. */
function modelList(models: ModelInfo[]): string {
  const rows = models.map(
    (m, i) => `${String(i + 1).padStart(2)}. ${m.current ? "✔" : " "} ${m.label}${m.description ? ` — ${m.description}` : ""}`
  );
  return ["```", ...rows, "```"].join("\n");
}

/** "Effort: high", what the current model takes, or nothing when it has none. */
function effortLine(model: ModelInfo | undefined, current: string | null): string {
  if (model?.efforts?.length === 0) return "";
  const now = current ?? (model?.defaultEffort ? `${model.defaultEffort} (default)` : "default");
  return `Effort: ${now}${model?.efforts?.length ? ` · takes ${model.efforts.join(", ")}` : ""}`;
}

/**
 * `/model [n|name] [effort]` — list the models, or put THIS session on one
 * and/or set its reasoning effort.
 */
async function handleModel(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  args: string
): Promise<CommandResult> {
  const session = await sessionFor(channel, message, sessionManager);
  if (!session) return { handled: true };

  const words = args.split(/\s+/).filter(Boolean);
  const effort = words.length && EFFORT_WORDS.has(words[words.length - 1].toLowerCase())
    ? words.pop()!.toLowerCase()
    : undefined;
  const requested = words.join(" ");

  if (!requested && !effort) return showModels(channel, message, sessionManager, session.key);

  const lines: string[] = [];
  if (requested) {
    const r = await sessionManager.switchModel(session.key, requested);
    if (!r.ok) {
      let reply = `⚠️ Model not switched — ${r.reason}`;
      if (r.models?.length) reply += `\n${modelList(r.models)}\n${MODEL_HINT}`;
      await sendCmdReply(channel, message, reply);
      return { handled: true };
    }
    lines.push(r.already ? `🧠 Already on ${r.model}` : `🧠 Switched to ${r.model}`);
  }
  if (effort) {
    const e = await sessionManager.setEffort(session.key, effort);
    lines.push(e.ok ? `⚡ Effort: ${effort}` : `⚠️ Effort not set — ${e.reason}`);
  }
  await sendCmdReply(channel, message, lines.join("\n"));
  return { handled: true };
}

async function showModels(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  key: string
): Promise<CommandResult> {
  const list = await sessionManager.listModels(key);
  if (!list.ok) {
    await sendCmdReply(channel, message, `⚠️ Could not list the models — ${list.reason}`);
    return { handled: true };
  }
  const model = list.models.find((m) => m.current);
  const current = model?.label ?? sessionManager.currentModel(key);
  const head = current ? `🧠 On ${current}` : "🧠 On offer in this session";
  // A menu's title stays on the card after the choice: not the old model's name.
  const menuTitle = "🧠 Model";
  const effortNow = await sessionManager.currentEffort(key);
  const models = shownModels(list.models);
  const effort = effortLine(model, effortNow);
  if (channel.sendMenu) {
    // Every level any model takes, in the order the agent gives them.
    const levels = [...new Set(models.flatMap((m) => m.efforts ?? []))];
    const initialEffort = effortNow ?? model?.defaultEffort;
    const sent = await channel
      .sendMenu(
        message.chatId,
        {
          // The controls say it all: no effort line, no typing hint.
          title: menuTitle,
          form: {
            fields: [
              {
                name: "model",
                label: "Model",
                // By id, not by number: the list can change before the click.
                // Shown by the model id it runs.
                options: models.map((m) => ({ label: m.model ?? m.id, value: m.id })),
                ...(model ? { initial: model.id } : {}),
              },
              ...(levels.length
                ? [{
                    name: "effort",
                    label: "Effort",
                    options: levels.map((l) => ({ label: l, value: l })),
                    ...(initialEffort && levels.includes(initialEffort) ? { initial: initialEffort } : {}),
                  }]
                : []),
            ],
            submit: "Apply",
            command: "/model {model} {effort}",
          },
        },
        commandReplyTarget(message)
      )
      .then(() => true, (err) => {
        logger.warn("model menu not sent", { err: (err as Error).message });
        return false;
      });
    if (sent) return { handled: true };
  }
  await sendCmdReply(channel, message, [head, modelList(models), effort, MODEL_HINT].filter(Boolean).join("\n"));
  return { handled: true };
}

/**
 * `/compact` — have the agent summarise this conversation now. Reported when
 * it starts and again when the agent says it is done; the second is not
 * awaited, so the chat's queue is not held for the length of a summary.
 */
async function handleCompact(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  const session = await sessionFor(channel, message, sessionManager);
  if (!session) return { handled: true };

  const done = sessionManager.waitForCompact(session.key);
  const sent = await sessionManager.compactSession(session.key);
  if (!sent.ok) {
    await sendCmdReply(channel, message, `⚠️ Not compacted — ${sent.reason}`);
    return { handled: true };
  }
  await sendCmdReply(channel, message, "📦 Compacting…");
  void done
    .then((o) => sendCmdReply(channel, message, compactReport(o)))
    .catch((err) => logger.warn("compact report failed", { err: (err as Error).message }));
  return { handled: true };
}

function compactReport(o: { preTokens?: number; postTokens?: number; durationMs: number } | null): string {
  if (!o) return "⚠️ No word that the compaction finished after 10 minutes.";
  const sizes =
    o.preTokens !== undefined
      ? ` — ${formatTokens(o.preTokens)}${o.postTokens !== undefined ? ` → ${formatTokens(o.postTokens)}` : ""} tokens`
      : "";
  return `📦 Compacted${sizes} in ${formatDuration(o.durationMs)}`;
}

/**
 * `/exit` — end this session's agent. The record stays, so the next message
 * resumes the same conversation.
 */
async function handleExit(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  const session = await sessionFor(channel, message, sessionManager);
  if (!session) return { handled: true };

  const r = await sessionManager.exitSession(session.key);
  const reply =
    r === "exited"
      ? "👋 Exited — the next message resumes this conversation."
      : r === "not-running"
        ? "ℹ️ Nothing is running here — the next message starts it again."
        : "⚠️ Autopilot is running here — `/ap stop` first, or it brings the session straight back";
  await sendCmdReply(channel, message, reply);
  return { handled: true };
}

/**
 * `/reset [agent] [workspace]` — this chat starts over in a new conversation,
 * on another agent or in another workspace if named.
 */
async function handleReset(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  arg: string
): Promise<CommandResult> {
  const session = await sessionFor(channel, message, sessionManager);
  if (!session) return { handled: true };

  let rest = arg;
  const first = rest.split(/\s+/, 1)[0].toLowerCase();
  const agent = isAgentKind(first) ? first : undefined;
  if (agent) rest = rest.slice(first.length).trim();
  let workspace: string | undefined;
  if (rest) {
    if (rest.split(/[\\/]/).includes("..")) {
      await sendCmdReply(channel, message, "❌ Invalid path: '..' is not allowed.");
      return { handled: true };
    }
    if (!/^[~/]/.test(rest)) {
      await sendCmdReply(channel, message, `❌ Usage: \`/reset [${AGENT_KINDS.join("|")}] [workspace]\` — the workspace is an absolute or \`~/\` path.`);
      return { handled: true };
    }
    workspace = resolveWorkspacePath(rest);
    try {
      fs.mkdirSync(workspace, { recursive: true });
    } catch (err) {
      await sendCmdReply(channel, message, `❌ Could not use ${workspace}: ${(err as Error).message}`);
      return { handled: true };
    }
  }

  const r = await sessionManager.resetSession(session.key, { agent, workspace });
  if (!r.ok) {
    await sendCmdReply(
      channel,
      message,
      r.reason === "autopilot"
        ? "⚠️ Autopilot is running here — `/ap stop` first."
        : "ℹ️ No session here yet — say something first."
    );
    return { handled: true };
  }
  await sendCmdReply(
    channel,
    message,
    `✅ Started over — the next message begins a new conversation.\n` +
      `Agent: ${r.meta.agent}\nWorkspace: \`${r.meta.workspace}\`\nSession: \`${r.meta.sessionId}\``
  );
  return { handled: true };
}

async function handleMentionOff(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  if (message.chatType !== "group") {
    await sendCmdReply(channel, message, "ℹ️ /mention-off only applies to group chats.");
    return { handled: true };
  }
  sessionManager.setMentionRequired(message.channel, message.chatId, false);
  await sendCmdReply(channel, message, "✅ Mention requirement disabled. Owner messages will be processed without @bot.");
  return { handled: true };
}

async function handleMentionOn(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager
): Promise<CommandResult> {
  if (message.chatType !== "group") {
    await sendCmdReply(channel, message, "ℹ️ /mention-on only applies to group chats.");
    return { handled: true };
  }
  sessionManager.setMentionRequired(message.channel, message.chatId, true);
  await sendCmdReply(channel, message, "✅ Mention requirement enabled. @bot is required again.");
  return { handled: true };
}

/**
 * `/autopilot` and its short form `/ap`. The long one is the name; the short
 * one is what anybody actually types, `/ap status` being nine characters
 * shorter than the thing it stands for.
 */
const AUTOPILOT_COMMANDS = ["/autopilot", "/ap"] as const;

function isAutopilotCommand(text: string): boolean {
  return AUTOPILOT_COMMANDS.some((c) => text === c || text.startsWith(`${c} `));
}

/** The text after the command word, whichever spelling was used. */
function autopilotArg(text: string): string {
  const cmd = AUTOPILOT_COMMANDS.find((c) => text === c || text.startsWith(`${c} `));
  return cmd ? text.slice(cmd.length).trim() : "";
}

/**
 * `/autopilot …` — the steps of running one, in the order they happen.
 *
 *   /autopilot <what you want done>   talk it through with the model, which
 *                                    writes GOAL.md and PROJECT.md
 *   /autopilot start                  tell the model to begin, and watch
 *   /autopilot stop                   end the run
 *   /autopilot status                 where it is up to
 *
 * The run ends on its own when the model says it is done and cork's evaluator
 * agrees (see SessionManager.evaluateAutopilot), or judges the goal
 * impossible. Nothing here types into the pane: the model is told things as
 * messages, which queue behind a turn in progress like any other.
 *
 * The drafting step is deliberately NOT answered here: cork marks the record
 * and lets the message through to the model, because agreeing on a goal is a
 * conversation, not a command. Everything else is settled without a model turn.
 */
async function handleAutopilot(
  channel: Channel,
  message: IncomingMessage,
  sessionManager: SessionManager,
  text: string
): Promise<CommandResult> {
  const arg = autopilotArg(text);
  const key = sessionManager.sessionKeyFor(
    message.channel,
    message.chatId,
    message.threadId
  );
  if (!key) {
    await sendCmdReply(channel, message, "❌ No session here yet — say something first.");
    return { handled: true };
  }

  if (arg === "status") {
    await sendCmdReply(channel, message, autopilotStatus(key));
    return { handled: true };
  }

  if (arg === "start") {
    await sendCmdReply(channel, message, startAutopilot(sessionManager, key));
    return { handled: true };
  }

  if (arg === "stop") {
    await sendCmdReply(channel, message, stopAutopilotRun(sessionManager, message, key));
    return { handled: true };
  }

  // Anything else — including nothing at all — starts the drafting
  // conversation. A bare `/autopilot` is the useful case rather than a mistake:
  // a job worth running for hours is usually one the user would rather talk
  // through than fit into a single line, and the model can ask.
  if (isRunning(loadAutopilot(key))) {
    // Dropping straight into drafting would leave the current run with nobody
    // watching it: cork would stop nudging and stop reporting, while the model
    // kept working toward the old goal.
    await sendCmdReply(
      channel,
      message,
      "⚠️ Autopilot is already running here — `/ap stop` first"
    );
    return { handled: true };
  }

  // Mark the session as drafting and let the message through untouched —
  // `handled: false` so the dispatcher routes it on.
  //
  // Deliberately NOT rewritten into instructions. The model already has
  // everything it needs: `/autopilot` is what the cork-autopilot skill triggers
  // on, and cork puts the session's own directory on the model's allowed dirs,
  // so it can see where GOAL.md goes. Pasting boilerplate in front of the
  // user's words would only bury them — and make every session's message
  // preview read the same.
  // File the last run before anything overwrites it. Only a run that has
  // ENDED is archived; there is no other state this branch can be reached in
  // with a goal still worth keeping.
  const archived = archiveRun(key);

  // The whole record, not a patch. Drafting is a run that has not begun, and
  // every field but `state` describes one that has: times, counters, the
  // verdict. Clearing the ones that looked dangerous left the rest to leak —
  // a drafting session reported `Started: … 1h3min`, which was the previous
  // run's whole duration, presented as if it were this one's. Whatever the
  // last run left behind is in the archive now; the record starts empty.
  saveAutopilot(key, { state: "drafting" });

  // Said before the model sees the message, because this branch takes anything
  // it does not recognise — including a question that merely begins with
  // `/ap `, which is how this session once started drafting a goal nobody had
  // asked for. Both sides were content: cork wrote the record, the model
  // answered the question, and the one person who could tell the two apart was
  // the only one not told. Changing the record is worth a line.
  await sendCmdReply(
    channel,
    message,
    archived
      ? "✈️ Autopilot drafting — previous run archived"
      : "✈️ Autopilot drafting"
  );
  return { handled: false };
}

/**
 * What sets the model going. The whole contract in one message: where the
 * files are, what to keep current, and how the run ends — the skill says the
 * same at length, but a model that has just been compacted may not have it
 * loaded, and this message is what the summary quotes.
 */
export function startText(dir: string): string {
  return (
    `Autopilot has started. Read GOAL.md and PROJECT.md in ${dir} and begin the ` +
    "work. Keep PROJECT.md current as you go. When you believe every condition " +
    `in GOAL.md is met, write ${dir}/EVIDENCE.md — for each condition, where a ` +
    "reviewer who can read files and this session's recorded transcript, but " +
    "cannot run anything, can confirm it — and call the cork tool with " +
    "`autopilot done`. Cork's evaluator judges the claim and tells you what it found."
  );
}

const STOP_TEXT =
  "Autopilot was stopped by the user. Finish or park the step in hand, leave " +
  "PROJECT.md current, and stop working toward the goal.";

/**
 * Start a run: the record says `running`, the watcher comes up, and the model
 * is told to begin once its pane is connected. Replies at once — the message to
 * the model is queued behind whatever it is doing, so there is nothing to wait
 * for and nothing a wait could learn.
 */
function startAutopilot(sessionManager: SessionManager, key: string): string {
  const rec = loadAutopilot(key);
  if (isRunning(rec)) {
    return "⚠️ Autopilot is already running here — `/ap status` shows it";
  }
  if (readGoal(key) === null) {
    return (
      "⚠️ Autopilot did not start — there is no GOAL.md for this session yet, or " +
      "it is empty. Run `/ap <what you want done>` first." +
      `\n\nGOAL.md: \`${goalFilePath(key)}\``
    );
  }

  // Starting again over a run that ended — the same goal, after an
  // `impossible` or a stop — files that run first, the way drafting a new
  // goal does. Its PROJECT.md and EVIDENCE.md go to the archive; GOAL.md stays,
  // since it is this run's goal too. Every run begins with the goal alone.
  const archived = rec.state === "stopped" ? archiveRun(key, { keepGoal: true }) : null;

  const started = updateAutopilot(key, {
    state: "running",
    startedAt: new Date().toISOString(),
    stoppedAt: undefined,
    stopReason: undefined,
    stopDetail: undefined,
    nudgeCount: 0,
    restartCount: 0,
    compactCount: 0,
    driftChecks: 0,
    lastGoalCheckAt: undefined,
    evaluatingSince: undefined,
    evaluations: [],
  });
  void sessionManager.beginAutopilot(key, startText(sessionDir(key))).then((told) => {
    if (told) return;
    // The record is running and the watcher will nudge, but the model never
    // heard where its files are; the chat should know the start is lame.
    logger.warn("autopilot started but the model could not be told to begin", { key });
    sessionManager.emit(
      "notify",
      key,
      `${headline("running", started)}\nthe session could not be reached to begin — it will be nudged`
    );
  });
  return archived ? "✈️ Autopilot started — previous run archived" : "✈️ Autopilot started";
}

/**
 * End a run on request. The record ends now; the model is told, so it stops
 * working toward a goal nobody is watching any more. An evaluation in flight
 * is left to finish — its verdict goes on the record and changes nothing else.
 */
function stopAutopilotRun(
  sessionManager: SessionManager,
  message: IncomingMessage,
  key: string
): string {
  if (!isRunning(loadAutopilot(key))) return "✈️ Autopilot not running";
  const ended = stopAutopilot(key, "user-stop");
  sessionManager.dispatchSystemMessage(key, message.chatId, STOP_TEXT, "cork:autopilot", "cork-autopilot");
  return headline("stopped (manually)", ended);
}

function autopilotStatus(key: string): string {
  const rec = loadAutopilot(key);

  // `idle` is also what a session with no record at all reads as, and the two
  // are the same thing to the user: nothing here.
  if (rec.state === "idle") return "✈️ Autopilot not running";

  // The first line is the state, with how long when there is a how long; the
  // goal follows in full while it is still being drafted or worked toward.
  // Nothing about cork's own bookkeeping, and no verdict line — a verdict was
  // announced when it happened.
  const goal = readGoal(key);
  const block = goal ? `\`\`\`\n${goal}\n\`\`\`` : "";

  if (rec.state === "drafting") {
    return [
      "✈️ Autopilot drafting",
      "`/ap start` when GOAL.md is right",
      block || "(GOAL.md is not written yet)",
    ].join("\n");
  }

  if (rec.state === "running") {
    const head = headline(`running${rec.evaluatingSince ? " (evaluating)" : ""}`, rec);
    return [head, block].filter(Boolean).join("\n");
  }

  // stopped: how it ended is the whole message, and the goal is over.
  const reason = rec.stopReason ?? "";
  const how =
    reason === "met" ? "completed" : `stopped${reason ? ` (${ENDINGS[reason] ?? reason})` : ""}`;
  return headline(how, rec);
}

/**
 * Why a run stopped, as the word in the parenthesis: `stopped (manually)`.
 *
 * The stored value is an enum autopilot.ts defines; "user-stop" is precise to
 * whoever wrote it and opaque to everyone else. Records from before this
 * version may hold reasons no longer produced, which fall through to the raw
 * word. `met` is not here: that run reads `completed`.
 */
const ENDINGS: Record<string, string> = {
  impossible: "impossible",
  "user-stop": "manually",
  unreachable: "unreachable",
};

/**
 * Text short enough to read in a chat message. GOAL.md and a verdict both run
 * long; quoting either in full turns a status line into a wall.
 */
function preview(text: string, max = 200): string {
  const oneLine = text.replace(/\s*\n\s*/g, " · ");
  const chars = [...oneLine];
  return chars.length <= max ? oneLine : `${chars.slice(0, max).join("")}…`;
}
