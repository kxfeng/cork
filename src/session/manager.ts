import { v4 as uuidv4 } from "uuid";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import {
  newSessionId,
  sessionDir,
  loadSession,
  saveSession,
  deleteSession,
  listSessions,
  findSessionId,
  findChatSessionIds,
  LOCAL_CHANNEL,
  type SessionMeta,
} from "./store.js";
import { resolveWorkspacePath } from "../config/loader.js";
import {
  transcriptPath,
  findLastTranscriptRow,
  lastTranscriptModel,
  formatModelName,
  readCompactOutcome,
  type CompactOutcome,
} from "./transcript.js";
import { readDialog, type Dialog } from "./dialog.js";
import { checkLink, checkUnlink, type LinkCheck, type LinkRecord } from "./links.js";
import {
  parseModelPicker,
  PICKER_FOOTER,
  PICKER_TITLE,
  chooseModelRow,
  switchConfirmYes,
  lastModelNotice,
  type PickerRow,
  type PickerView,
} from "./model-picker.js";
import type { CorkConfig } from "../config/schema.js";
import type { AllowsChange, IncomingMessage, MentionRef } from "../channels/types.js";
import type { UdsServer, UdsMessage } from "../daemon/uds-server.js";
import { paths } from "../config/paths.js";
import { resolveLoginPath, which } from "../daemon/login-path.js";
import { getLogger } from "../logger.js";
import { TranscriptWatcher, type AutopilotHooks, type NotifyOptions } from "./transcript-watcher.js";
import {
  IDLE_STOP_CHECK_MS,
  idleLimitMs,
  idleVerdict,
  LOCAL_IDLE_STOP_MS,
  type IdleFacts,
} from "./idle-stop.js";
import {
  TMUX_PREFIX,
  corkTmux,
  ensureCorkTmuxServer,
  killCorkTmuxServer,
  liveTmuxSessions,
} from "./tmux.js";
import {
  loadAutopilot,
  updateAutopilot,
  stopAutopilot,
  isRunning,
  archiveBeforeReset,
  type AutopilotRecord,
  type AutopilotStopReason,
  type Evaluation,
  headline,
} from "./autopilot.js";
import { runEvaluator } from "./evaluator.js";

export { TMUX_PREFIX };

/** A session with no chat behind it — see LOCAL_CHANNEL. */
function isLocal(meta: SessionMeta): boolean {
  return meta.channel === LOCAL_CHANNEL;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logger = getLogger("session-manager");

const STARTING_TIMEOUT_MS = 30_000;

/**
 * What claude compacts at when the config says nothing — its own default for
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE's absence is the same ballpark, and the only
 * thing this affects is when one advisory message is sent.
 */
const DEFAULT_COMPACT_PERCENT = 75;

/**
 * How long to keep looking for the typed command at the prompt before calling
 * the attempt failed.
 *
 * The TUI lays a long multi-line input out over a noticeable time — a 21-line
 * goal was not on screen half a second after the last key. Checking once and
 * retyping is how a goal ended up in the box twice.
 */
const PROMPT_SETTLE_MS = 8_000;

/**
 * Key presses used to empty the input box, in each direction.
 *
 * Backspace takes what is before the cursor and Delete what is after, and both
 * are needed: a cleared draft was measured down to the last few characters,
 * which were sitting after the cursor and which the next attempt then typed
 * around. Comfortably past any slash command cork types, so none of them can
 * outlast it.
 */
const CLEAR_PRESSES = 4000;

/**
 * Scrollback lines to read when looking for the input box.
 *
 * A 3000-character goal wraps to well over a hundred display lines on a narrow
 * pane; this covers that with room to spare. Extra history costs nothing —
 * the check reads the LAST `❯` line, which is always the input box.
 */
const CAPTURE_SCROLLBACK = 400;

/**
 * How long to wait for a session started on demand to be ready for typing.
 *
 * Longer than the state machine's own 30-second starting timeout, so a session
 * that is going to fail has failed by the time this gives up.
 */
const SESSION_START_WAIT_MS = 45_000;
const SESSION_START_POLL_MS = 500;

/**
 * Pause between typing the command and pressing Enter.
 *
 * Sent back to back, the Enter is simply lost: the text lands in the input box
 * and stays there, unsubmitted, with the pane looking for all the world like it
 * is waiting for the user. The TUI needs a moment to take in a few hundred
 * characters before it will act on the key that follows them.
 */
const TYPE_SETTLE_MS = 500;

/** How many times to clear-and-retype before giving up on a dirty prompt. */
const TYPE_ATTEMPTS = 3;

/**
 * How long to wait for claude to finish a turn before typing into its pane.
 *
 * Long enough for an ordinary turn to end, short enough that `/autopilot stop`
 * on a task that never goes quiet still gets sent — the transcript check is
 * what decides whether it worked, not this.
 */
/**
 * How long the model picker gets to draw, and how long the switch that follows
 * gets to land. The second is the generous one: pressing `s` can raise a
 * confirmation, and answering it starts a fresh wait.
 */
const PICKER_DRAW_MS = 15_000;
const MODEL_SETTLE_MS = 30_000;
const PICKER_POLL_MS = 300;

/**
 * How long a `/compact` gets before cork stops waiting to report on it.
 * Measured at 6s for 47K tokens; a context near a million is summarised by a
 * model reading all of it, so the ceiling is minutes, not seconds.
 */
const COMPACT_WAIT_MS = 10 * 60_000;
const COMPACT_POLL_MS = 2_000;

/**
 * How long claude gets to leave after `/exit`. Measured at 4s with nothing
 * running; with a background job it does not leave at all, it asks.
 */
const EXIT_WAIT_MS = 15_000;
const EXIT_POLL_MS = 500;

const QUIET_WAIT_MS = 45_000;
const QUIET_POLL_MS = 500;

/**
 * Escape, one press at a time, for as long as claude says it is mid-turn.
 *
 * Three presses in a row used to be sent blind, and that opens the Rewind
 * dialog. Claude reads two Escapes on an idle prompt within about 0.8s as
 * "rewind" (measured on 2.1.280: open at 0.78s apart, not at 0.8s) — so on a
 * busy pane the first press interrupted the turn and the other two landed on
 * the prompt it left behind, opening a dialog one Enter away from restoring
 * the code to before the goal. On an idle pane the three merely opened and
 * closed it, which is why it went unnoticed until `/autopilot stop` was used
 * on a model that was working.
 *
 * Hence: press only while the status is `busy` or `waiting`, one press, then
 * wait for the status to change. It changes 0.15s after an interrupt (measured), so the
 * usual count is exactly one. A second press is for editorMode "vim", where
 * the first only leaves INSERT and the model keeps streaming; it comes after
 * INTERRUPT_SETTLE_MS, well outside the 0.8s window, so no two presses can
 * ever make a pair even if the registry lags behind the pane.
 *
 * `waiting` gets a press too. It is a dialog waiting on a person, and a
 * `/goal clear` typed into one does not arrive: measured with a question from
 * AskUserQuestion on screen, the Enter answered the question with its
 * highlighted option and the goal stayed set. One Escape cancelled the
 * question, ended the turn, and the clear typed after it went straight in.
 * Escape IS an answer to a dialog — cancel, or "no" to a permission prompt —
 * but everything that calls this is stopping a goal because the user asked,
 * and cancel is the answer that goes with stopping. (The re-arm path, which
 * cork starts on its own, still waits a dialog out instead.)
 *
 * Every other status gets nothing. `idle` has no turn to stop. `shell` is a
 * finished turn with a background shell still running: a command typed there
 * runs at once (measured, 0.56s), and Escape does not stop the shell — it
 * only lands on the prompt, which is how Rewind gets opened. A status that
 * cannot be read is not a reason to guess.
 */
const MAX_INTERRUPT_PRESSES = 3;
const INTERRUPT_SETTLE_MS = 1_500;
const INTERRUPT_POLL_MS = 100;

/** What interruptTurn needs from the outside, separated so it can be tested. */
export interface InterruptDeps {
  status: () => string | null;
  /** Send one Escape. False when the pane is gone. */
  press: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** Stop the turn in progress, if there is one. Returns the presses sent. */
export async function interruptTurn(deps: InterruptDeps): Promise<number> {
  let presses = 0;
  let lastPress = -Infinity;
  while (presses < MAX_INTERRUPT_PRESSES) {
    // Never two presses closer than the settle time, whatever the status did
    // in between. Cancelling a dialog can put the model straight back to work,
    // and a status that changes fast is no guarantee the prompt is not what
    // the next press lands on.
    while (deps.now() - lastPress < INTERRUPT_SETTLE_MS) {
      await deps.sleep(INTERRUPT_POLL_MS);
    }
    const before = deps.status();
    if (before !== "busy" && before !== "waiting") return presses;
    if (!deps.press()) return presses;
    presses++;
    lastPress = deps.now();
    while (deps.status() === before && deps.now() - lastPress < INTERRUPT_SETTLE_MS) {
      await deps.sleep(INTERRUPT_POLL_MS);
    }
  }
  return presses;
}

/**
 * What cork should press to get past a dialog claude is showing.
 *
 * `moves` is how far DOWN from the currently selected option the wanted one
 * is, so the answer is that many Down presses and then Enter. It is worked out
 * by finding both lines in the pane rather than assuming an order: the trust
 * prompt puts the option cork wants second, the resume prompt does too, and
 * neither is guaranteed to keep doing so.
 *
 * Known dialogs, and why cork picks what it picks:
 *
 * - the `--dangerously-load-development-channels` prompt → yes, that is what
 *   the channel MCP is;
 * - the first-run trust prompt, whose default is **"No, exit"** — Enter alone
 *   would quit claude and the session would die at startup with nothing but a
 *   30-second timeout to show for it;
 * - the resume prompt claude shows for a session that is old and large
 *   ("This session is 4h 32m old and 226.2k tokens… We recommend resuming from
 *   a summary") → the full session. A cork session is one continuous
 *   conversation from the user's side, hours apart in the same Lark thread, and
 *   a summary leaves the model having forgotten what it said an hour ago. Never
 *   "Don't ask me again": that is the user's setting to change, not cork's.
 *
 * Anything else returns null, and the caller reports it rather than guessing —
 * pressing keys into an unrecognised dialog is how a `/goal` ended up typed
 * into one.
 */
export interface DialogAnswer {
  /** Down presses before Enter. */
  moves: number;
  /** For the log. */
  dialog: string;
}

/** What a `/model <name>` did, or why it did not. */
export interface ModelResult {
  ok: boolean;
  /** claude's own name for the model it ended up on. */
  model?: string;
  /** The session was already on it, so nothing was pressed. */
  already?: boolean;
  reason?: string;
  /**
   * Every row the picker showed, when the request did not resolve to one.
   *
   * The whole list rather than the near misses: a name that reached two rows
   * is answered by a number, and a number only means something against the
   * numbering claude drew.
   */
  rows?: PickerRow[];
  /** The rows a name reached, when it reached more than one. */
  matched?: number[];
  /** The pane, when claude is showing something cork will not answer. */
  screen?: string;
}

const DIALOGS: { dialog: string; when: RegExp; want: RegExp }[] = [
  {
    dialog: "bypass-permissions",
    when: /^[ \t]*WARNING: Claude Code running in Bypass Permissions mode[ \t]*$/m,
    want: /^\s*(?:❯\s*)?Yes, I accept\s*$/,
  },
  {
    dialog: "dev-channel",
    when: /Loading development channels|I am using this for local development/,
    want: /I am using this for local development/,
  },
  {
    dialog: "trust",
    when: /Is this a project you (?:created or one you )?trust|Yes, I trust this folder/,
    want: /Yes, I trust this folder/,
  },
  {
    dialog: "resume",
    when: /Resume from summary|Resume full session/,
    want: /Resume full session/,
  },
];

export function dialogAction(
  pane: string,
  addedDirectories: readonly string[] = [],
  bypassPermissions = false
): DialogAnswer | null {
  const lines = pane.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "Adding a new directory:");
  if (heading !== -1) {
    const body = lines.slice(heading + 1);
    const shownPath = body.find((line) => line.trim())?.trim();
    const directory = shownPath?.startsWith("~/") ? os.homedir() + shownPath.slice(1) : shownPath;
    if (!directory || !addedDirectories.includes(directory)) return null;
    const moves = movesToOption(body.join("\n"), /^\s*(?:❯\s*)?Yes, add it\s*$/);
    return moves === null ? null : { moves, dialog: "added-directory" };
  }
  for (const { dialog, when, want } of DIALOGS) {
    if (dialog === "bypass-permissions" && !bypassPermissions) continue;
    const heading = when.exec(pane);
    if (!heading) continue;
    const choices = dialog === "bypass-permissions" ? pane.slice(heading.index) : pane;
    const moves = movesToOption(choices, want);
    if (moves !== null) return { moves, dialog };
  }
  return null;
}

/**
 * How many Down presses separate the selected option from the wanted one, or
 * null if either cannot be found.
 *
 * The selected option is the line claude marks with `❯`. Counting lines
 * between them makes the order irrelevant — and a wanted option ABOVE the
 * selection is not answered at all rather than answered wrongly, since Down
 * would walk away from it.
 */
function movesToOption(pane: string, want: RegExp): number | null {
  const lines = pane.split("\n");
  const selected = lines.findIndex((l) => l.trimStart().startsWith("❯"));
  const wanted = lines.findIndex((l) => want.test(l));
  if (selected < 0 || wanted < 0 || wanted < selected) return null;
  return wanted - selected;
}

/**
 * Whether the pane is showing a numbered choice list — the shape every claude
 * startup dialog has. Used only to tell "waiting on a question cork cannot
 * answer" apart from "still booting", so the user is told about the first and
 * not pestered about the second.
 */
export function looksLikeDialog(pane: string): boolean {
  return pane
    .split("\n")
    .some((l) => /^(?:❯\s*)?\d+\.\s+\S/.test(l.trimStart()));
}

const SGR = /\x1b\[([0-9;]*)m/g;

/** The line's characters, with every escape sequence removed. */
export function stripSgr(line: string): string {
  return line.replace(SGR, "");
}

/**
 * The line's characters minus anything drawn dim.
 *
 * An empty input box is not empty on screen: claude fills it with a greyed
 * suggestion, sometimes written from the message before it, which reads
 * exactly like something a person typed. SGR 2 is what separates them, and it
 * survives only in a `-e` capture. Plain text with no escapes comes back
 * unchanged, so this is safe on a capture taken without `-e`.
 */
export function litText(line: string): string {
  let out = "";
  let dim = false;
  let last = 0;
  SGR.lastIndex = 0;
  for (let m = SGR.exec(line); m !== null; m = SGR.exec(line)) {
    if (!dim) out += line.slice(last, m.index);
    for (const code of (m[1] === "" ? "0" : m[1]).split(";")) {
      const c = Number(code);
      if (c === 0 || c === 22) dim = false;
      else if (c === 2) dim = true;
    }
    last = SGR.lastIndex;
  }
  if (!dim) out += line.slice(last);
  return out;
}

/**
 * Whether the pane's input line begins with the command cork just typed.
 *
 * The input box is the last `❯` line — claude also prefixes command OUTPUT with
 * `❯`, so the FIRST such line is usually something else entirely, and matching
 * on it is how a diagnosis went wrong for several rounds.
 *
 * Only the opening of the command is compared: a long one wraps, and the pane
 * is a fixed width.
 */
export function commandIsAtPrompt(pane: string, command: string): boolean {
  const lines = pane.split("\n");
  let input: string | null = null;
  for (const line of lines) {
    if (stripSgr(line).trimEnd().startsWith("❯")) input = line;
  }
  if (input === null) return false;
  const typed = litText(input).trimEnd().slice(1).trim();
  // A multi-line command only ever shows its first line on the prompt row;
  // the rest are continuation rows carrying no marker.
  const head = command.split("\n")[0].slice(0, 24);
  return typed.startsWith(head);
}

/**
 * What claude itself says this session is doing, or null when it cannot be
 * read. Claude keeps a small registry of live sessions under
 * ~/.claude/sessions/<pid>.json, keyed by its own session id.
 *
 * Four values, and only claude knows which:
 *
 *   busy     mid-turn.
 *   waiting  something is waiting on a person — a permission prompt, an
 *            elicitation, a local command's own screen (/help, /status, the
 *            model picker), a worker or sandbox request. The reason comes
 *            with it in `waitingFor`.
 *   shell    the turn is over and a background shell is still running.
 *   idle     nothing at all.
 *
 * `shell` is NOT "waiting on a tool", which is what this said for a while: it
 * is idle with a background job, and claude's own UI counts it as idle.
 */
export function claudeSessionStatus(sessionId: string): string | null {
  const dir = path.join(os.homedir(), ".claude", "sessions");
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      if (d?.sessionId === sessionId) return typeof d.status === "string" ? d.status : null;
    } catch {
      // A half-written registry file; the next one may still match.
    }
  }
  return null;
}

/**
 * The title to give claude, or undefined when the session has no real name:
 * a chat whose name lookup failed is still titled by its id, and a local
 * session nobody named is titled by its directory.
 */
export function claudeName(meta: SessionMeta): string | undefined {
  const name = meta.chatName?.trim();
  if (!name) return undefined;
  if (isLocal(meta)) return meta.named ? name : undefined;
  return name === meta.chatId ? undefined : name;
}

/** A value safe inside single quotes on a shell command line. */
function shellQuoted(v: string): string {
  return `'${v.replace(/'/g, "'\\''")}'`;
}

/** The attributes of the `<channel>` tag the model reads a message in. */
export function channelMeta(
  message: IncomingMessage,
  chatName = message.chatName
): Record<string, string> {
  return {
    chatId: message.chatId,
    // Which chat this is by name: a session can get messages from chats linked
    // to it, and the id alone does not say which one a person means.
    ...(chatName && chatName !== message.chatId ? { chatName } : {}),
    // Only on a message in a thread. A thread's own session needs no telling,
    // but a session a chat is linked to gets all its threads at once, with no
    // thread seeded; the id is what lets it read a thread's history.
    ...(message.threadId ? { threadId: message.threadId } : {}),
    senderId: message.senderId,
    messageId: message.messageId,
    // Omitted rather than blank when unresolved — an empty attribute would
    // read as "this message has no sender".
    ...(message.senderName ? { sender: message.senderName } : {}),
    ...(message.mentionsYou === undefined
      ? {}
      : { mentionYou: String(message.mentionsYou) }),
    ...(message.mentions?.length ? { mentions: formatMentions(message.mentions) } : {}),
    // On every message, owners' included, so a missing attribute is never read
    // as either. "guest" rather than the config's "allows": the word has to
    // tell the model how to treat the speaker, not how they got in.
    role: message.fromOwner === false ? "guest" : "owner",
    // Only on a guest's message, and only as a reminder: the rule itself is in
    // the channel instructions. Those are injected once per session and a
    // resumed one keeps the copy it started with, so a rule that arrived after
    // a session began reaches it nowhere else. On an owner's message it would
    // be noise, and noise on every message is how an attribute stops being
    // read at all.
    ...(message.fromOwner === false
      ? { note: "guest: risky actions need the owner's OK" }
      : {}),
  };
}

/**
 * `mentions` as the channel tag carries it: `CoKo=ou_93…; 张三(测试)=ou_11…`.
 *
 * Kept out of the message text, where `@张三(测试)(ou_…)` would leave the model
 * guessing which parentheses are the name. An open id has a fixed shape, so
 * each entry splits unambiguously at its last `=` whatever the name holds.
 * Quotes and line breaks are the only things taken out of a name: the value
 * sits inside a quoted attribute.
 */
export function formatMentions(mentions: MentionRef[]): string {
  return mentions
    .map((m) => `${m.name.replace(/["\r\n]/g, " ").trim() || m.id}=${m.id}`)
    .join("; ");
}

/**
 * What a session woken after a restart is told. It arrives like a chat message,
 * so the Stop hook wants a reply to it — hence the explicit empty reply for the
 * common case of nothing to carry on with.
 */
export const RESTART_WAKE_TEXT =
  "cork just restarted. If you were in the middle of something for this chat, " +
  "check where it got to before redoing anything, and carry on, replying " +
  "through the reply tool as usual. If there is nothing to continue, call the " +
  "reply tool with empty text — nothing is sent to the chat.";

/** A session that spoke this recently when the daemon starts was cut off mid-work. */
export const RESTART_RECENT_WRITE_MS = 60_000;

/**
 * When the session last took part in the conversation: the newest `user` or
 * `assistant` row with a timestamp — every model output and tool call, every
 * tool result, message and notification is one. Not the file's mtime: claude
 * writes bookkeeping rows as it exits (`last-prompt`, `cost-state`,
 * `bridge-session`…), so a restart that kills an idle pane freshens every live
 * transcript, and every session used to be woken.
 */
export function lastConversationAt(workspace: string, sessionId: string): number {
  return (
    findLastTranscriptRow(workspace, sessionId, (row) => {
      const r = row as { type?: unknown; timestamp?: unknown };
      if (r.type !== "user" && r.type !== "assistant") return null;
      const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
      return Number.isFinite(at) ? at : null;
    }) ?? 0
  );
}
/** How old a `cork restart` record may be and still count. */
export const RESTART_RECORD_MAX_AGE_MS = 2 * 60_000;

/**
 * Called by `cork restart` just before it restarts the daemon, while every pane
 * is still alive: note the chat sessions claude itself says are not idle — mid
 * turn, waiting on a dialog, or running a background shell or monitor — for
 * the next daemon to wake. A long command or a quiet background job leaves the
 * transcript untouched for minutes, so the transcript alone would miss these;
 * claude's status is gone once its process is, so it has to be read now.
 */
export function recordBusyBeforeRestart(now = Date.now()): string[] {
  const keys: string[] = [];
  for (const tmuxName of liveTmuxSessions()) {
    if (!tmuxName.startsWith(TMUX_PREFIX)) continue;
    const key = tmuxName.slice(TMUX_PREFIX.length);
    const meta = loadSession(key);
    if (!meta || isLocal(meta)) continue;
    const status = claudeSessionStatus(meta.sessionId);
    if (status && status !== "idle") keys.push(key);
  }
  try {
    fs.writeFileSync(paths.wakeFile, JSON.stringify({ at: now, keys }), "utf-8");
  } catch (err) {
    logger.warn("could not record busy sessions", { err: (err as Error).message });
  }
  return keys;
}

/** The keys `cork restart` recorded, when recent enough; the record is used once. */
function takeRestartRecord(now: number): string[] {
  let rec: { at?: number; keys?: unknown } | undefined;
  try {
    rec = JSON.parse(fs.readFileSync(paths.wakeFile, "utf-8"));
  } catch {
    return [];
  } finally {
    try {
      fs.rmSync(paths.wakeFile, { force: true });
    } catch {}
  }
  if (typeof rec?.at !== "number" || now - rec.at > RESTART_RECORD_MAX_AGE_MS) return [];
  return Array.isArray(rec.keys) ? rec.keys.filter((k): k is string => typeof k === "string") : [];
}

/**
 * The pane's text, including enough scrollback to hold a long input.
 *
 * `capture-pane` alone returns the VISIBLE region, and a multi-line goal is
 * taller than the pane: the `❯` marking the start of the input box scrolls off
 * the top, and the check for "is the command at the prompt" then has nothing to
 * find. That is not hypothetical — a 21-line goal on a 154x47 pane (the web
 * terminal resizes it to the browser's viewport) filled the screen with its own
 * continuation lines and the command was never submitted.
 */
function capturePane(tmuxName: string): string {
  // `-e` keeps the escape sequences, which is the only way to tell claude's
  // grey placeholder ("Try \"fix typecheck errors\"", or a suggested next
  // prompt it wrote from your last message) apart from text someone typed:
  // stripped of colour the two are identical, and cork has read a suggestion
  // as a leftover draft before.
  return execSync(corkTmux(`capture-pane -t "${tmuxName}" -p -e -S -${CAPTURE_SCROLLBACK}`), {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** The pane's visible text, or "" when it cannot be read yet. */
function capturePaneSafe(tmuxName: string): string {
  try {
    return execSync(corkTmux(`capture-pane -t "${tmuxName}" -p`), {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    return ""; // pane not up yet
  }
}

/** Single-quote for /bin/sh, the way tmux will receive it. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

type SessionState = "inactive" | "starting" | "connected";

interface QueuedMessage {
  chatId: string;
  content: string;
  meta: Record<string, string>;
}

interface PendingReaction {
  messageId: string;
  reactionId: string;
  /** The chat the message is in, when it is not the session's own — a
   * message from a linked chat. */
  chatId?: string;
}

/** How many delivered message ids a session remembers the chat of. */
const INBOUND_CHATS_MAX = 500;

interface ActiveSession {
  key: string;
  meta: SessionMeta;
  state: SessionState;
  messageQueue: QueuedMessage[];
  startingTimer?: ReturnType<typeof setTimeout>;
  // Two independent readiness gates. Connection completes only when both
  // are true. Decoupled because either event can in principle land first,
  // and we never want to flush queued messages before the dialog is gone.
  channelRegistered: boolean;
  dialogDismissed: boolean;
  pendingReactions: PendingReaction[];
  /** Most recent real inbound Lark message id for this session. Used to send
   * the model's reply back into the right thread (im.message.reply). Updated
   * on each real dispatch; not touched by synthetic system messages. */
  lastInboundMessageId?: string;
  /**
   * Message id → chat, for the messages delivered to this session lately. A
   * reply quoting one lands in that message's chat whatever else it says, so
   * the daemon checks the quote against the chat the reply is meant for. Kept
   * in memory only; an id it has forgotten is looked up from the channel.
   */
  inboundChats?: Map<string, string>;
  /** Per-session transcript watcher — created at spawn, stopped at killTmux. */
  transcriptWatcher?: TranscriptWatcher;
}

/**
 * Manages Claude Code sessions via tmux + UDS.
 *
 * State machine per session:
 *   inactive → starting → connected
 *      ↑         |            |
 *      |      timeout/        |
 *      |      failure         |
 *      |_________|     disconnect
 *      |_____________________|
 *
 * Events:
 * - "reply" (sessionKey, content) — reply from Claude, forward to Lark
 * - "notify" (sessionKey, text) — cork itself has something to tell the chat
 *   (an autopilot run finished, stalled, or could not be restarted)
 */
/** The first non-empty line of a text, capped — for a one-line chat notice. */
function firstLineOf(text: string, max: number): string {
  const line = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return [...line].length <= max ? line : `${[...line].slice(0, max).join("")}…`;
}

export class SessionManager extends EventEmitter {
  private sessions = new Map<string, ActiveSession>();
  /**
   * Sessions whose dialog cork is working right now — the background check
   * stays quiet for these, or cork reports its own keystrokes to the chat.
   *
   * Counted rather than flagged: switchModel holds it across the whole picker
   * walk and calls answerDialog inside that, so a plain set would be cleared
   * by the inner call while the outer one was still driving.
   */
  private dialogDrivers = new Map<string, number>();
  private udsServer: UdsServer | null = null;
  /** The sweep that stops panes left alone for too long — see startIdleStop. */
  private idleTimer?: ReturnType<typeof setInterval>;

  /**
   * (channel, chatId, threadId) → session id.
   *
   * A session id says nothing about the chat it serves (see store.ts), so
   * routing an inbound message needs this lookup. Built lazily from the store
   * the first time it is asked for, then maintained in memory: a message must
   * not cost a directory scan, and the daemon is the only writer.
   */
  private idIndex = new Map<string, string>();
  private idIndexLoaded = false;

  constructor(private config: CorkConfig) {
    super();
  }

  /**
   * The bot's name and open id on a channel, plus the primary owner it works
   * for; set by the daemon once channels are up. Read at every pane launch, so
   * a session started after a late identity resolution still gets it.
   */
  identify?: (
    channel: string
  ) => { name: string; openId: string; owner?: { name: string; openId: string } } | undefined;

  private static indexKey(
    channel: string,
    chatId: string,
    threadId?: string
  ): string {
    // NUL cannot appear in any of the three, so this join is unambiguous.
    return `${channel}\u0000${chatId}\u0000${threadId ?? ""}`;
  }

  private loadIdIndex(): void {
    if (this.idIndexLoaded) return;
    this.idIndexLoaded = true;
    for (const { key, meta } of listSessions()) this.rememberId(key, meta);
  }

  private rememberId(key: string, meta: SessionMeta): void {
    this.idIndex.set(
      SessionManager.indexKey(meta.channel ?? "lark", meta.chatId, meta.threadId),
      key
    );
  }

  private forgetId(meta: SessionMeta): void {
    this.idIndex.delete(
      SessionManager.indexKey(meta.channel ?? "lark", meta.chatId, meta.threadId)
    );
  }

  /**
   * The id of the session serving this chat/thread, or undefined when none
   * exists yet. The store is consulted only on a miss so that a session created
   * by another process (the migration script, say) is still found.
   */
  private keyFor(
    channel: string,
    chatId: string,
    threadId?: string
  ): string | undefined {
    this.loadIdIndex();
    const hit = this.idIndex.get(
      SessionManager.indexKey(channel, chatId, threadId)
    );
    if (hit) return hit;
    const found = findSessionId(channel, chatId, threadId);
    if (found) {
      this.idIndex.set(
        SessionManager.indexKey(channel, chatId, threadId),
        found
      );
      return found;
    }
    return undefined;
  }

  /**
   * Public form of keyFor — the id of the session serving a chat/thread, or
   * undefined when it has none yet. Used for log context and for addressing a
   * session the caller did not already hold.
   */
  sessionKeyFor(
    channel: string,
    chatId: string,
    threadId?: string
  ): string | undefined {
    return this.keyFor(channel, chatId, threadId);
  }

  /** As keyFor, but mints an id when the chat has no session yet. */
  private keyForOrNew(
    channel: string,
    chatId: string,
    threadId?: string
  ): string {
    const existing = this.keyFor(channel, chatId, threadId);
    if (existing) return existing;
    const key = newSessionId();
    this.idIndex.set(SessionManager.indexKey(channel, chatId, threadId), key);
    return key;
  }

  setUdsServer(uds: UdsServer): void {
    this.udsServer = uds;

    uds.on("register", (key: string) => {
      this.onChannelRegistered(key);
    });

    uds.on("disconnect", (key: string) => {
      this.onChannelDisconnected(key);
    });
  }

  getSession(
    channel: string,
    chatId: string,
    threadId?: string
  ): ActiveSession | undefined {
    const key = this.keyFor(channel, chatId, threadId);
    return key ? this.sessions.get(key) : undefined;
  }

  getSessionByKey(key: string): ActiveSession | undefined {
    return this.sessions.get(key);
  }

  /** Where a session lands when nobody says otherwise — the web view offers it
   * as the prefilled workspace when creating one. */
  defaultWorkspace(): string {
    return resolveWorkspacePath(this.config.defaultWorkspace);
  }

  /** Whether a session record exists in memory or on disk for this chat/thread.
   * Used to detect a brand-new thread (no record yet) that needs seeding. */
  sessionExists(channel: string, chatId: string, threadId?: string): boolean {
    const key = this.keyFor(channel, chatId, threadId);
    if (!key) return false;
    return this.sessions.has(key) || loadSession(key) !== null;
  }

  /**
   * Whether a group chat requires an @bot mention. Saved chat settings take
   * precedence over the channel default, which also applies to the first message.
   */
  getMentionRequired(channel: string, chatId: string): boolean {
    const key = this.keyFor(channel, chatId);
    const meta = key ? this.sessions.get(key)?.meta ?? loadSession(key) : undefined;
    return meta ? meta.mentionRequired ?? true : this.defaultMentionRequired(channel);
  }

  private defaultMentionRequired(channel: string): boolean {
    if (channel === "lark" || channel === "slack") {
      return this.config.channels[channel]?.defaultMentionRequired ?? true;
    }
    return true;
  }

  private initialMentionRequired(channel: string, chatId: string, threadId?: string): boolean {
    // The adapter uses the parent chat's mention setting for all of its threads.
    return threadId ? this.getMentionRequired(channel, chatId) : this.defaultMentionRequired(channel);
  }

  /**
   * Who `/allow` let into a chat, threads included. Read from the chat's main
   * session like mentionRequired; empty for a chat with no record yet.
   */
  getAllows(channel: string, chatId: string): string[] {
    const key = this.keyFor(channel, chatId);
    if (!key) return [];
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    return meta?.allows ?? [];
  }

  /**
   * Add to and remove from a chat's allows, on the main session's meta — live
   * on the next message, no restart. A chat with no session yet gets its
   * record now, without starting Claude. Anyone `admitted` already (an owner,
   * or on the channel-wide list) counts as already allowed: a second entry
   * would only outlive their removal from there, and removing them here
   * cannot take away what that list grants.
   */
  updateAllows(
    message: IncomingMessage,
    add: string[],
    remove: string[],
    admitted: (id: string) => boolean
  ): AllowsChange {
    const session = this.ensureSession({ ...message, threadId: undefined });
    return this.changeAllows(session, add, remove, admitted);
  }

  /**
   * updateAllows for `cork allow` / `cork disallow`: the chat named by id, which
   * must have a record already — there is no message to make one from. A linked
   * chat's own record is the one changed, since admission reads the chat a
   * message arrives in.
   */
  updateChatAllows(
    channel: string,
    chatId: string,
    add: string[],
    remove: string[],
    admitted: (id: string) => boolean
  ): AllowsChange | undefined {
    const key = this.keyFor(channel, chatId);
    const meta = key ? loadSession(key) : null;
    if (!key || !meta) return undefined;
    const session = this.sessions.get(key) ?? this.ensureSession({
      channel,
      chatId,
      chatType: meta.chatType,
      chatName: meta.chatName,
    } as IncomingMessage);
    return this.changeAllows(session, add, remove, admitted);
  }

  private changeAllows(
    session: ActiveSession,
    add: string[],
    remove: string[],
    admitted: (id: string) => boolean
  ): AllowsChange {
    const allows = [...(session.meta.allows ?? [])];
    const change: AllowsChange = { added: [], removed: [], unchanged: [] };
    for (const id of add) {
      if (allows.includes(id) || admitted(id)) change.unchanged.push(id);
      else {
        allows.push(id);
        change.added.push(id);
      }
    }
    for (const id of remove) {
      const i = allows.indexOf(id);
      if (i < 0) change.unchanged.push(id);
      else {
        allows.splice(i, 1);
        change.removed.push(id);
      }
    }
    if (change.added.length || change.removed.length) {
      if (allows.length) session.meta.allows = allows;
      else delete session.meta.allows;
      saveSession(session.key, session.meta);
      logger.info("allows updated", {
        key: session.key,
        added: change.added,
        removed: change.removed,
      });
    }
    return change;
  }

  /**
   * Update a chat's @bot requirement. Writes through the same SessionMeta
   * object the rest of the manager persists, so a later dispatch save can
   * never clobber it with a stale value.
   */
  setMentionRequired(channel: string, chatId: string, value: boolean): void {
    const key = this.keyFor(channel, chatId);
    if (!key) return;
    const session = this.sessions.get(key);
    if (session) {
      session.meta.mentionRequired = value;
      saveSession(key, session.meta);
      return;
    }
    // No live session: update the persisted meta directly if one exists.
    // If none exists yet, there is nothing to act on — the session will be
    // created with the default on its first message.
    const meta = loadSession(key);
    if (meta) {
      meta.mentionRequired = value;
      saveSession(key, meta);
    }
  }

  /**
   * Name a session whose chat title wasn't known when it was created.
   * `prepareSession` warms a chat before anyone has spoken in it, so it has
   * only the chat id to go on; the caller looks the title up afterwards and
   * hands it here rather than making the warm-up wait on an API round trip.
   */
  setChatName(channel: string, chatId: string, name: string): void {
    if (!name) return;
    const key = this.keyFor(channel, chatId);
    if (!key) return;
    const session = this.sessions.get(key);
    if (session) {
      session.meta.chatName = name;
      saveSession(key, session.meta);
      return;
    }
    const meta = loadSession(key);
    if (meta) {
      meta.chatName = name;
      saveSession(key, meta);
    }
  }

  /**
   * Ensure session metadata is loaded into memory (from disk or newly created).
   * Does NOT start tmux — just loads metadata.
   */
  ensureSession(message: IncomingMessage): ActiveSession {
    const key = this.keyForOrNew(
      message.channel,
      message.chatId,
      message.threadId
    );

    let session = this.sessions.get(key);
    if (session) return session;

    const existingMeta = loadSession(key);
    const sid = existingMeta?.sessionId || uuidv4();
    const workspace =
      existingMeta?.workspace ||
      resolveWorkspacePath(this.config.defaultWorkspace);

    const meta: SessionMeta = existingMeta || {
      sessionId: sid,
      channel: message.channel,
      chatId: message.chatId,
      threadId: message.threadId,
      chatType: message.chatType,
      chatName: message.chatName || message.chatId,
      workspace,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastMessagePreview: "",
      claudeSessionStarted: false,
      mentionRequired: this.initialMentionRequired(message.channel, message.chatId, message.threadId),
      ...(message.threadId ? {} : { ownerNotices: false }),
    };

    session = {
      key,
      meta,
      state: "inactive",
      messageQueue: [],
      channelRegistered: false,
      dialogDismissed: false,
      pendingReactions: [],
    };
    this.sessions.set(key, session);

    // Persist newly-minted meta immediately so any accepted message creates
    // a visible session record — including slash commands that short-circuit
    // before dispatch (e.g. /mention-off, /status). Existing on-disk meta
    // already reflects what is persisted, so no rewrite is needed.
    if (!existingMeta) {
      saveSession(key, meta);
    }

    return session;
  }

  trackPendingReaction(
    key: string,
    messageId: string,
    reactionId: string,
    chatId?: string
  ): void {
    const session = this.sessions.get(key);
    if (!session) return;
    session.pendingReactions.push({
      messageId,
      reactionId,
      ...(chatId && chatId !== session.meta.chatId ? { chatId } : {}),
    });
  }

  /** The session a chat's messages are linked to, or undefined. */
  linkOf(channel: string, chatId: string): string | undefined {
    const key = this.keyFor(channel, chatId);
    if (!key) return undefined;
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    return meta?.linkTo || undefined;
  }

  /** The session that handles a message from this chat/thread: the link's
   * target when the chat is linked, the chat's own otherwise. */
  deliveryKey(channel: string, chatId: string, threadId?: string): string | undefined {
    return this.linkOf(channel, chatId) ?? this.keyFor(channel, chatId, threadId);
  }

  /** Whether a session may send to this chat: its own, or one linked to it. */
  mayReplyTo(key: string, chatId: string): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    if (meta.chatId === chatId) return true;
    return this.linkOf(meta.channel ?? "lark", chatId) === key;
  }

  /** The chat of a message delivered to this session lately, if remembered. */
  inboundChat(key: string, messageId: string): string | undefined {
    return this.sessions.get(key)?.inboundChats?.get(messageId);
  }

  private rememberInbound(session: ActiveSession, messageId: string, chatId: string): void {
    const map = (session.inboundChats ??= new Map());
    map.set(messageId, chatId);
    if (map.size > INBOUND_CHATS_MAX) map.delete(map.keys().next().value!);
  }

  /** Every record, the in-memory copy where there is one. */
  private allRecords(): LinkRecord[] {
    return listSessions().map(({ key, meta }) => ({
      key,
      meta: this.sessions.get(key)?.meta ?? meta,
    }));
  }

  /**
   * Send a chat's messages to another session (see links.ts). The chat gets a
   * record if it has none, holding its settings; a Claude of its own that is
   * running is stopped, since nothing reaches it any more. The target is
   * started, so a message sent to it next finds it up.
   */
  link(
    channel: string,
    chatId: string,
    to: string,
    chatType: "p2p" | "group" = "group"
  ): LinkCheck {
    // A chat with no record says nothing about being a direct message; the
    // caller, which can ask the channel, says so instead.
    if (chatType === "p2p") return { ok: false, error: "a direct message cannot be linked" };
    const check = checkLink(this.allRecords(), channel, chatId, to);
    if (!check.ok) return check;
    const session = this.ensureSession({
      channel,
      chatId,
      chatType,
      messageId: "",
      senderId: "",
      text: "",
    } as IncomingMessage);
    session.meta.linkTo = to;
    saveSession(session.key, session.meta);
    // Whatever state memory says: a pane can outlive what this daemon knows.
    // Its threads' too — nothing reaches them any more either.
    for (const key of findChatSessionIds(channel, chatId)) this.stopSessionByKey(key);
    this.stopSessionByKey(session.key);
    logger.info("linked chat", { channel, chatId, key: session.key, to });
    this.startSessionByKey(to);
    return { ok: true };
  }

  /** Give a linked chat back its own session, reusing its record. */
  unlink(channel: string, chatId: string): LinkCheck {
    const check = checkUnlink(this.allRecords(), channel, chatId);
    if (!check.ok) return check;
    const key = this.keyFor(channel, chatId)!;
    const session = this.sessions.get(key);
    const meta = session?.meta ?? loadSession(key)!;
    delete meta.linkTo;
    saveSession(key, meta);
    logger.info("unlinked chat", { channel, chatId, key });
    this.startSessionByKey(key);
    return { ok: true };
  }

  /**
   * Take every ack this session is still holding, emptying the queue.
   *
   * Called when the model speaks. It clears the lot rather than one per reply
   * because a reply cannot say which message it answers — nothing in the reply
   * carries a message id, and the newest inbound id is only a guess that goes
   * wrong the moment a second message arrives mid-turn. What a reply does prove
   * is that everything queued before it has been dealt with, whether answered
   * or deliberately passed over.
   *
   * The old code popped exactly one, which assumed every message draws exactly
   * one reply. A turn that stays silent broke that assumption permanently: the
   * queue kept an entry forever, and every later reply cleared someone else's
   * ack, leaving the acknowledged message wearing one and an ignored message
   * clean.
   */
  takePendingReactions(key: string, chatId?: string): PendingReaction[] {
    const session = this.sessions.get(key);
    if (!session) return [];
    if (chatId === undefined) return session.pendingReactions.splice(0);
    // A reply into one chat says nothing about another linked chat's backlog:
    // only that chat's acks come off.
    const own = session.meta.chatId;
    const taken: PendingReaction[] = [];
    session.pendingReactions = session.pendingReactions.filter((p) => {
      if ((p.chatId ?? own) !== chatId) return true;
      taken.push(p);
      return false;
    });
    return taken;
  }

  /**
   * Dispatch a user message to the appropriate Claude Code session.
   * Handles the 3-state machine: inactive → starting → connected.
   */
  async dispatch(
    message: IncomingMessage
  ): Promise<void> {
    const linkTo = this.linkOf(message.channel, message.chatId);
    if (linkTo) {
      if (this.dispatchLinked(message, linkTo)) return;
      // The target is gone: the link points nowhere, so the chat is its own
      // again rather than silent.
      logger.warn("link target missing, chat unlinked", { chatId: message.chatId, linkTo });
      const own = this.ensureSession({ ...message, threadId: undefined });
      delete own.meta.linkTo;
      saveSession(own.key, own.meta);
    }

    const key = this.keyForOrNew(
      message.channel,
      message.chatId,
      message.threadId
    );
    let session = this.sessions.get(key);

    if (!session) {
      session = this.ensureSession(message);
    }

    // Update meta
    session.lastInboundMessageId = message.messageId;
    session.meta.lastActiveAt = new Date().toISOString();
    const firstLine = message.text.split("\n").find((l) => l.trim()) || "";
    session.meta.lastMessagePreview = firstLine.slice(0, 50);
    if (message.chatName) {
      session.meta.chatName = message.chatName;
    }
    if (message.threadRootId) {
      // Written every time rather than only when missing: the value is
      // constant for a thread, so this costs one assignment inside a save that
      // was happening anyway, and it repairs sessions recorded before the
      // field existed without a migration.
      session.meta.threadRootId = message.threadRootId;
    }
    saveSession(key, session.meta);
    this.rememberInbound(session, message.messageId, message.chatId);

    const udsMsg: QueuedMessage = {
      chatId: message.chatId,
      content: message.text,
      meta: channelMeta(message, session.meta.chatName),
    };
    this.deliver(session, udsMsg);
  }

  /**
   * A message from a linked chat: the chat's own record keeps its activity and
   * name, and the message goes to the target session, tagged with the chat it
   * came from. False when the target has no record.
   */
  private dispatchLinked(message: IncomingMessage, to: string): boolean {
    const targetMeta = this.sessions.get(to)?.meta ?? loadSession(to);
    if (!targetMeta) return false;

    // Threads follow their chat: the whole-chat record stands for all of it.
    const own = this.ensureSession({ ...message, threadId: undefined });
    own.meta.lastActiveAt = new Date().toISOString();
    own.meta.lastMessagePreview =
      (message.text.split("\n").find((l) => l.trim()) || "").slice(0, 50);
    if (message.chatName) own.meta.chatName = message.chatName;
    if (message.chatType) own.meta.chatType = message.chatType;
    saveSession(own.key, own.meta);

    const target = this.sessionByKey(to, targetMeta);
    // Its own idle clock: a session handling a linked chat is in use.
    target.meta.lastActiveAt = new Date().toISOString();
    saveSession(to, target.meta);
    this.rememberInbound(target, message.messageId, message.chatId);

    this.deliver(target, {
      chatId: message.chatId,
      content: message.text,
      meta: channelMeta(message, own.meta.chatName),
    });
    return true;
  }

  /** The in-memory session for a key, loaded from its record if need be. */
  private sessionByKey(key: string, meta: SessionMeta): ActiveSession {
    let session = this.sessions.get(key);
    if (session) return session;
    session = {
      key,
      meta,
      state: "inactive",
      messageQueue: [],
      channelRegistered: false,
      dialogDismissed: false,
      pendingReactions: [],
    };
    this.sessions.set(key, session);
    this.rememberId(key, meta);
    return session;
  }

  private deliver(session: ActiveSession, udsMsg: QueuedMessage): void {
    const { key } = session;
    switch (session.state) {
      case "inactive":
        session.messageQueue.push(udsMsg);
        this.startSession(session);
        break;

      case "starting":
        session.messageQueue.push(udsMsg);
        logger.debug("session starting, message queued", { key });
        break;

      case "connected":
        this.sendToChannel(session, udsMsg);
        break;
    }
  }

  /**
   * Inject a synthetic user message — an auto-retry from the transcript watcher,
   * or text typed into the web terminal — into the session over the same UDS path
   * a real channel message would take, bypassing the meta updates and the queue.
   *
   * Deliberately does NOT touch `lastInboundMessageId`: it is not a real platform
   * message, so a reply must still thread onto the last one that was (otherwise
   * Lark's im.message.reply would be handed an id it has never heard of).
   *
   * Returns false if the session is not currently connected — the caller should
   * treat that as "drop silently".
   */
  dispatchSystemMessage(
    key: string,
    chatId: string,
    text: string,
    senderId: string,
    origin = "cork-watcher"
  ): boolean {
    const session = this.sessions.get(key);
    if (!session || session.state !== "connected") {
      logger.info("system message skipped — session not connected", {
        key,
        state: session?.state,
      });
      return false;
    }
    const udsMsg: QueuedMessage = {
      chatId,
      content: text,
      meta: {
        chatId,
        senderId,
        messageId: `${origin}-${Date.now()}`,
      },
    };
    this.sendToChannel(session, udsMsg);
    return true;
  }

  /**
   * Type a slash command into the session's pane, and confirm claude code took
   * it as a COMMAND rather than as a message.
   *
   * That confirmation is the whole point. Two ways this fails silently, both
   * observed:
   *
   *   - anything already in the input box puts our text after it, so `/goal`
   *     is no longer at the start of the line and the whole thing is sent as an
   *     ordinary chat message. Nothing reports this.
   *   - past ~800 characters claude folds the input into a pasted block, with
   *     the same result. (Callers keep commands far below that.)
   *
   * A third, found the same way: sending the text and the Enter back to back
   * loses the Enter. The command sits in the input box unsubmitted, and the
   * pane looks exactly like a prompt waiting for input. Hence the pause between
   * them, and the Enter re-pressed while waiting.
   *
   * So: clear the input first, type, pause, submit, then look for the command
   * in the transcript. Do NOT try to read the input box back instead — an empty one
   * shows placeholder text that looks exactly like content, and the check would
   * be pinned to whatever claude's placeholder says this month.
   *
   * Cork does not wait for the model to be idle — an autopilot run that is working
   * never is. What it waits for instead is the command to actually run, which
   * is not the same as it being accepted:
   *
   *   - while the model is between tool calls, a slash command runs at once;
   *   - while the model is streaming, the TUI QUEUES the input ("Press up to
   *     edit queued messages") and runs it when the turn ends — measured at
   *     over ten seconds.
   *
   * Both look identical from outside, which is why the confirmation window is
   * generous rather than tight.
   */
  async sendSlashCommand(
    key: string,
    command: string,
    // Test seam, like runScriptCommand's timeout: the real waits are tens of
    // seconds, which is right in production and useless in a unit test.
    timing: {
      confirmMs?: number;
      quietMs?: number;
      settleMs?: number;
      startMs?: number;
    } = {}
  ): Promise<{ ok: boolean; reason?: string }> {
    const session = this.sessions.get(key);
    const meta = session?.meta ?? loadSession(key);
    if (!meta) return { ok: false, reason: "no such session" };

    const tmuxName = `${TMUX_PREFIX}${key}`;
    // The pane may not be up at all: a session nothing has spoken to since the
    // daemon started has no claude process behind it. An ordinary message gets
    // a start for free — the dispatcher queues it and delivers it once the
    // session connects — but a slash command is typed straight into the pane,
    // so there has to be one first.
    if (!liveTmuxSessions().has(tmuxName)) {
      const started = await this.ensureConnected(
        key,
        timing.startMs ?? SESSION_START_WAIT_MS
      );
      if (!started) {
        return { ok: false, reason: "the session's terminal could not be started" };
      }
    }

    // Refuse outright while a dialog owns the screen. This is the one path in
    // cork that puts characters into the pane — messages and the watcher's
    // nudges go over UDS to the channel MCP and never touch it — and with a
    // dialog up those characters become keypresses: `s` in the model picker
    // means "this session only", a digit in a permission prompt picks an
    // answer. Worse, the check that guards typing looks for the last line
    // starting with the prompt marker, and a dialog's selected option starts
    // with the same marker, so it would report a clean prompt that is not one.
    const blocking = this.currentDialog(key);
    if (blocking) {
      return {
        ok: false,
        reason: `claude is showing a dialog (${blocking.title || "no title"}) — answer it first`,
      };
    }

    // Wait for claude to come out of the middle of a turn before typing.
    //
    // A slash command typed while the model is streaming does not reliably run
    // as a command: the TUI queues the input, and what happens to a queued
    // slash command is not something cork can count on — an end-to-end run had
    // one delivered to the model as an ordinary chat message, which set no goal
    // and reported nothing. Typed at a quiet moment it runs immediately, every
    // time.
    //
    // Bounded, and then sent anyway: an autopilot run that is working may never be
    // idle, and `/goal clear` still has to reach it. Best effort, with the
    // transcript check below as the thing that actually decides.
    await this.waitForQuietPane(meta.sessionId, timing.quietMs ?? QUIET_WAIT_MS);

    // Type it, and check it actually landed at the START of the input before
    // submitting. Anything already in the box pushes the command along the line,
    // and a `/goal` that is not first is not a command at all — it is sent as an
    // ordinary chat message, with nothing anywhere reporting it. That is not
    // hypothetical: an end-to-end run found the box holding a line no part of
    // cork had put there.
    //
    // Note what is checked: not "is the box empty" (an empty one shows
    // placeholder text that reads exactly like content, so that test would be
    // pinned to claude's placeholder wording), but "is OUR text at the front",
    // which is a fact about something cork itself just sent.
    const lines = command.split("\n");
    let typed = false;
    for (let attempt = 0; attempt < TYPE_ATTEMPTS && !typed; attempt++) {
      try {
        // Escape is NOT sent on the first attempt, because what it does depends
        // on the mode the pane is already in. Measured, with editorMode "vim"
        // (a user-level setting every cork session inherits), while the model
        // was streaming: Escape from INSERT only switches to NORMAL and the
        // model keeps going; Escape from NORMAL **interrupts the model**. A
        // pane sits in NORMAL after any earlier interrupt or stray Escape, so
        // sending one unconditionally means sometimes killing the turn cork was
        // only trying to type alongside.
        //
        // `i` alone reaches a typable state from every ordinary mode without
        // that risk: INSERT takes it as a character (the sweep below removes
        // it), NORMAL enters INSERT, and with editorMode "normal" there are no
        // modes to be in. Later attempts do send Escape, for the one state `i`
        // cannot leave: pressing `/` in NORMAL opens the **history filter**
        // panel — not vim's search, as this comment used to claim — where every
        // keystroke becomes filter text. Escape closes it, and claude's own
        // hint line there reads "Esc i / for slash commands".
        if (attempt > 0) {
          execSync(corkTmux(`send-keys -t "${tmuxName}" Escape`), { stdio: "pipe" });
        }
        execSync(corkTmux(`send-keys -t "${tmuxName}" i`), { stdio: "pipe" });
        // Empty the box in both directions. Backspace alone leaves anything
        // sitting after the cursor — measured: a draft cleared down to the
        // three characters the cursor had been left in front of, which the
        // next attempt then typed around. tmux's `-N` repeats the key without
        // one process per press.
        execSync(
          corkTmux(`send-keys -t "${tmuxName}" -N ${CLEAR_PRESSES} BSpace`),
          { stdio: "pipe" }
        );
        execSync(corkTmux(`send-keys -t "${tmuxName}" -N ${CLEAR_PRESSES} DC`), {
          stdio: "pipe",
        });

        // The first line goes in ALONE, and is checked before the rest follows.
        //
        // This is the only moment the check can work. Once the box holds more
        // lines than the pane is tall, the TUI shows the tail of the draft and
        // the `❯` marks wherever the display was cut — not the start of the
        // input — so "is the command at the front of the line" has nothing to
        // read. Verified on a 21-line goal: the text was all there, the `❯`
        // line was blank, and cork retyped over it three times.
        execSync(
          corkTmux(`send-keys -t "${tmuxName}" -l -- ${shellQuote(lines[0])}`),
          { stdio: "pipe" }
        );

        const settleBy = Date.now() + (timing.settleMs ?? PROMPT_SETTLE_MS);
        for (;;) {
          await new Promise((r) => setTimeout(r, TYPE_SETTLE_MS));
          typed = commandIsAtPrompt(capturePane(tmuxName), command);
          if (typed || Date.now() >= settleBy) break;
        }
        if (!typed) {
          // Logged here rather than after the lines below, where it used to sit
          // and could never run: `continue` had already been taken.
          logger.warn("input line did not start with the command, retrying", {
            key,
            attempt: attempt + 1,
          });
          continue; // clear and try again; nothing has been submitted
        }

        // The rest, line by line, with M-Enter (a soft newline) between them.
        // Claude folds any single input that is long OR pasted as several lines
        // into a `[Pasted text]` block, where a leading `/goal` is not a command
        // at all — sent as an ordinary message, silently. Typed this way each
        // line is its own short input, and the newlines still reach the
        // condition intact.
        for (const line of lines.slice(1)) {
          execSync(corkTmux(`send-keys -t "${tmuxName}" M-Enter`), { stdio: "pipe" });
          execSync(
            corkTmux(`send-keys -t "${tmuxName}" -l -- ${shellQuote(line)}`),
            { stdio: "pipe" }
          );
        }
        // Let the TUI take them in before Enter — see TYPE_SETTLE_MS.
        await new Promise((r) => setTimeout(r, TYPE_SETTLE_MS));
      } catch (err) {
        return { ok: false, reason: (err as Error).message };
      }
    }

    if (!typed) {
      return {
        ok: false,
        reason:
          "could not get a clean prompt to type into — something else is in the input box",
      };
    }

    try {
      execSync(corkTmux(`send-keys -t "${tmuxName}" Enter`), { stdio: "pipe" });
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }

    // Typed and submitted. Whether claude took it as a COMMAND is not settled
    // here: the answer lands in the transcript, sometimes a minute later if it
    // queued behind a turn, and the watcher is what reads it. Cork's own
    // notion of the task is `starting` / `stopping` until then, and every
    // message the user gets about it comes from that reading.
    return { ok: true };
  }

  /**
   * The pane's width in columns.
   *
   * Not the 200 cork asks for at `new-session`: tmux's `window-size latest`
   * resizes the window to whatever client attached last, and keeps that size
   * after the client leaves — the web terminal has left panes at 155 for days.
   * Every frame claude draws spans exactly this many columns, so reading a
   * dialog starts here.
   */
  private paneWidth(tmuxName: string): number | null {
    try {
      const out = execSync(
        corkTmux(`display-message -p -t "${tmuxName}" '#{pane_width}'`),
        { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
      ).trim();
      const n = Number(out);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }

  /**
   * When someone attached to this pane last typed into it, or null when nobody
   * is attached.
   *
   * Both ways in are ordinary tmux clients: `tmux -L cork attach` from a
   * terminal, and the web terminal, which runs `tmux attach` under a pty of
   * its own (see web/server.ts). So one question answers both — and
   * `client_activity` answers the second half, which is whether the person is
   * still there.
   */
  private clientActivity(tmuxName: string): number | null {
    let out: string;
    try {
      out = execSync(
        corkTmux(`list-clients -t "${tmuxName}" -F '#{client_activity}'`),
        { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
      ).trim();
    } catch {
      return null; // no such session; nothing is attached to it either
    }
    if (!out) return null; // the session exists, with nobody looking at it
    const times = out
      .split("\n")
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (times.length === 0) return null;
    return Math.max(...times) * 1000; // tmux reports seconds
  }

  /** The dialog this session is showing, or null. */
  currentDialog(key: string): Dialog | null {
    const tmuxName = `${TMUX_PREFIX}${key}`;
    const width = this.paneWidth(tmuxName);
    if (width === null) return null;
    return readDialog(capturePaneSafe(tmuxName), width);
  }

  /**
   * Whether cork is the one working a dialog right now.
   *
   * The background check must stay quiet while `switchModel` has the picker
   * open, or cork reports its own keystrokes to the chat as something needing
   * attention.
   */
  isDrivingDialog(key: string): boolean {
    return (this.dialogDrivers.get(key) ?? 0) > 0;
  }

  private beginDriving(key: string): void {
    this.dialogDrivers.set(key, (this.dialogDrivers.get(key) ?? 0) + 1);
  }

  private endDriving(key: string): void {
    const n = (this.dialogDrivers.get(key) ?? 0) - 1;
    if (n > 0) this.dialogDrivers.set(key, n);
    else this.dialogDrivers.delete(key);
  }

  /**
   * Answer the dialog on screen: walk the cursor onto `target` and press
   * Enter, or press Escape for "esc".
   *
   * Always by arrow keys, never by typing the option's number. Some of the
   * dialogs claude draws do not number their options at all (the trust screen
   * offers a bare "Yes, I trust this folder"), so a digit is not something
   * every dialog has — and pressing one into a dialog that reads digits
   * differently would answer a question nobody asked.
   *
   * The cursor is re-read after the arrows and before Enter. Moving it is
   * fire-and-forget, and an Enter on the wrong row is the one mistake here
   * that cannot be taken back.
   */
  async answerDialog(
    key: string,
    target: number | "esc",
    timing: { pollMs?: number } = {}
  ): Promise<{ ok: boolean; chosen?: string; title?: string; reason?: string }> {
    const tmuxName = `${TMUX_PREFIX}${key}`;
    const pollMs = timing.pollMs ?? PICKER_POLL_MS;
    const press = (keys: string) =>
      execSync(corkTmux(`send-keys -t "${tmuxName}" ${keys}`), { stdio: "pipe" });

    this.beginDriving(key);
    try {
      const before = this.currentDialog(key);
      if (!before) return { ok: false, reason: "there is no dialog on screen" };

      if (target === "esc") {
        press("Escape");
        await new Promise((r) => setTimeout(r, pollMs));
        this.dialogHandled(key);
        return { ok: true, title: before.title };
      }

      if (!before.answerable) {
        // Either there is nothing on screen to choose, or the list runs past
        // the bottom of it. Both mean the same thing here: a count walked from
        // what cork can see would land somewhere nobody chose.
        return { ok: false, reason: "no options to choose here" };
      }
      const want = before.options[target];
      if (!want) {
        return {
          ok: false,
          reason: `no option ${target + 1}, this one has ${before.options.length}`,
        };
      }
      if (before.selected === null) {
        return { ok: false, reason: "nothing is selected" };
      }

      const delta = target - before.selected;
      if (delta !== 0) {
        press(`-N ${Math.abs(delta)} ${delta > 0 ? "Down" : "Up"}`);
        await new Promise((r) => setTimeout(r, pollMs));
      }

      const after = this.currentDialog(key);
      if (!after || after.selected === null || after.options[after.selected]?.text !== want.text) {
        // The cursor would not go where cork's reading of the screen said it
        // would — that reading is wrong for this dialog, and the terminal is
        // where it can be answered.
        return {
          ok: false,
          reason: `could not select "${want.text}" — answer it in the terminal`,
        };
      }

      press("Enter");
      await new Promise((r) => setTimeout(r, pollMs));
      this.dialogHandled(key);
      return { ok: true, chosen: want.text, title: before.title };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    } finally {
      this.endDriving(key);
    }
  }

  /**
   * Cork answered the dialog, so the watcher must not announce it closing.
   *
   * Otherwise every `/pick` is reported twice: once by the reply, and again by
   * the next dialog check, which sees an empty screen and says so.
   */
  private dialogHandled(key: string): void {
    this.sessions.get(key)?.transcriptWatcher?.dialogHandled();
  }

  /**
   * What this session is on, or null when neither source can say.
   *
   * claude's own `/model` result line first — it is the name the picker
   * shows, and it says what this session was actually set to. Falling back to
   * the transcript when there is none: a session where nobody has run
   * `/model` is on whatever served its last turn. That second answer is
   * coarser — an id with no long-context variant, rendered by the same rule
   * the context readout uses — but it is right about the family and version.
   *
   * The status line is deliberately not read. It is the user's to customise,
   * and an earlier version keyed on "<model> | Context:" — a shape that holds
   * only for the status line this machine happens to have.
   */
  currentModel(key: string): string | null {
    const notice = lastModelNotice(capturePaneSafe(`${TMUX_PREFIX}${key}`));
    if (notice) return notice.model;
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return null;
    const id = lastTranscriptModel(meta.workspace, meta.sessionId);
    return id ? formatModelName(id) : null;
  }

  /**
   * Put this session on `requested` without moving the machine-wide default.
   *
   * `/model <name>` would be one step, and is the wrong one: it "behaves like
   * Enter" and writes the `model` field into user settings, which is the
   * default every NEW claude on this machine then starts with — cork would be
   * reaching outside the session it was asked about. The picker's `s` key is
   * the session-scoped path, and it leaves the settings file byte-identical.
   *
   * The walk is: type `/model`, read the rows, step the cursor onto the one the
   * user named, CONFIRM the cursor arrived, press `s`, then watch for either
   * the status line changing or the "Switch model?" cost confirmation. The
   * confirmation is not always raised — claude suppresses it once the cost has
   * been acknowledged — so it is watched for, never waited on.
   *
   * Two things are deliberately not done. The cursor is never moved on faith:
   * a re-read stands between the arrow keys and `s`, because pressing `s` on
   * the wrong row would quietly put the session on a model nobody asked for.
   * And an unrecognised dialog is never answered — it comes back to the caller
   * with its text, for a person to read.
   */
  async switchModel(
    key: string,
    requested: string,
    // Test seam, as on sendSlashCommand: the real waits are tens of seconds.
    timing: { drawMs?: number; settleMs?: number; pollMs?: number } = {}
  ): Promise<ModelResult> {
    const tmuxName = `${TMUX_PREFIX}${key}`;
    const width = this.paneWidth(tmuxName);
    if (width === null) return { ok: false, reason: "the session's terminal is not up" };

    this.beginDriving(key);
    try {
      return await this.walkModelPicker(key, tmuxName, width, requested, timing);
    } finally {
      this.endDriving(key);
    }
  }

  /**
   * Every model this session can reach, read off the picker and nothing more.
   *
   * The list cannot be known any other way: what a session is offered depends
   * on entitlements and moves with every release, so cork opens claude's own
   * picker, reads it, and closes it again. Opening it is a write to the pane —
   * hence the driving flag, so the watcher does not report cork's own keys —
   * but it is closed on every path out, including the failures.
   */
  async listModels(
    key: string,
    timing: { drawMs?: number; pollMs?: number } = {}
  ): Promise<{ ok: true; rows: PickerRow[] } | { ok: false; reason: string; screen?: string }> {
    const tmuxName = `${TMUX_PREFIX}${key}`;
    const width = this.paneWidth(tmuxName);
    if (width === null) return { ok: false, reason: "the session's terminal is not up" };

    this.beginDriving(key);
    try {
      const opened = await this.openModelPicker(key, tmuxName, width, timing);
      if (!opened.ok) return opened;
      try {
        execSync(corkTmux(`send-keys -t "${tmuxName}" Escape`), { stdio: "pipe" });
      } catch {
        // Already gone, or the pane is. The rows were read either way.
      }
      this.dialogHandled(key);
      return { ok: true, rows: opened.view.rows };
    } finally {
      this.endDriving(key);
    }
  }

  /**
   * Type `/model` and wait for the picker to be fully drawn.
   *
   * Shared by the switch and the listing so there is one answer to "is it up
   * yet": the picker replaces the screen, and a half-drawn frame parses as no
   * picker at all rather than as a shorter list.
   */
  private async openModelPicker(
    key: string,
    tmuxName: string,
    width: number,
    timing: { drawMs?: number; pollMs?: number }
  ): Promise<{ ok: true; view: PickerView } | { ok: false; reason: string; screen?: string }> {
    const pollMs = timing.pollMs ?? PICKER_POLL_MS;
    const opened = await this.sendSlashCommand(key, "/model");
    if (!opened.ok) {
      return { ok: false, reason: opened.reason ?? "could not type /model into the session" };
    }

    const drawDeadline = Date.now() + (timing.drawMs ?? PICKER_DRAW_MS);
    for (;;) {
      const view = parseModelPicker(capturePaneSafe(tmuxName), width);
      if (view) return { ok: true, view };
      if (Date.now() >= drawDeadline) {
        // If it is on screen after all, unread, close it: left open, the Enter
        // of the next slash command lands on it and means "set as default",
        // which moves every new claude on the machine. Matched on the picker's
        // title or its footer, never on "some dialog", so Escape never reaches
        // a prompt where, in vim NORMAL mode, it would interrupt the model.
        // Either one is enough: when claude rewords the picker, it is usually
        // only one of them that moves.
        const pane = capturePaneSafe(tmuxName);
        const d = readDialog(pane, width);
        const unread = PICKER_FOOTER.test(pane) || (d !== null && PICKER_TITLE.test(d.title));
        if (unread) {
          try {
            execSync(corkTmux(`send-keys -t "${tmuxName}" Escape`), { stdio: "pipe" });
          } catch {
            // The pane is gone; nothing is left open then.
          }
          // What it looked like goes back with the refusal, so a picker claude
          // has redrawn shows up in the chat as it is, not as a bare failure.
          return { ok: false, reason: "the model picker opened but cork could not read it", screen: pane };
        }
        return { ok: false, reason: "the model picker did not open" };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Type `/compact` (with any instructions after it) into the pane.
   *
   * Typed rather than sent over the channel: a channel message reaches claude
   * with slash commands disabled, so there it would be a sentence, not a
   * command.
   *
   * Refused while the model is mid-turn. A slash command typed into a turn is
   * queued by the TUI, and a queued one has been seen delivered to the model
   * as an ordinary message — the compaction would simply not happen, with a
   * confused reply in its place.
   *
   * Returns when the command is in, not when the compaction is done — that can
   * take minutes. `sentAt` is what waitForCompact reads from.
   */
  async compactSession(
    key: string,
    instructions: string
  ): Promise<{ ok: true; sentAt: number } | { ok: false; reason: string }> {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return { ok: false, reason: "no such session" };
    if (claudeSessionStatus(meta.sessionId) === "busy") {
      return { ok: false, reason: "the model is mid-turn — send /compact once it has finished" };
    }
    const sentAt = Date.now();
    const r = await this.sendSlashCommand(key, instructions ? `/compact ${instructions}` : "/compact");
    if (!r.ok) return { ok: false, reason: r.reason ?? "could not type /compact" };
    return { ok: true, sentAt };
  }

  /** The outcome of the `/compact` typed at `sinceMs`, or null if none came in time. */
  async waitForCompact(
    key: string,
    sinceMs: number,
    timing: { waitMs?: number; pollMs?: number } = {}
  ): Promise<CompactOutcome | null> {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return null;
    const deadline = Date.now() + (timing.waitMs ?? COMPACT_WAIT_MS);
    for (;;) {
      const outcome = readCompactOutcome(meta.workspace, meta.sessionId, sinceMs);
      if (outcome) return outcome;
      if (Date.now() >= deadline) return null;
      await new Promise((r) => setTimeout(r, timing.pollMs ?? COMPACT_POLL_MS));
    }
  }

  /**
   * Type `/exit` and see whether claude left.
   *
   * Leaving is read off tmux, not the transcript: claude records the `/exit`
   * row whether or not it goes — measured, with "Stay" chosen on the dialog
   * below, the row was there and the process was not gone.
   *
   * Four ways it can end before anything is typed or after:
   *   not-running  nothing to exit. Not started just to be stopped, which is
   *                what sendSlashCommand would otherwise do.
   *   autopilot    refused: the run's watcher restarts a dead pane, so the
   *                exit would last until its next tick.
   *   asking       claude put up a dialog instead of leaving. The one seen is
   *                "Background work is running", raised when a background
   *                shell would die with it. It is left for a person — the
   *                dialog watcher reports it and `/pick` answers it.
   *   exited       gone. The record stays; the next message resumes it.
   */
  async exitSession(
    key: string,
    timing: { waitMs?: number; pollMs?: number } = {}
  ): Promise<
    | { result: "exited" | "not-running" | "autopilot" }
    | { result: "asking"; title: string }
    | { result: "failed"; reason: string }
  > {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return { result: "failed", reason: "no such session" };
    const tmuxName = `${TMUX_PREFIX}${key}`;
    if (!liveTmuxSessions().has(tmuxName)) return { result: "not-running" };
    if (isRunning(loadAutopilot(key))) return { result: "autopilot" };
    if (claudeSessionStatus(meta.sessionId) === "busy") {
      return { result: "failed", reason: "the model is mid-turn — send /exit once it has finished" };
    }

    const r = await this.sendSlashCommand(key, "/exit");
    if (!r.ok) return { result: "failed", reason: r.reason ?? "could not type /exit" };

    const deadline = Date.now() + (timing.waitMs ?? EXIT_WAIT_MS);
    for (;;) {
      if (!liveTmuxSessions().has(tmuxName)) return { result: "exited" };
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, timing.pollMs ?? EXIT_POLL_MS));
    }

    const dialog = this.currentDialog(key);
    if (dialog) return { result: "asking", title: dialog.title };
    return { result: "failed", reason: "claude is still running after /exit" };
  }

  /** The picker walk itself. Split out so the caller owns the driving flag. */
  private async walkModelPicker(
    key: string,
    tmuxName: string,
    width: number,
    requested: string,
    timing: { drawMs?: number; settleMs?: number; pollMs?: number }
  ): Promise<ModelResult> {
    const pollMs = timing.pollMs ?? PICKER_POLL_MS;
    const press = (keys: string) =>
      execSync(corkTmux(`send-keys -t "${tmuxName}" ${keys}`), { stdio: "pipe" });
    const closePicker = () => {
      try {
        press("Escape");
      } catch {
        // Already gone, or the pane is. Nothing here can help either way.
      }
    };

    // What claude last said about a model, before cork asks for anything. A
    // switch is confirmed by a notice that was NOT already there: the pane
    // carries scrollback, and an old "Set model to Fable 5.1" would otherwise
    // read as this switch having worked.
    const noticeBefore = lastModelNotice(capturePaneSafe(tmuxName))?.line ?? null;

    const opened = await this.openModelPicker(key, tmuxName, width, timing);
    if (!opened.ok) return { ok: false, reason: opened.reason, screen: opened.screen };
    const view = opened.view;

    const choice = chooseModelRow(view.rows, requested);
    if (!choice.ok) {
      closePicker();
      // The rows go back with the refusal: the caller shows the list so the
      // answer to "then what can I have" is in the same message as the "no",
      // and a number off that list is what comes back.
      return {
        ok: false,
        reason: choice.reason,
        rows: view.rows,
        matched: choice.matched,
      };
    }

    // Already there: close the picker rather than switch to the model the
    // session is on. A no-op switch is not free — it invalidates the prompt
    // cache, so the next message re-reads the whole conversation.
    if (choice.row.current) {
      closePicker();
      return { ok: true, already: true, model: choice.row.modelName || choice.row.label };
    }

    const delta = choice.index - view.cursor;
    if (delta !== 0) {
      try {
        press(`-N ${Math.abs(delta)} ${delta > 0 ? "Down" : "Up"}`);
      } catch (err) {
        closePicker();
        return { ok: false, reason: (err as Error).message };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }

    // Read it back. The arrow keys are fire-and-forget, the row order is
    // claude's to change, and `s` acts on wherever the cursor actually is.
    const after = parseModelPicker(capturePaneSafe(tmuxName), width);
    if (!after || after.rows[after.cursor]?.label !== choice.row.label) {
      closePicker();
      return {
        ok: false,
        reason: `could not put the cursor on ${choice.row.label}`,
      };
    }

    try {
      press("s");
    } catch (err) {
      closePicker();
      return { ok: false, reason: (err as Error).message };
    }

    const want = choice.row;
    const settleDeadline = Date.now() + (timing.settleMs ?? MODEL_SETTLE_MS);
    let answeredConfirm = false;
    for (;;) {
      const pane = capturePaneSafe(tmuxName);

      const yes = switchConfirmYes(pane, width);
      if (yes !== null) {
        // Answer it once. Twice would mean cork is in a loop it cannot see.
        if (answeredConfirm) {
          return {
            ok: false,
            reason: "the switch confirmation came back after being answered",
            screen: pane,
          };
        }
        answeredConfirm = true;
        const answered = await this.answerDialog(key, yes, { pollMs });
        if (!answered.ok) return { ok: false, reason: answered.reason, screen: pane };
        continue;
      }

      if (!parseModelPicker(pane, width)) {
        const notice = lastModelNotice(pane);
        if (notice && notice.line !== noticeBefore) {
          if (notice.kind === "set") return { ok: true, model: notice.model };
          // "Kept model as X" — the picker closed without switching. The row
          // already in use is answered further up, so this is not that.
          return {
            ok: false,
            reason: `claude kept the model as ${notice.model}`,
            screen: pane,
          };
        }
        // The picker is gone and claude has said nothing: something else is
        // on screen — a consent prompt, a PreModelSwitch hook asking. Cork
        // does not press keys into a dialog it cannot name; the caller shows
        // it to a person instead.
        const other = readDialog(pane, width);
        if (other) {
          return {
            ok: false,
            reason: `claude is asking something cork does not recognise: ${other.title}`,
            screen: pane,
          };
        }
      }

      if (Date.now() >= settleDeadline) {
        // The picker is gone, nothing else is on screen, and no notice could
        // be read — claude's wording moved. The switch went through; only the
        // name for it is missing, so the reply uses the word that was asked
        // for rather than refusing a switch that happened.
        if (!parseModelPicker(pane, width)) return { ok: true, model: requested };
        return {
          ok: false,
          reason: `the model did not change to ${want.label}`,
          screen: pane,
        };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Block until claude reports it is not mid-turn, or the budget runs out.
   * Returns the status it settled on, for the log.
   */
  private async waitForQuietPane(
    sessionId: string,
    maxMs: number
  ): Promise<string | null> {
    const deadline = Date.now() + maxMs;
    let status: string | null = null;
    for (;;) {
      status = claudeSessionStatus(sessionId);
      // null: no registry entry (an older claude, or a session it has not
      // written yet) — nothing to wait for, so do not.
      if (status === null || status !== "busy") return status;
      if (Date.now() >= deadline) {
        logger.info("typing into a busy pane anyway", { sessionId });
        return status;
      }
      await new Promise((r) => setTimeout(r, QUIET_POLL_MS));
    }
  }

  /**
   * What the transcript watcher needs to run autopilot for this session.
   *
   * Everything here is a capability the watcher deliberately does not import:
   * it decides WHEN to act from the transcript alone, and these decide what
   * acting means. `contextWindow` is the one piece it cannot observe — nothing
   * in the transcript states the model's window — so it is configured, and
   * being wrong about it only moves one advisory message.
   */
  private autopilotHooks(key: string): AutopilotHooks {
    return {
      read: () => loadAutopilot(key),
      update: (patch: Partial<AutopilotRecord>) => {
        updateAutopilot(key, patch);
      },
      stop: (reason: AutopilotStopReason, detail?: string) => {
        stopAutopilot(key, reason, detail);
      },
      notify: (text: string) => this.emit("notify", key, text),
      isAlive: () => liveTmuxSessions().has(`${TMUX_PREFIX}${key}`),
      restart: () => this.startSessionByKey(key),
      contextWindow: () => this.config.claude.contextWindow ?? 0,
      compactPercent: () => this.config.claude.autoCompactPercent ?? DEFAULT_COMPACT_PERCENT,
    };
  }

  /**
   * Bring back the sessions that were mid-long-task when cork stopped.
   *
   * Only the "should cork be watching this" flag is restored from disk; whether
   * the goal is still live is settled by the watcher's first pass over the
   * transcript, exactly as it would be for a task that ended while cork was up.
   * A goal met during the outage therefore closes out through the ordinary
   * path, with no startup special case to keep in step with it.
   *
   * Panes are gone by now (cork kills its tmux server on start), so this
   * respawns them; claude restores the goal from its own transcript on resume.
   */
  /**
   * Whether cork can type a command into this pane and have it run now.
   *
   * `busy` is the one state that has to be waited out: a command typed
   * mid-turn is queued behind it — measured at 53 seconds on a long answer —
   * so a start would land long after the user gave up on it. `waiting` is not
   * a wait at all but a different problem: a person has to answer something
   * first, and characters typed at it are keypresses in whatever is on screen.
   *
   * Everything else is free, INCLUDING `shell`. A background shell holds
   * claude's status but not its input: the turn is over and nothing queues.
   * Counting it as busy is how `/autopilot start` refused three times running
   * for a session whose model had finished twenty minutes earlier and was
   * sitting on a long build — and cork's own sendSlashCommand disagreed the
   * whole time, since it only ever waits out `busy`.
   *
   * A session with no registry entry (an older claude, or one that has not
   * written it yet) is free for the same reason: refusing on no evidence is
   * still refusing. So is one cork has no record of, which sendSlashCommand
   * then turns down with a reason that names the real problem.
   */
  sessionActivity(key: string): "free" | "busy" | "waiting" {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return "free";
    const status = claudeSessionStatus(meta.sessionId);
    if (status === "busy") return "busy";
    if (status === "waiting") return "waiting";
    return "free";
  }

  /**
   * Bring the turn in progress to a stop, so a command typed next runs at once
   * rather than queueing behind it. Presses nothing unless the model is
   * mid-turn or a dialog is waiting; see interruptTurn for why that matters.
   */
  async interruptPane(key: string): Promise<void> {
    const tmuxName = `${TMUX_PREFIX}${key}`;
    if (!liveTmuxSessions().has(tmuxName)) return;
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return;
    const presses = await interruptTurn({
      status: () => claudeSessionStatus(meta.sessionId),
      press: () => {
        try {
          execSync(corkTmux(`send-keys -t "${tmuxName}" Escape`), { stdio: "pipe" });
          return true;
        } catch {
          return false; // pane went away; nothing to interrupt
        }
      },
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
    });
    logger.info("interrupted the pane", { key, presses });
  }

  /**
   * Start an autopilot run's watcher and tell the model to begin, once the pane
   * is connected. False when the pane did not come up in time, or the session
   * is unknown — the record is already `running` either way, and the watcher
   * restarts a dead pane on its own.
   */
  async beginAutopilot(key: string, text: string): Promise<boolean> {
    this.watchAutopilot(key);
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    const ok = await this.ensureConnected(key, SESSION_START_WAIT_MS);
    if (!ok) return false;
    return this.dispatchSystemMessage(key, meta.chatId, text, "cork:autopilot", "cork-autopilot");
  }

  /**
   * A command the model sent through the channel MCP's `cork` tool.
   *
   * One tool, a string command, a whitelist here: the model gets a single
   * place to tell cork things, and cork decides which things it will hear.
   * The user's own commands (`/autopilot stop`, `/new`, …) are not on the list
   * — a model that could stop its own run would be grading itself.
   */
  async runModelCommand(key: string, command: string): Promise<{ ok: boolean; text: string }> {
    const name = command.trim().split(/\s+/).filter(Boolean).join(" ");
    logger.info("model command", { key, command: name.slice(0, 80) });
    if (name === "autopilot done") return this.evaluateAutopilot(key);
    return {
      ok: false,
      text: `Unknown command "${name.slice(0, 80)}". Commands: \`autopilot done\`.`,
    };
  }

  /**
   * The model says its autopilot goal is met: start the evaluator, and answer
   * now. The verdict is delivered later — into the session as a message, and
   * to the chat as a line — because an evaluation takes a minute or more and
   * the tool call should not sit open for it.
   *
   * One evaluation at a time per run. A second `autopilot done` while one is
   * going is refused rather than queued: the first verdict is about to arrive,
   * and it will say what to do next.
   */
  async evaluateAutopilot(key: string): Promise<{ ok: boolean; text: string }> {
    const rec = loadAutopilot(key);
    if (!isRunning(rec)) {
      return {
        ok: false,
        text: "Autopilot is not running in this session, so there is nothing to evaluate.",
      };
    }
    if (rec.evaluatingSince) {
      return {
        ok: false,
        text:
          `An evaluation is already running (since ${rec.evaluatingSince}) — if you ` +
          "called a moment ago, that call started it. Wait for its verdict; it " +
          "arrives as a message here.",
      };
    }
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return { ok: false, text: "Cork has no record of this session." };

    // Nothing is said in the chat: an evaluation is a step inside the run,
    // and the user hears about endings. `/ap status` shows "(evaluating)".
    const startedAt = new Date().toISOString();
    updateAutopilot(key, { evaluatingSince: startedAt });
    logger.info("evaluation started", { key });
    void this.finishEvaluation(key, meta, startedAt, rec.startedAt);
    return {
      ok: true,
      text:
        "Evaluation started; the verdict arrives as a message in this session, " +
        "usually within a few minutes. The evaluator reads GOAL.md, EVIDENCE.md, " +
        "the workspace and the transcript live, so leave EVIDENCE.md and the " +
        "workspace as they are until it answers.",
    };
  }

  /**
   * Run the evaluator to its verdict and act on it. Never throws.
   *
   * `runStartedAt` identifies the run this verdict is about: a run can be
   * stopped, re-drafted and started again inside the minutes an evaluation
   * takes, and a verdict about the old goal must not land on the new run's
   * record (or recreate a record `/new` has just deleted).
   */
  private async finishEvaluation(
    key: string,
    meta: SessionMeta,
    startedAt: string,
    runStartedAt: string | undefined
  ): Promise<void> {
    const verdict = await runEvaluator({
      workspace: meta.workspace,
      sessionDir: sessionDir(key),
      transcript: transcriptPath(meta.workspace, meta.sessionId),
      model: this.config.autopilot.evaluatorModel,
      PATH: this.panePath(),
      runStartedAt,
    });
    const evaluation: Evaluation = {
      at: startedAt,
      ok: verdict.ok,
      impossible: verdict.impossible,
      reason: verdict.reason,
      durationMs: verdict.durationMs,
      ...(verdict.costUsd !== undefined ? { costUsd: verdict.costUsd } : {}),
      ...(verdict.sessionId ? { sessionId: verdict.sessionId } : {}),
    };

    const rec = loadAutopilot(key);
    if (rec.state === "idle" || rec.startedAt !== runStartedAt) {
      // A different run, or none: the verdict is about a goal that is gone.
      logger.info("evaluation finished for a run that no longer exists", { key, ok: verdict.ok });
      return;
    }
    const evaluations = [...(rec.evaluations ?? []), evaluation];
    // The run ended while this was going — `/autopilot stop` — or a later
    // evaluation replaced this one. Keep the verdict on the record and change
    // nothing else.
    if (!isRunning(rec) || rec.evaluatingSince !== startedAt) {
      updateAutopilot(key, { evaluations });
      logger.info("evaluation finished after its run ended", { key, ok: verdict.ok });
      return;
    }
    updateAutopilot(key, {
      evaluations,
      evaluatingSince: undefined,
      // A verdict is a check of the goal: the hourly self-check counts from it.
      lastGoalCheckAt: new Date().toISOString(),
    });

    // Delivered now when the session is connected; otherwise once it is — a
    // pane can be mid-restart when a verdict lands, and a not-met verdict
    // that nobody hears costs another round against unchanged evidence.
    const tell = (text: string) => {
      if (this.dispatchSystemMessage(key, meta.chatId, text, "cork:evaluator", "cork-evaluator")) return;
      logger.info("verdict waits for the session to come back", { key });
      void this.ensureConnected(key, SESSION_START_WAIT_MS).then((ok) => {
        if (!ok || !this.dispatchSystemMessage(key, meta.chatId, text, "cork:evaluator", "cork-evaluator")) {
          logger.warn("verdict could not be delivered to the model", { key });
        }
      });
    };

    if (verdict.ok) {
      const ended = stopAutopilot(key, "met", verdict.reason);
      // One line to the chat; the evaluator's reasons are on the record
      // (`evaluations`) for anyone who needs to see what was checked. The
      // model is told too: it may have wrap-up to do (PROJECT.md, loose ends),
      // and the user may follow with ordinary requests in the same session.
      this.emit("notify", key, headline("completed", ended));
      tell(
        "Autopilot: the evaluator confirmed every condition in GOAL.md is met " +
          "and the run is over. Leave PROJECT.md current and finish any wrap-up; " +
          "anything the user asks from here is ordinary conversation."
      );
      return;
    }
    if (verdict.impossible) {
      const ended = stopAutopilot(key, "impossible", verdict.reason);
      this.emit(
        "notify",
        key,
        `${headline("stopped (impossible)", ended)}\n${firstLineOf(verdict.reason, 200)}`
      );
      tell(
        "Autopilot: the evaluator judged the goal impossible, and the run is over. " +
          `Its reasons:\n\n${verdict.reason}\n\n` +
          "Leave PROJECT.md current and stop working toward the goal; the user decides what happens next."
      );
      return;
    }
    // Not met is a round, not an ending. However many rounds a run takes,
    // the chat hears the result; the rounds are on the record.
    logger.info("evaluation: not met", { key, round: evaluations.length });
    tell(
      "Autopilot: the evaluator says the goal is NOT met yet. Its reasons:\n\n" +
        `${verdict.reason}\n\n` +
        "Address them, update EVIDENCE.md, and call the cork tool with `autopilot done` " +
        "again when you believe every condition is met."
    );
  }

  /**
   * Make sure the watcher for this session is live, for a task that has just
   * been started. A connected session already has one; this covers the case
   * where it does not yet.
   */
  watchAutopilot(key: string): void {
    if (this.sessions.get(key)?.transcriptWatcher) return;
    this.startSessionByKey(key);
  }

  resumeAutopilots(): string[] {
    const resumed: string[] = [];
    for (const { key, meta } of listSessions()) {
      if (isLocal(meta)) continue;
      const rec = loadAutopilot(key);
      if (!isRunning(rec)) continue;
      // An evaluator that was running died with the daemon; its verdict is not
      // coming. Clear the flag so the next `autopilot done` is accepted and the
      // stall check nudges again, and ask for the call to be repeated once the
      // pane is back.
      if (rec.evaluatingSince) {
        updateAutopilot(key, { evaluatingSince: undefined });
        logger.info("an evaluation was lost to the restart", { key });
        void this.ensureConnected(key, SESSION_START_WAIT_MS).then((ok) => {
          if (!ok) return;
          this.dispatchSystemMessage(
            key,
            meta.chatId,
            "Cork restarted while your goal was being evaluated, and that " +
              "evaluation was lost. Call the cork tool with `autopilot done` " +
              "again when you are ready.",
            "cork:autopilot",
            "cork-autopilot"
          );
        });
      }
      this.rememberId(key, meta);
      if (this.startSessionByKey(key)) resumed.push(key);
    }
    if (resumed.length > 0) {
      logger.info("resumed autopilot runs", { keys: resumed });
    }
    return resumed;
  }

  /**
   * After the daemon starts, bring back the chat sessions a restart cut off, and
   * ask each whether it has work to pick up: the ones `cork restart` recorded as
   * busy, and any that took part in the conversation in the last minute — work in
   * flight when the daemon was killed some other way, or a turn that had only
   * just ended. Autopilot runs are left to resumeAutopilots and their watcher.
   *
   * Nothing is posted to the chat; a session with nothing to do answers with an
   * empty reply. Returns the keys woken.
   */
  wakeInterrupted(now = Date.now()): string[] {
    const keys = new Set(takeRestartRecord(now));
    for (const { key, meta } of listSessions()) {
      const spoke = lastConversationAt(meta.workspace, meta.sessionId);
      if (spoke && now - spoke < RESTART_RECENT_WRITE_MS) keys.add(key);
    }
    const woken: string[] = [];
    for (const key of keys) {
      const meta = loadSession(key);
      if (!meta || isLocal(meta)) continue;
      if (isRunning(loadAutopilot(key))) continue;
      this.rememberId(key, meta);
      woken.push(key);
      void this.ensureConnected(key, SESSION_START_WAIT_MS).then((ok) => {
        if (ok) {
          this.dispatchSystemMessage(key, meta.chatId, RESTART_WAKE_TEXT, "cork:restart", "cork-restart");
        }
      });
    }
    if (woken.length > 0) logger.info("waking sessions a restart cut off", { keys: woken });
    return woken;
  }

  /**
   * After the daemon starts, bring back the local sessions someone left
   * running (keepAlive), however cork went down — `cork restart`, a crash,
   * the machine rebooting. Nothing else would: a local session has no chat
   * message to start it, and a Remote Control message goes to the claude
   * process, which is gone. Only the pane comes back; nothing is typed into it.
   *
   * One with no exchange in LOCAL_IDLE_STOP_MS is not brought back, and is no
   * longer marked: it has been forgotten, and the sweep would stop it anyway.
   * Returns the keys started.
   */
  restoreLocalSessions(now = Date.now()): string[] {
    const live = liveTmuxSessions();
    const started: string[] = [];
    for (const { key, meta } of listSessions()) {
      if (!isLocal(meta) || !meta.keepAlive) continue;
      if (live.has(`${TMUX_PREFIX}${key}`)) continue;
      const last = Math.max(
        lastConversationAt(meta.workspace, meta.sessionId),
        Date.parse(meta.lastActiveAt ?? "") || 0
      );
      if (now - last >= LOCAL_IDLE_STOP_MS) {
        delete meta.keepAlive;
        saveSession(key, meta);
        logger.info("not restoring a forgotten local session", {
          key,
          idleDays: Math.round((now - last) / 86_400_000),
        });
        continue;
      }
      this.rememberId(key, meta);
      if (this.startSessionByKey(key)) started.push(key);
    }
    if (started.length > 0) logger.info("restored local sessions", { keys: started });
    return started;
  }

  /**
   * Tear down every session belonging to a chat — the chat's own session and any
   * thread sessions under it. For when the chat itself is gone: disbanded, or the
   * bot removed from it. Nobody can reach those panes again, so leaving them
   * running holds a Claude process and a tmux pane per dead chat.
   *
   * Sweeps disk as well as memory. A session the daemon has not touched since
   * restart is not in `sessions`, but its tmux pane can still be alive (the tmux
   * server outlives the daemon) and its record would otherwise resurrect the
   * dead chat in `cork status`.
   *
   * Returns the keys destroyed.
   */
  destroyChatSessions(channel: string, chatId: string): string[] {
    // A session id says nothing about its chat, so membership is decided by the
    // meta — both for sessions this process holds and for records only on disk.
    const belongs = (meta: SessionMeta) =>
      (meta.channel ?? "lark") === channel && meta.chatId === chatId;

    const keys = new Set<string>();
    for (const [key, session] of this.sessions) {
      if (belongs(session.meta)) keys.add(key);
    }
    for (const { key, meta } of listSessions()) if (belongs(meta)) keys.add(key);

    for (const key of keys) {
      // Runs even for a disk-only key: the pane may have outlived the daemon.
      this.killTmux(key);
      const session = this.sessions.get(key);
      if (session?.startingTimer) clearTimeout(session.startingTimer);
      const meta = session?.meta ?? loadSession(key);
      if (meta) this.forgetId(meta);
      this.sessions.delete(key);
      deleteSession(key);
    }

    if (keys.size > 0) {
      logger.info("destroyed sessions for gone chat", {
        channel,
        chatId,
        keys: [...keys],
      });
    }
    return [...keys];
  }

  /**
   * Bring up the pane for a session that already has a record. A chat nobody
   * has spoken in since the daemon restarted has a record but no pane, and the
   * web view offers to start it directly rather than making the user go say
   * something in the chat. Resume applies as usual, so the model picks up its
   * own history rather than starting cold.
   *
   * These three (start/stop/forget) are keyed by session rather than by chat,
   * unlike `destroyChatSessions` — the web view lists a chat and each of its
   * threads separately and acts on exactly the one that was clicked.
   */
  /**
   * Make sure the session has a claude process that is ready to be typed into,
   * starting one if it has none. False when it did not come up in time.
   *
   * "Connected" rather than "the tmux session exists": a pane that is still
   * answering the trust prompt would take a typed command as an answer to it.
   */
  private async ensureConnected(key: string, timeoutMs: number): Promise<boolean> {
    if (this.sessions.get(key)?.state === "connected") return true;
    if (!this.startSessionByKey(key)) return false;
    logger.info("starting a session so it can be reached", { key });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SESSION_START_POLL_MS));
      if (this.sessions.get(key)?.state === "connected") return true;
    }
    logger.warn("session did not connect in time for a command", { key });
    return false;
  }

  /**
   * `byUser`: someone asked for this one — Start in cork web. For a local
   * session that marks it as meant to be up, so the daemon brings it back on
   * its next start (see restoreLocalSessions).
   */
  /**
   * Whether cork's notices for the owner (dialogs, errors, autopilot, see
   * SessionMeta.ownerNotices) go to this session's chat. Only when its chat's
   * record says `ownerNotices: true`: a chat the bot was merely added to may
   * be a large public one, and a notice there exposes what the session is
   * doing to everyone in it. A thread follows its chat. A linked chat is never
   * told — it has no Claude of its own, and its target's notices belong to the
   * target's chat.
   */
  announcesToOwner(meta: SessionMeta): boolean {
    const chatKey = meta.threadId
      ? this.keyFor(meta.channel ?? "lark", meta.chatId)
      : undefined;
    const chat = chatKey ? this.sessions.get(chatKey)?.meta ?? loadSession(chatKey) : meta;
    return !meta.linkTo && !chat?.linkTo && chat?.ownerNotices === true;
  }

  /** announcesToOwner for a chat (or thread) by id; false for one cork has no record of. */
  ownerNoticesIn(channel: string, chatId: string, threadId?: string): boolean {
    const key = this.keyFor(channel, chatId, threadId) ?? this.keyFor(channel, chatId);
    const meta = key ? this.sessions.get(key)?.meta ?? loadSession(key) : null;
    return meta ? this.announcesToOwner(meta) : false;
  }

  startSessionByKey(key: string, opts: { byUser?: boolean } = {}): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    // A linked chat's record has no Claude of its own to start.
    if (meta.linkTo) return false;
    if (opts.byUser && isLocal(meta)) {
      meta.keepAlive = true;
      meta.lastActiveAt = new Date().toISOString();
      saveSession(key, meta);
    }
    this.prepareSession({
      channel: meta.channel ?? "lark",
      chatId: meta.chatId,
      threadId: meta.threadId,
      workspace: meta.workspace,
    });
    return true;
  }

  /**
   * Kill a session's pane but keep its record, so starting it again resumes the
   * same Claude session. Queued messages are dropped rather than held: they were
   * addressed to a pane that no longer exists, and delivering them whenever it
   * next comes up would replay them out of context.
   */
  stopSessionByKey(key: string): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    // Stopped on purpose, so not to be brought back on the daemon's next start.
    if (isLocal(meta) && meta.keepAlive) {
      delete meta.keepAlive;
      saveSession(key, meta);
    }
    this.killTmux(key);
    const session = this.sessions.get(key);
    if (session) {
      if (session.startingTimer) clearTimeout(session.startingTimer);
      session.startingTimer = undefined;
      session.state = "inactive";
      session.messageQueue = [];
      session.channelRegistered = false;
      session.dialogDismissed = false;
    }
    logger.info("stopped session", { key });
    return true;
  }

  /**
   * Start the sweep that stops panes nobody has used in `idleStopHours`.
   *
   * Silent by design: nothing is posted to the chat. The next message resumes
   * the conversation on its own, so a notice would be one more line in every
   * quiet chat announcing something nobody needs to act on. The log has it.
   */
  startIdleStop(): void {
    const limit = idleLimitMs(this.config.claude.idleStopHours);
    if (limit === null) {
      logger.info("idle stop is off");
      return;
    }
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      try {
        this.stopIdleSessions(Date.now(), limit);
      } catch (err) {
        logger.warn("idle sweep failed", { err: (err as Error).message });
      }
    }, IDLE_STOP_CHECK_MS);
    // A sweep is never a reason to keep the process alive.
    this.idleTimer.unref?.();
    logger.info("idle stop is on", { hours: this.config.claude.idleStopHours });
  }

  /**
   * One pass over every live pane: stop the ones idleVerdict says have been
   * left alone. A chat session after `limitMs`: stopping one is harmless
   * because the next message brings it back with `claude -r`. A local session
   * only after LOCAL_IDLE_STOP_MS: it has no such way back — it is driven from
   * the browser or over Remote Control, whose messages go to the claude
   * process itself, so once that is gone it vanishes from claude.ai.
   *
   * A local session counts from its last exchange or from `lastActiveAt` —
   * moved when someone starts it on purpose — not from when its pane came up:
   * the daemon brings local panes back on every start, and that must not
   * restart the week.
   *
   * Returns the keys it stopped, for the log and the tests.
   */
  stopIdleSessions(now: number, limitMs: number): string[] {
    const stopped: string[] = [];
    for (const tmuxName of liveTmuxSessions()) {
      if (!tmuxName.startsWith(TMUX_PREFIX)) continue;
      const key = tmuxName.slice(TMUX_PREFIX.length);
      const session = this.sessions.get(key);
      // Coming up right now: its channel has not even registered yet.
      if (session?.state === "starting") continue;
      const meta = session?.meta ?? loadSession(key);
      if (!meta) continue;
      const local = isLocal(meta);
      const limit = local ? LOCAL_IDLE_STOP_MS : limitMs;

      const facts: IdleFacts = {
        status: claudeSessionStatus(meta.sessionId),
        autopilot: isRunning(loadAutopilot(key)),
        lastInteractionAt: Math.max(
          lastConversationAt(meta.workspace, meta.sessionId),
          Date.parse(meta.lastActiveAt ?? "") || 0,
          local ? 0 : this.paneCreatedAt(tmuxName) ?? 0
        ),
        clientActivityAt: this.clientActivity(tmuxName),
      };
      const verdict = idleVerdict(facts, now, limit);
      if (!verdict.stop) {
        // Quiet past the limit yet kept: say why, or a pane that outlives the
        // limit by days leaves nothing to tell which check held it. Only for
        // the first half hour past it — a few sweeps' worth, with room for one
        // running late — so a pane held for days does not log every sweep.
        const over = now - facts.lastInteractionAt - limit;
        if (over >= 0 && over < 30 * 60_000) {
          logger.info("kept an idle session", {
            key,
            why: verdict.why,
            idleMin: Math.round((now - facts.lastInteractionAt) / 60_000),
          });
        }
        continue;
      }

      this.stopSessionByKey(key);
      stopped.push(key);
      logger.info("stopped an idle session", {
        key,
        idleMin: Math.round((now - facts.lastInteractionAt) / 60_000),
      });
    }
    return stopped;
  }

  /** When tmux created this pane's session, or null when it is gone. */
  private paneCreatedAt(tmuxName: string): number | null {
    try {
      const out = execSync(
        corkTmux(`display-message -p -t "${tmuxName}" '#{session_created}'`),
        { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
      ).trim();
      const s = Number(out);
      return Number.isFinite(s) && s > 0 ? s * 1000 : null; // tmux reports seconds
    } catch {
      return null;
    }
  }

  /**
   * Drop a session entirely: kill the pane and forget cork's record of it. The
   * chat is left alone, and so is Claude's own session file — that transcript is
   * Claude's, not cork's, and stays on disk where `claude -r` can still reach
   * it. Only cork stops tracking the pairing.
   */
  forgetSessionByKey(key: string): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    this.killTmux(key);
    const session = this.sessions.get(key);
    if (session?.startingTimer) clearTimeout(session.startingTimer);
    this.forgetId(meta);
    this.sessions.delete(key);
    deleteSession(key);
    logger.info("forgot session", { key });
    return true;
  }

  /**
   * Create a session that belongs to no chat and start its pane.
   *
   * The point is the browser view: a Claude Code session you can open, drive
   * and tear down there without inventing a Lark group to hang it on. It is an
   * ordinary session in every other respect — same key shape, same store file,
   * same tmux name — so the list, the terminal bridge and start/stop/delete all
   * work on it with no special case. What it lacks is the chat wiring: no
   * channel MCP, no Stop hook, nothing to reply to. See buildClaudeArgs.
   */
  createLocalSession(opts: { name?: string; workspace?: string }): {
    key: string;
    meta: SessionMeta;
  } {
    // A random chat id keeps the shape identical to a chat session's — it just
    // names nothing on the other side. Uniqueness is the id's job now, so this
    // no longer needs to redraw on a clash.
    const chatId = uuidv4().slice(0, 8);
    const key = newSessionId();
    const workspace = resolveWorkspacePath(
      opts.workspace?.trim() || this.config.defaultWorkspace
    );
    const meta: SessionMeta = {
      sessionId: uuidv4(),
      channel: LOCAL_CHANNEL,
      chatId,
      chatType: "p2p",
      chatName: opts.name?.trim() || path.basename(workspace),
      workspace,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastMessagePreview: "",
      claudeSessionStarted: false,
      mentionRequired: false,
      keepAlive: true,
      ...(opts.name?.trim() ? { named: true } : {}),
    };
    saveSession(key, meta);
    this.rememberId(key, meta);

    const session: ActiveSession = {
      key,
      meta,
      state: "inactive",
      messageQueue: [],
      channelRegistered: false,
      dialogDismissed: false,
      pendingReactions: [],
    };
    this.sessions.set(key, session);
    this.startSession(session);
    logger.info("created local session", { key, workspace });
    return { key, meta };
  }

  /** How long a session title may be, matching Lark's own limit on a group name. */
  static readonly MAX_NAME = 60;

  /**
   * Retitle a local session.
   *
   * Local only, and enforced here rather than by hiding a button: a chat
   * session's title is overwritten from the platform on every message it
   * receives (see dispatch), so a rename would survive until the next one and
   * then silently revert. Offering it at all would be a lie.
   *
   * Returns false for an unknown key, a chat session, or a name that is empty
   * once stripped — the caller turns that into a status code.
   */
  renameSessionByKey(key: string, name: string): boolean {
    // Control characters would land in a tmux status line and a chat title.
    const clean = name
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .trim()
      .slice(0, SessionManager.MAX_NAME);
    if (!clean) return false;

    const session = this.sessions.get(key);
    const meta = session?.meta ?? loadSession(key);
    if (!meta || !isLocal(meta)) return false;

    meta.chatName = clean;
    meta.named = true;
    saveSession(key, meta);
    logger.info("renamed session", { key, name: clean });
    return true;
  }

  createNewSession(
    channel: string,
    chatId: string,
    threadId?: string,
    workspace?: string
  ): SessionMeta {
    // Reuse the id when this chat already has a session: /new means "start the
    // conversation over", not "become a different session". deleteSession below
    // still wipes the directory, so nothing from the old one survives.
    const key = this.keyForOrNew(channel, chatId, threadId);
    const ws = workspace
      ? resolveWorkspacePath(workspace)
      : resolveWorkspacePath(this.config.defaultWorkspace);

    // Kill existing tmux session
    const existing = this.sessions.get(key);
    // What the chat is does not change when its conversation is reset. Taken
    // from memory when the session is live, else from disk: a group reset
    // with `/new` used to come back as a P2P chat named after its own id.
    const previous = existing?.meta ?? loadSession(key);
    if (existing) {
      this.killTmux(key);
      if (existing.startingTimer) clearTimeout(existing.startingTimer);
    }
    this.sessions.delete(key);
    // The chat carries on existing, so what it has already finished carries on
    // too: `/new` restarts the conversation, it does not undo the work. Only
    // forgetting a session or losing the chat takes the archive with it.
    //
    // That includes an autopilot run, which is otherwise filed only when the
    // next goal is drafted — so one that finished, or was still going, would
    // be deleted below with everything else. File it first.
    archiveBeforeReset(key);
    deleteSession(key, { keepArchive: true });

    const meta: SessionMeta = {
      sessionId: uuidv4(),
      channel,
      chatId,
      threadId,
      chatType: previous?.chatType ?? "p2p",
      chatName: previous?.chatName ?? chatId,
      workspace: ws,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastMessagePreview: "",
      claudeSessionStarted: false,
      mentionRequired: this.initialMentionRequired(channel, chatId, threadId),
      // Who may talk here is about the chat, not the conversation.
      ...(previous?.allows?.length ? { allows: previous.allows } : {}),
      ...(previous?.ownerNotices !== undefined ? { ownerNotices: previous.ownerNotices } : {}),
    };

    saveSession(key, meta);
    return meta;
  }

  /**
   * Warm a session ahead of the first user message: create or reuse its meta and
   * start Claude Code now, so that by the time the user speaks the pane is
   * already connected and the message is answered without the startup wait.
   *
   * Used by the new-chat flow — cork creates the group, greets the owner, then
   * prepares the session in the background. Idempotent: if the session is
   * already starting or connected it only reconciles `mentionRequired` and
   * returns, never spawning a second pane. Safe against the race with a user
   * message that arrives first — both run on the one event loop and share the
   * sessions map, so whichever gets there first starts it and the other reuses
   * it (see dispatch).
   */
  prepareSession(opts: {
    channel: string;
    chatId: string;
    threadId?: string;
    workspace?: string;
    mentionRequired?: boolean;
    ownerNotices?: boolean;
    chatName?: string;
  }): void {
    const { channel, chatId, threadId } = opts;
    const key = this.keyForOrNew(channel, chatId, threadId);
    if ((this.sessions.get(key)?.meta ?? loadSession(key))?.linkTo) {
      logger.warn("not preparing a linked chat's session", { key, chatId });
      return;
    }

    let session = this.sessions.get(key);
    if (!session) {
      const meta: SessionMeta = loadSession(key) || {
        sessionId: uuidv4(),
        channel,
        chatId,
        threadId,
        chatType: "group",
        chatName: chatId,
        workspace: resolveWorkspacePath(
          opts.workspace || this.config.defaultWorkspace
        ),
        createdAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
        lastMessagePreview: "",
        claudeSessionStarted: false,
        mentionRequired: this.initialMentionRequired(channel, chatId, threadId),
        ...(threadId ? {} : { ownerNotices: false }),
      };
      session = {
        key,
        meta,
        state: "inactive",
        messageQueue: [],
        channelRegistered: false,
        dialogDismissed: false,
        pendingReactions: [],
      };
      this.sessions.set(key, session);
    }

    if (opts.chatName) session.meta.chatName = opts.chatName;

    // An explicit choice from the caller also applies if an inbound message
    // created the session before the warm-up arrived.
    if (opts.mentionRequired !== undefined) {
      session.meta.mentionRequired = opts.mentionRequired;
    }
    // Read live, a running pane included: the dialog watcher asks on every poll.
    if (opts.ownerNotices !== undefined) {
      session.meta.ownerNotices = opts.ownerNotices;
    }
    saveSession(key, session.meta);

    // Already warm (or warming): do not spawn a second pane.
    if (session.state !== "inactive") return;

    // Warm with an empty queue — when Claude connects nothing is pending, so it
    // just waits for the user's first message.
    this.startSession(session);
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    // Stop each session's watcher (timer + fs handle) — their panes are torn
    // down wholesale by the single kill-server below, so we don't need a
    // per-session kill-session here.
    for (const [, session] of this.sessions) {
      if (session.startingTimer) clearTimeout(session.startingTimer);
      if (session.transcriptWatcher) {
        session.transcriptWatcher.stop();
        session.transcriptWatcher = undefined;
      }
    }
    this.sessions.clear();
    // One kill-server closes every cork pane AND the (exit-empty off) server
    // process itself, leaving nothing behind on the cork socket.
    killCorkTmuxServer();
  }

  // --- Private ---

  /**
   * Decide whether to `claude -r` (resume) or start fresh. Claude Code deletes
   * transcripts idle past cleanupPeriodDays (default 30), so a session cork
   * last touched weeks ago may have had its transcript reaped. `claude -r
   * <gone-id>` then hangs instead of erroring, and the session times out on
   * every message with no way to recover itself. When the transcript is
   * missing, start fresh under the same id instead: `--session-id` accepts an
   * id whose transcript does not exist (measured), and it is only an existing
   * transcript that makes it "already in use". Claude Code writes the file
   * only on the first message, so a missing one is news only when a message
   * was delivered (`claudeSessionStarted`): a chat warmed and never spoken in
   * has nothing to lose. A local session is never told — it has no chat.
   *
   * Returns true to resume, false to start a new session. Exists as its own
   * method so the decision can be unit-tested without spawning tmux.
   */
  resolveResume(key: string, meta: SessionMeta): boolean {
    if (fs.existsSync(transcriptPath(meta.workspace, meta.sessionId))) return true;
    if (!meta.claudeSessionStarted) return false;

    logger.warn("resume transcript missing — starting fresh under the same id", {
      key,
      sessionId: meta.sessionId,
    });
    if (!isLocal(meta)) {
      this.emit(
        "error",
        key,
        "The Claude Code session was cleaned up (idle over 30 days by default) — continuing in a new one."
      );
    }
    return false;
  }

  /**
   * Assemble claude's argv for a session. Exists as its own method — like
   * resolveResume — so the flags can be unit-tested without spawning tmux;
   * --add-dir in particular is the only thing making cork's injected skill
   * visible to the launched process, and a silent regression there would cost
   * the whole new-chat flow with no other symptom.
   */
  buildClaudeArgs(meta: SessionMeta, resume: boolean, key?: string): string[] {
    const claudeArgs = resume
      ? ["-r", meta.sessionId]
      : ["--session-id", meta.sessionId];

    // Named once, when the claude session is new: it is the title Remote
    // Control shows. A resume leaves it alone, so a rename made in the app
    // is not put back on every restart.
    const name = claudeName(meta);
    if (!resume && name) claudeArgs.push("--name", shellQuoted(name));

    // `permissionMode` governs how a prompt reaches a chat, which a local
    // session has none of; its prompts surface in the pane instead. They are
    // created deliberately, one at a time, on the user's own machine — so they
    // skip, the way someone opening a terminal here would have typed it.
    if (isLocal(meta) || this.config.claude.permissionMode === "bypassPermissions") {
      claudeArgs.push("--dangerously-skip-permissions");
    }

    if (this.config.claude.extraArgs.length > 0) {
      claudeArgs.push(...this.config.claude.extraArgs);
    }

    // Everything below exists to wire a session to its chat, so for a local one
    // it is not merely unnecessary but wrong: the channel MCP would register a
    // session nobody can reply to, and the Stop hook would block every turn
    // demanding a channel reply that cannot happen.
    if (isLocal(meta)) return claudeArgs;

    claudeArgs.push("--mcp-config", this.mcpConfigPath);
    claudeArgs.push("--settings", this.settingsPath);
    // Load cork's skills (new-chat, …) without touching ~/.claude or the
    // workspace: claude scans <agentDir>/.claude/skills for an --add-dir dir.
    claudeArgs.push("--add-dir", paths.agentDir);
    // The session's own directory, so the model can read and write the files
    // cork keeps there for it (GOAL.md, PROJECT.md, AUTOPILOT.json). Without
    // this they sit outside every dir claude is allowed to touch.
    if (key) claudeArgs.push("--add-dir", sessionDir(key));
    claudeArgs.push(
      "--dangerously-load-development-channels",
      "server:cork-channel"
    );

    return claudeArgs;
  }

  /**
   * `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=<pct>` for the pane, or "" when the config
   * asks for nothing usable.
   *
   * Claude Code reads it as an integer percentage in (0, 100] and compacts at
   * `min(floor(window * pct/100), window - 13000)`. Anything outside that range
   * is ignored by claude, so cork drops it here rather than putting a value in
   * the environment that silently does nothing.
   *
   * Its own name for this internally is `testPctOverride` and it is not in the
   * public docs, so treat it as best-effort: if a future claude stops honouring
   * it, sessions fall back to compacting at `window - 13000` and keep working.
   */
  /**
   * CORK_BOT_NAME / CORK_BOT_OPEN_ID for the channel MCP, followed by
   * CORK_OWNER_NAME / CORK_OWNER_OPEN_ID when a primary owner is configured —
   * or nothing at all while the bot's own identity is unknown.
   *
   * The owner's name is left out on its own when nothing has resolved it yet,
   * rather than passed empty: the MCP server writes the sentence from whatever
   * reaches it, and an id alone still says who to ask.
   */
  private identityEnv(channel: string): string {
    const me = this.identify?.(channel);
    if (!me?.openId || !me.name) return "";
    let env = `CORK_BOT_NAME=${shellQuoted(me.name)} CORK_BOT_OPEN_ID=${shellQuoted(me.openId)} `;
    if (me.owner?.openId) {
      if (me.owner.name) env += `CORK_OWNER_NAME=${shellQuoted(me.owner.name)} `;
      env += `CORK_OWNER_OPEN_ID=${shellQuoted(me.owner.openId)} `;
    }
    return env;
  }

  private autoCompactEnv(): string {
    const pct = this.config.claude.autoCompactPercent;
    if (pct === undefined) return "";
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      logger.warn("ignoring out-of-range autoCompactPercent", { pct });
      return "";
    }
    return `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE='${Math.floor(pct)}' `;
  }

  /**
   * Put one Claude Code process in a fresh tmux session. The only part of
   * starting a session that touches the outside world, split out so the state
   * machine around it can be tested without a tmux server — the same reason
   * resolveResume and buildClaudeArgs are their own methods. Throws if tmux
   * refuses; the caller decides what that means for the session.
   */
  /**
   * The PATH a new pane starts claude with: the login shell's, read now, as a
   * new terminal tab would get it (see login-path.ts). Falls back to the
   * daemon's own — the unit's small PATH, which still holds claude — logged but
   * not announced: claude runs, and finds a missing tool itself when it needs
   * one.
   */
  panePath(): string {
    const resolved = resolveLoginPath();
    if (resolved) return resolved;
    logger.warn("could not read PATH from the login shell; starting claude with the daemon's", {
      PATH: process.env.PATH,
    });
    return process.env.PATH ?? "";
  }

  spawnPane(key: string, meta: SessionMeta, claudeArgs: string[]): void {
    const PATH = this.panePath();
    // Refuse rather than start a pane that can only time out: that failure
    // said nothing anywhere but the log, while the daemon looked healthy.
    if (!which("claude", PATH)) {
      throw new Error(
        "claude was not found on PATH — check that your shell rc still puts it " +
          "there, or run `cork stop && cork start` to refresh cork's own PATH"
      );
    }
    // CORK_SESSION_KEY is passed via env, inherited by Claude → MCP subprocess
    // A locale is part of the pane's contract with everything Claude Code shells
    // out to. launchd starts the daemon without one, the tmux server inherits
    // that, and a session's processes inherit the server's environment rather
    // than the environment of the client that created it — so without this the
    // pane runs with no LANG at all.
    //
    // What that costs is not obvious until it bites: macOS command line tools
    // fall back to the C encoding when the locale says nothing, and treat UTF-8
    // as single bytes. `printf 中文 | pbcopy` with no locale puts ‰∏≠Êñá on the
    // clipboard — each UTF-8 byte read as one Mac OS Roman character. It reads
    // back correctly through pbpaste, which makes the same mistake in reverse,
    // so the corruption only shows up once the text is pasted somewhere else.
    const locale = process.env.LANG || process.env.LC_ALL || "en_US.UTF-8";
    // CORK_CHANNEL_NAME is passed explicitly because the session key no longer
    // carries the channel: the channel MCP used to read it off the key prefix
    // and tell the model which platform it is replying to.
    const claudeCmd =
      `PATH=${shellQuoted(PATH)} ` +
      `LANG='${locale}' LC_CTYPE='${locale}' ` +
      `CORK_SESSION_KEY='${key}' ` +
      `CORK_CHANNEL_NAME='${meta.channel ?? "lark"}' ` +
      this.identityEnv(meta.channel ?? "lark") +
      this.autoCompactEnv() +
      `claude ${claudeArgs.join(" ")}`;

    // Ensure cork's dedicated tmux server is up (with exit-empty off, clean
    // process line) before the new-session, so the session never forks the
    // server itself and inherit a dirty argv. It is also where ~/.cork/env is
    // injected: the pane is forked by the server, so nothing put on this
    // client's env would reach claude.
    ensureCorkTmuxServer();

    execSync(
      corkTmux(
        `new-session -d -s "${TMUX_PREFIX}${key}" -x 200 -y 50 ` +
          `"cd '${meta.workspace}' && ${claudeCmd}"`
      ),
      { stdio: "pipe" }
    );
  }

  private startSession(session: ActiveSession): void {
    const { key, meta } = session;

    // Ensure workspace exists
    fs.mkdirSync(meta.workspace, { recursive: true });
    // And the session's own dir: buildClaudeArgs passes it as --add-dir, and
    // claude refuses to launch when an --add-dir does not exist. Every path
    // that gets here has saved the session (which creates it) — this is the
    // belt to that braces, because the failure would be "no session ever
    // starts again".
    fs.mkdirSync(sessionDir(key), { recursive: true });

    // Resume the existing Claude session, or start a new one with the stored
    // UUID. resolveResume downgrades to "new" when the transcript was reaped.
    const resume = this.resolveResume(key, meta);
    const claudeArgs = this.buildClaudeArgs(meta, resume, key);

    // CORK_SESSION_KEY is passed via env, inherited by Claude → MCP subprocess
    // A locale is part of the pane's contract with everything Claude Code shells
    // out to. launchd starts the daemon without one, the tmux server inherits
    // that, and a session's processes inherit the server's environment rather
    // than the environment of the client that created it — so without this the
    // pane runs with no LANG at all.
    //
    // What that costs is not obvious until it bites: macOS command line tools
    // fall back to the C encoding when the locale says nothing, and treat UTF-8
    // as single bytes. `printf 中文 | pbcopy` with no locale puts ‰∏≠Êñá on the
    // clipboard — each UTF-8 byte read as one Mac OS Roman character. It reads
    // back correctly through pbpaste, which makes the same mistake in reverse,
    // so the corruption only shows up once the text is pasted somewhere else.
    const tmuxName = `${TMUX_PREFIX}${key}`;
    logger.info("starting tmux session", {
      key,
      tmuxName,
      workspace: meta.workspace,
      resume,
    });

    try {
      this.spawnPane(key, meta, claudeArgs);
    } catch (err) {
      logger.error("failed to start tmux session", { key, err });
      session.state = "inactive";
      session.messageQueue = [];
      this.emit("error", key, `Failed to start Claude Code: ${(err as Error).message}`);
      return;
    }

    // A local session is running the moment its pane is. Everything below waits
    // on signals a chat session produces and this one never will — and waiting
    // is not passive: the starting timeout would kill the pane after 30s, and
    // the dialog poller would type Enter into a prompt that has no dialog on it.
    if (isLocal(meta)) {
      session.state = "connected";
      return;
    }

    session.state = "starting";
    session.channelRegistered = false;
    session.dialogDismissed = false;

    // Start the transcript watcher for this session. fs.watchFile handles
    // the not-yet-existing transcript gracefully (claude code creates it
    // after the first row); watcher reads only rows written from now on.
    //
    // Stop any previous one FIRST. A pane that dies on its own does not go
    // through killTmux, so its watcher is still running when the session is
    // started again — and simply overwriting the field would leave it holding a
    // file watch and a timer forever. With an autopilot run that is not just a leak:
    // two watchers would nudge the same stalled session twice and race to
    // restart the same dead pane.
    session.transcriptWatcher?.stop();
    session.transcriptWatcher = new TranscriptWatcher({
      workspace: meta.workspace,
      sessionId: meta.sessionId,
      sessionKey: key,
      inject: (text, senderId) =>
        this.dispatchSystemMessage(key, meta.chatId, text, senderId),
      // Only a chat whose record says `ownerNotices: true` is told about
      // dialogs; elsewhere they are answered from cork web. Read on every
      // poll, so `cork session create --ownerNotices` applies to a pane
      // already running.
      dialog: {
        wanted: () => this.announcesToOwner(this.sessions.get(key)?.meta ?? meta),
        // Null while the session is still starting: cork answers claude's own
        // startup dialogs itself (trust, dev-channel, resume), and reporting
        // those would be telling the user about something already handled.
        read: () =>
          this.sessions.get(key)?.state === "connected"
            ? this.currentDialog(key)
            : null,
        driving: () => this.isDrivingDialog(key),
        clientActivity: () => this.clientActivity(`${TMUX_PREFIX}${key}`),
      },
      notify: (text: string, opts?: NotifyOptions) => this.emit("notify", key, text, opts),
      autopilot: this.autopilotHooks(key),
    });
    session.transcriptWatcher.start();

    session.startingTimer = setTimeout(() => {
      session.startingTimer = undefined;
      if (session.state === "starting") {
        logger.warn("session starting timeout", { key });
        session.state = "inactive";
        const queued = session.messageQueue.length;
        session.messageQueue = [];
        this.killTmux(key);
        this.emit(
          "error",
          key,
          `Claude Code failed to start within ${STARTING_TIMEOUT_MS / 1000}s (${queued} message(s) dropped)`
        );
      }
    }, STARTING_TIMEOUT_MS);
    this.pollAndDismissChannelDialog(session, tmuxName);
  }

  private onChannelRegistered(key: string): void {
    const session = this.sessions.get(key);
    if (!session) {
      logger.warn("channel registered for unknown session", { key });
      return;
    }
    session.channelRegistered = true;

    // A channel that registers while the session is inactive is reconnecting,
    // not starting: the tmux session and the claude process inside it are still
    // running, and only the MCP connection went away — `/mcp` → Reconnect does
    // exactly this, replacing the server subprocess under a live session.
    //
    // The gate below only ever promotes a session out of "starting", so without
    // this the session stays inactive forever with a perfectly good channel
    // attached. The next message then looks to the dispatcher like a session
    // that needs starting, and starting it fails — `duplicate session`, because
    // the tmux session it wants to create is already there — so every message
    // from then on is dropped with the chat none the wiser.
    if (session.state === "inactive") {
      logger.info("channel re-registered, session → connected", { key });
      this.completeConnection(key);
      return;
    }

    this.tryCompleteConnection(session);
  }

  /**
   * Complete connection only when both readiness gates are satisfied:
   * the dev-channel dialog has been dismissed AND the channel MCP has
   * registered over UDS. Either event may fire first.
   */
  private tryCompleteConnection(session: ActiveSession): void {
    if (session.state !== "starting") return;
    if (!session.channelRegistered || !session.dialogDismissed) {
      logger.debug("waiting for both gates", {
        key: session.key,
        channelRegistered: session.channelRegistered,
        dialogDismissed: session.dialogDismissed,
      });
      return;
    }
    this.completeConnection(session.key);
  }

  private completeConnection(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;

    if (session.startingTimer) {
      clearTimeout(session.startingTimer);
      session.startingTimer = undefined;
    }

    session.state = "connected";

    logger.info("session connected", { key, queuedMessages: session.messageQueue.length });

    // Flush queued messages
    for (const msg of session.messageQueue) {
      this.sendToChannel(session, msg);
    }
    session.messageQueue = [];
  }

  private onChannelDisconnected(key: string): void {
    const session = this.sessions.get(key);
    if (!session) return;

    logger.info("channel disconnected, session → inactive", { key });
    session.state = "inactive";
    if (session.startingTimer) {
      clearTimeout(session.startingTimer);
      session.startingTimer = undefined;
    }
  }

  private sendToChannel(session: ActiveSession, msg: QueuedMessage): void {
    if (!this.udsServer) {
      logger.error("UDS server not set");
      return;
    }

    const sent = this.udsServer.sendToChannel(session.key, {
      type: "message",
      content: msg.content,
      meta: msg.meta,
    });

    if (sent) {
      // From here Claude Code has a transcript to lose; see resolveResume.
      if (!session.meta.claudeSessionStarted) {
        session.meta.claudeSessionStarted = true;
        saveSession(session.key, session.meta);
      }
      logger.debug("sent message to channel", {
        key: session.key,
        contentLen: msg.content.length,
      });
    } else {
      logger.warn("failed to send to channel, marking disconnected", {
        key: session.key,
      });
      session.state = "inactive";
    }
  }

  /**
   * Watch the tmux pane for the dialogs claude shows before it is usable, and
   * answer them. Stops once no dialog is on screen, so stray keys never reach
   * the main prompt.
   *
   * Match startup prompts by their text, and confirm only Cork's own extra directories.
   */
  private pollAndDismissChannelDialog(
    session: ActiveSession,
    tmuxName: string
  ): void {
    const POLL_INTERVAL_MS = 500;
    const POLL_TIMEOUT_MS = 15_000;
    const POLL_START_DELAY_MS = 1000;

    const key = session.key;
    const watcher = session.transcriptWatcher;
    const addedDirectories = [paths.agentDir, sessionDir(key)];
    const bypassPermissions = this.config.claude.permissionMode === "bypassPermissions";
    const startedAt = Date.now();
    let dialogSeen = false;
    let unknownTicks = 0;
    let quietTicks = 0;

    const markDismissed = () => {
      if (session.dialogDismissed) return;
      session.dialogDismissed = true;
      this.tryCompleteConnection(session);
    };

    const send = (keys: string) => {
      try {
        execSync(corkTmux(`send-keys -t "${tmuxName}" ${keys}`), { stdio: "pipe" });
      } catch {
        // pane not ready yet; the next tick tries again
      }
    };

    const tick = () => {
      if (session.state !== "starting" || session.transcriptWatcher !== watcher) return;

      if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
        logger.warn("channel dialog poll timeout", { key, dialogSeen });
        markDismissed();
        return;
      }

      const pane = capturePaneSafe(tmuxName);
      const action = dialogAction(pane, addedDirectories, bypassPermissions);
      if (action) {
        dialogSeen = true;
        unknownTicks = 0;
        quietTicks = 0;
        logger.info("answering a startup dialog", { key, ...action });
        for (let i = 0; i < action.moves; i++) send("Down");
        send("Enter");
        setTimeout(tick, POLL_INTERVAL_MS);
        return;
      }

      // Anything else with a choice list on it is a question cork has no
      // answer for. Cork presses nothing — typing into one of these is how a
      // `/goal` once ended up inside a dialog — and stops gating startup on
      // it: the session is usable if the dialog turns out not to matter, and
      // if it does matter the user will notice by talking to it. It is only
      // logged; a chat message about a dialog nobody can see is noise.
      //
      // Both counters want two ticks in a row: claude redrawing one dialog
      // into the next flashes half-written screens either way.
      if (!looksLikeDialog(pane)) {
        unknownTicks = 0;
        quietTicks++;
      } else if (++unknownTicks >= 2) {
        logger.warn("startup dialog not recognised, leaving it alone", {
          key,
          dialogSeen,
        });
        markDismissed();
        return;
      }

      // Known dialogs come one after another, so keep looking after answering
      // one. Cork does not try to recognise the input interface itself: the
      // channel MCP registering over UDS is what says claude is up.
      if (dialogSeen && quietTicks >= 2) {
        markDismissed();
        return;
      }

      setTimeout(tick, POLL_INTERVAL_MS);
    };

    setTimeout(tick, POLL_START_DELAY_MS);
  }

  /**
   * Write ~/.cork/mcp-config.json. Resolves the bundled channel-mcp script
   * relative to this module's own location, so it works regardless of
   * where cork is installed and does not depend on PATH. Called once at
   * daemon startup so the config always reflects the running cork install.
   * Per-session identity (CORK_SESSION_KEY) is passed via env on the tmux
   * command line, not in this file.
   */
  writeMcpConfig(): void {
    const sockPath = process.env.CORK_SOCKET || paths.socketPath;
    const channelServerPath = path.join(
      __dirname,
      "../channel-mcp/server.js"
    );
    const mcpConfig = {
      mcpServers: {
        "cork-channel": {
          command: "node",
          args: [channelServerPath],
          env: {
            CORK_SOCKET: sockPath,
          },
        },
      },
    };
    fs.mkdirSync(paths.corkDir, { recursive: true });
    fs.writeFileSync(this.mcpConfigPath, JSON.stringify(mcpConfig, null, 2));
  }

  private get mcpConfigPath(): string {
    return `${paths.corkDir}/mcp-config.json`;
  }

  private get settingsPath(): string {
    return `${paths.corkDir}/claude-settings.json`;
  }

  /**
   * Write ~/.cork/claude-settings.json — passed to claude via `--settings`,
   * which merges it as an *additional* settings layer on top of the user's
   * own ~/.claude/settings.json and project settings (never replacing them).
   *
   * Two hooks are registered:
   *
   * - `Stop` — detects turns where the model answered without going through
   *   the cork-channel reply tool, and recovers them.
   * - `PreCompact` — adds what a summariser cannot know about an autopilot
   *   run (where GOAL.md and PROJECT.md are, and what must survive) to
   *   claude's own summarisation prompt. Silent for every other session.
   *
   * Both scripts are resolved relative to this module, so they work
   * regardless of install location. Called once at daemon startup, like
   * writeMcpConfig().
   */
  writeClaudeSettings(): void {
    const stopHook = path.join(__dirname, "../hooks/stop-hook.js");
    const preCompactHook = path.join(__dirname, "../hooks/pre-compact-hook.js");
    const settings = {
      hooks: {
        Stop: [
          {
            hooks: [{ type: "command", command: `node '${stopHook}'` }],
          },
        ],
        PreCompact: [
          {
            hooks: [{ type: "command", command: `node '${preCompactHook}'` }],
          },
        ],
      },
    };
    fs.mkdirSync(paths.corkDir, { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2));
  }

  private killTmux(key: string): void {
    // Tear down the watcher first — the underlying jsonl will stop being
    // written to as soon as claude code exits, but the poll is harmless
    // either way. Stop here so the timer + fs handle are released.
    const session = this.sessions.get(key);
    if (session?.transcriptWatcher) {
      session.transcriptWatcher.stop();
      session.transcriptWatcher = undefined;
    }

    const tmuxName = `${TMUX_PREFIX}${key}`;
    try {
      execSync(corkTmux(`kill-session -t "${tmuxName}"`), { stdio: "pipe" });
      logger.info("killed tmux session", { tmuxName });
    } catch {
      // Session may not exist
    }
  }
}
