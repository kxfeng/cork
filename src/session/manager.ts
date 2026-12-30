import type { HistoryItem } from "../agent/history.js";
import type { BackgroundTasks, TaskOutput } from "../agent/tasks.js";
import { v4 as uuidv4 } from "uuid";
import fs from "node:fs";
import path from "node:path";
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
import { transcriptPath, lastConversationAt, formatModelName, modelSeries } from "./transcript.js";
import { checkLink, checkUnlink, type LinkCheck, type LinkRecord } from "./links.js";
import type { CorkConfig } from "../config/schema.js";
import type { AllowsChange, IncomingMessage, MentionRef } from "../channels/types.js";
import { paths } from "../config/paths.js";
import { resolveLoginPath, which } from "../daemon/login-path.js";
import { loadCorkEnv } from "../config/env-file.js";
import { getLogger } from "../logger.js";
import { SessionWatcher, type AutopilotHooks, type NotifyOptions } from "./watcher.js";
import { IDLE_STOP_CHECK_MS, idleLimitMs, idleVerdict, LOCAL_IDLE_STOP_MS, type IdleFacts } from "./idle-stop.js";
import {
  loadAutopilot,
  updateAutopilot,
  stopAutopilot,
  isRunning,
  type AutopilotRecord,
  type AutopilotStopReason,
  type Evaluation,
  headline,
} from "./autopilot.js";
import { runEvaluator } from "./evaluator.js";
import {
  AgentBackends,
  agentName,
  type AgentKind,
  type ConversationInfo,
  type AgentRequest,
  type AgentSession,
  ConversationInUseError,
  type ModelInfo,
  type PermissionMode,
  type PermissionModeInfo,
  type RequestAnswer,
  type StartOptions,
  shownModels,
} from "../agent/index.js";
import { CORK_MCP_NAME } from "../agent/claude.js";
import { channelInstructions } from "../channel-mcp/instructions.js";

/** A session with no chat behind it — see LOCAL_CHANNEL. */
function isLocal(meta: SessionMeta): boolean {
  return meta.channel === LOCAL_CHANNEL;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const logger = getLogger("session-manager");

/** How long an agent may take to start before the session is given up on. */
const STARTING_TIMEOUT_MS = 60_000;

/**
 * What the agent compacts at when the config says nothing; only decides when
 * one advisory message is sent.
 */
const DEFAULT_COMPACT_PERCENT = 75;

/** How long a command waits for a stopped session to come up. */
const SESSION_START_WAIT_MS = 45_000;
const SESSION_START_POLL_MS = 500;

/** How long `/compact` waits for the agent to report the compaction. */
const COMPACT_WAIT_MS = 10 * 60_000;

export interface ModelResult {
  ok: boolean;
  /** What to tell the user. */
  text: string;
}

/** The agent a session runs. A record from before agents were a choice is Claude's. */
export function sessionAgent(meta: SessionMeta): AgentKind {
  return meta.agent ?? "claude";
}

/** `<channel source="cork-channel" k="v" …>` around a message, as the model reads it. */
export function channelTag(content: string, meta: Record<string, string>): string {
  const attrs = Object.entries(meta)
    .map(([k, v]) => ` ${k}="${v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`)
    .join("");
  return `<channel source="${CORK_MCP_NAME}"${attrs}>\n${content}\n</channel>`;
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

/** The attributes of the `<channel>` tag the model reads a message in. */
export function channelMeta(
  message: IncomingMessage,
  chatName = message.chatName
): Record<string, string> {
  const threadId = message.sourceThreadId ?? message.threadId;
  return {
    chatId: message.chatId,
    // Which chat this is by name: a session can get messages from chats linked
    // to it, and the id alone does not say which one a person means.
    ...(chatName && chatName !== message.chatId ? { chatName } : {}),
    // Still visible when this thread is handled by a main or linked session.
    ...(threadId ? { threadId } : {}),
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
 * so the watcher wants a reply to it — hence the explicit empty reply for the
 * common case of nothing to carry on with.
 */
/**
 * The agent's models, older ones of a series kept off the lists, and the one in
 * use among them even when the agent does not list it (a model newer than its
 * CLI, or one since withdrawn).
 */
async function modelsOf(agent: AgentSession): Promise<ModelInfo[]> {
  const listed = await agent.listModels();
  const series = listed.map((m) => modelSeries(m.model ?? m.id));
  const models = listed.map((m, i) => {
    const s = series[i];
    const older = s && series.some((n, j) =>
      n?.family === s.family && !listed[j].hidden && (n.major - s.major || n.minor - s.minor) > 0);
    return older ? { ...m, hidden: true } : m;
  });
  const id = agent.currentModel();
  if (!id || models.some((m) => m.current)) return models;
  return [...models, { id, label: formatModelName(id), current: true }];
}

/** The model each agent's evaluator runs on; absent means the agent's own default. */
const EVALUATOR_MODEL: Record<AgentKind, (c: CorkConfig) => string | undefined> = {
  claude: (c) => c.autopilot.evaluatorModel,
  codex: (c) => c.autopilot.codexEvaluatorModel,
};

export const RESTART_WAKE_TEXT =
  "cork just restarted. If you were in the middle of something for this chat, " +
  "check where it got to before redoing anything, and carry on, replying " +
  "through the reply tool as usual. If there is nothing to continue, call the " +
  "reply tool with empty text — nothing is sent to the chat.";

/** A session that spoke this recently when the daemon starts was cut off mid-work. */
export const RESTART_RECENT_WRITE_MS = 60_000;

export { lastConversationAt } from "./transcript.js";
/** How old a restart record may be and still count. */
export const RESTART_RECORD_MAX_AGE_MS = 2 * 60_000;

/**
 * Note the chat sessions that were mid-turn or waiting on a person as the
 * daemon stops, for the next daemon to wake (see wakeInterrupted).
 */
export function recordBusy(keys: string[], now = Date.now()): void {
  try {
    fs.writeFileSync(paths.wakeFile, JSON.stringify({ at: now, keys }), "utf-8");
  } catch (err) {
    logger.warn("could not record busy sessions", { err: (err as Error).message });
  }
}

/** The keys the last daemon recorded as it stopped, when recent enough; used once. */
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

type SessionState = "inactive" | "starting" | "connected";

interface QueuedMessage {
  chatId: string;
  content: string;
  meta: Record<string, string>;
  /** A real chat message, which is owed a reply. */
  fromChat?: boolean;
  /** Sent as typed, without the `<channel>` wrapper (the web view). */
  raw?: boolean;
}

interface PendingReaction {
  messageId: string;
  reactionId: string;
  /** The chat the message is in, when it is not the session's own — a
   * message from a linked chat. */
  chatId?: string;
}

/** How many delivered message ids a session remembers for reply routing. */
const INBOUND_MESSAGES_MAX = 500;

type InboundAddress = { chatId: string; threadRootId?: string };

interface ActiveSession {
  key: string;
  meta: SessionMeta;
  state: SessionState;
  messageQueue: QueuedMessage[];
  startingTimer?: ReturnType<typeof setTimeout>;
  pendingReactions: PendingReaction[];
  /** Most recent real inbound message id for this session, for threading replies. */
  lastInboundMessageId?: string;
  /** In-memory destinations of recently delivered messages, keyed by message ID. */
  inboundMessages?: Map<string, InboundAddress>;
  /** The running agent, once started. */
  agent?: AgentSession;
  /** Per-session supervisor; see watcher.ts. */
  watcher?: SessionWatcher;
  /** Bumped on every start and stop, so a start that finishes late knows it is stale. */
  generation: number;
  /** When the agent was last spoken to or finished a turn (ms). */
  activeAt?: number;
  /** When the agent last came up (ms). */
  startedAt?: number;
  /** The tool call the running turn is on, for live views; cleared by its next text or the turn's end. */
  doing?: string;
}

/** The first non-empty line of a text, capped — for a one-line chat notice. */
function firstLineOf(text: string, max: number): string {
  const line = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return [...line].length <= max ? line : `${[...line].slice(0, max).join("")}…`;
}

/**
 * Runs each session's agent (see src/agent) and routes messages to it.
 *
 * State per session: inactive → starting → connected; an agent that exits
 * takes it back to inactive, and the next message starts it again.
 *
 * Events:
 * - "notify" (key, text, opts?) — cork has something to tell the chat
 * - "error" (key, text) — something failed
 * - "request" (key, AgentRequest) — the agent is waiting on a person
 * - "requestAnswered" (key, AgentRequest, RequestAnswer) — someone answered it
 * - "requestResolved" (key, id) — a request is no longer pending
 */
export class SessionManager extends EventEmitter {
  private sessions = new Map<string, ActiveSession>();
  private backends: AgentBackends;
  /** The sweep that stops sessions left alone for too long — see startIdleStop. */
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

  constructor(
    private config: CorkConfig,
    backends?: AgentBackends
  ) {
    super();
    this.backends = backends ?? new AgentBackends(config, (name) => this.findBin(name));
  }

  /** The agent a new session runs unless told otherwise. */
  defaultAgent(): AgentKind {
    return this.config.agent?.default ?? "claude";
  }

  /**
   * The bot's name and open id on a channel, plus the primary owner it works
   * for; set by the daemon once channels are up. Read at every agent start, so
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

  getSession(
    channel: string,
    chatId: string,
    threadId?: string
  ): ActiveSession | undefined {
    const key = this.keyFor(channel, chatId, threadId);
    return key ? this.sessions.get(key) : undefined;
  }

  /**
   * A session by key, loaded from its record when this daemon has not touched
   * it yet — a reply can come from an agent that outlived a cork restart.
   */
  getSessionByKey(key: string): ActiveSession | undefined {
    const live = this.sessions.get(key);
    if (live) return live;
    const meta = loadSession(key);
    return meta ? this.sessionByKey(key, meta) : undefined;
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
   * Does not start the agent.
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
      agent: this.defaultAgent(),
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
      generation: 0,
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
    return this.sessions.get(key)?.inboundMessages?.get(messageId)?.chatId;
  }

  /** A forgotten message has no thread destination; never use another chat's root. */
  inboundThreadRoot(key: string, chatId: string, messageId: string): string | undefined {
    const address = this.sessions.get(key)?.inboundMessages?.get(messageId);
    return address?.chatId === chatId ? address.threadRootId : undefined;
  }

  private rememberInbound(session: ActiveSession, message: IncomingMessage): void {
    const { messageId, chatId, threadRootId } = message;
    const map = (session.inboundMessages ??= new Map());
    map.set(messageId, { chatId, threadRootId });
    if (map.size > INBOUND_MESSAGES_MAX) map.delete(map.keys().next().value!);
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
    // Whatever state memory says.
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
   * Dispatch a user message to the session's agent.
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
    if (message.threadId && message.threadRootId) {
      // Only a dedicated thread session owns a persistent reply destination.
      session.meta.threadRootId = message.threadRootId;
    }
    saveSession(key, session.meta);
    this.rememberInbound(session, message);

    const udsMsg: QueuedMessage = {
      chatId: message.chatId,
      content: message.text,
      meta: channelMeta(message, session.meta.chatName),
      fromChat: true,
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
    this.rememberInbound(target, message);

    this.deliver(target, {
      chatId: message.chatId,
      content: message.text,
      meta: channelMeta(message, own.meta.chatName),
      fromChat: true,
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
      generation: 0,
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
        this.sendToAgent(session, udsMsg);
        break;
    }
  }

  /**
   * Inject a synthetic message — a nudge or retry from the watcher, a verdict
   * from the evaluator — the way a real chat message reaches the agent, but
   * bypassing the meta updates and the queue.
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
    this.sendToAgent(session, udsMsg);
    return true;
  }

  // --- the agent ---

  /** The running agent of a session, if any. */
  agentOf(key: string): AgentSession | undefined {
    const s = this.sessions.get(key);
    return s?.state === "connected" ? s.agent : undefined;
  }

  /** Requests the agent is waiting on, oldest first. */
  pendingRequests(key: string): AgentRequest[] {
    return this.agentOf(key)?.pending() ?? [];
  }

  /** The request `/pick` answers: the oldest one waiting. */
  currentRequest(key: string): AgentRequest | null {
    return this.pendingRequests(key)[0] ?? null;
  }

  /**
   * Answer a request — from `/pick`, the web view, or anything else that can
   * build a RequestAnswer. False when it is no longer pending.
   */
  answerRequest(key: string, id: string, answer: RequestAnswer): boolean {
    const request = this.pendingRequests(key).find((r) => r.id === id);
    const ok = this.agentOf(key)?.answer(id, answer) ?? false;
    logger.info("request answered", { key, id, ok, cancel: "cancel" in answer });
    if (ok && request) this.emit("requestAnswered", key, request, answer);
    return ok;
  }

  /**
   * The session's model replied through cork's reply tool. Seen by the daemon
   * rather than read from the agent's tool events, so it holds for any agent.
   */
  noteReply(key: string): void {
    this.sessions.get(key)?.watcher?.replied();
  }

  /** Text typed by a person straight at the agent (the web view), not a chat message. */
  sendTyped(key: string, text: string): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta || meta.linkTo) return false;
    const session = this.sessionByKey(key, meta);
    this.deliver(session, { chatId: meta.chatId, content: text, meta: {}, raw: true });
    return true;
  }

  /** The model the session is on, as the agent named it; null when not known. */
  currentModel(key: string): string | null {
    return this.agentOf(key)?.currentModel() ?? null;
  }

  async listModels(key: string): Promise<{ ok: true; models: ModelInfo[] } | { ok: false; reason: string }> {
    // The agent says what it offers, so a stopped session is started — as a
    // message to it would. Switching model or effort then applies to it.
    if (!this.agentOf(key)) await this.ensureConnected(key, SESSION_START_WAIT_MS);
    const agent = this.agentOf(key);
    if (!agent) return { ok: false, reason: "the session could not be started" };
    try {
      return { ok: true, models: await modelsOf(agent) };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /**
   * Put this session on another model: by number off listModels, by id, or by
   * a name that matches exactly one model.
   */
  async switchModel(
    key: string,
    requested: string
  ): Promise<{ ok: true; model: string; already: boolean } | { ok: false; reason: string; models?: ModelInfo[] }> {
    const list = await this.listModels(key);
    if (!list.ok) return list;
    const want = requested.trim();
    const lower = want.toLowerCase();
    let pick: ModelInfo | undefined;
    if (/^\d+$/.test(want)) pick = shownModels(list.models)[Number(want) - 1];
    else {
      pick = list.models.find((m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower);
      if (!pick) {
        const hits = shownModels(list.models).filter(
          (m) => m.id.toLowerCase().includes(lower) || m.label.toLowerCase().includes(lower)
        );
        if (hits.length > 1) return { ok: false, reason: `"${want}" matches more than one model`, models: shownModels(list.models) };
        pick = hits[0];
      }
    }
    if (!pick) return { ok: false, reason: `no model "${want}"`, models: shownModels(list.models) };
    if (pick.current) return { ok: true, model: pick.label, already: true };
    try {
      await this.agentOf(key)!.setModel(pick.id);
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    logger.info("model switched", { key, model: pick.id });
    return { ok: true, model: pick.label, already: false };
  }

  /** The effort the session's next turn runs at, or null when not known. */
  async currentEffort(key: string): Promise<string | null> {
    return (await this.agentOf(key)?.currentEffort()) ?? null;
  }

  /**
   * Set the session's reasoning effort, when its model takes that level.
   * The model is the one in use now: switch first when changing both.
   */
  async setEffort(key: string, level: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const list = await this.listModels(key);
    if (!list.ok) return list;
    const model = list.models.find((m) => m.current);
    if (model?.efforts && !model.efforts.includes(level)) {
      return {
        ok: false,
        reason: model.efforts.length
          ? `${model.label} takes ${model.efforts.join(", ")}`
          : `${model.label} has no effort setting`,
      };
    }
    try {
      await this.agentOf(key)!.setEffort(level);
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    logger.info("effort set", { key, level });
    return { ok: true };
  }

  /**
   * What the web view's settings bar shows for a running session: the models
   * on offer and the one in use, the efforts that model takes and the one in
   * effect, and the permission modes. Null when the session is not running —
   * the bar does not start one.
   */
  async sessionSettings(key: string): Promise<{
    models: Array<{ id: string; label: string }>;
    model: string | null;
    efforts: string[];
    effort: string | null;
    permissionModes: PermissionModeInfo[];
    permissionMode: PermissionMode;
  } | null> {
    const agent = this.agentOf(key);
    if (!agent) return null;
    const models = await modelsOf(agent).catch(() => [] as ModelInfo[]);
    const current = models.find((m) => m.current);
    return {
      models: shownModels(models).map((m) => ({ id: m.id, label: formatModelName(m.model ?? m.id) })),
      model: current?.id ?? null,
      efforts: current?.efforts ?? [],
      effort: await agent.currentEffort().catch(() => null),
      permissionModes: agent.capabilities.permissionModes,
      permissionMode: agent.currentPermissionMode(),
    };
  }

  /** Put the running session in another permission mode, when its agent has it. */
  async setPermissionMode(key: string, mode: PermissionMode): Promise<{ ok: true } | { ok: false; reason: string }> {
    const agent = this.agentOf(key);
    if (!agent) return { ok: false, reason: "the session is not running" };
    if (!agent.capabilities.permissionModes.some((m) => m.mode === mode)) return { ok: false, reason: `${agentName(agent.kind)} has no ${mode} mode` };
    try {
      await agent.setPermissionMode(mode);
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    logger.info("permission mode set", { key, mode });
    return { ok: true };
  }

  /** Ask the agent to compact now. */
  async compactSession(key: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    const agent = this.agentOf(key);
    if (!agent) return { ok: false, reason: "the session is not running" };
    try {
      await agent.compact();
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  }

  /** The next compaction the agent reports, or null after COMPACT_WAIT_MS. */
  waitForCompact(
    key: string,
    timeoutMs = COMPACT_WAIT_MS
  ): Promise<{ preTokens?: number; postTokens?: number; durationMs: number } | null> {
    const agent = this.agentOf(key);
    if (!agent) return Promise.resolve(null);
    const started = Date.now();
    return new Promise((resolve) => {
      const done = (v: { preTokens?: number; postTokens?: number; durationMs: number } | null) => {
        clearTimeout(timer);
        agent.off("compacted", onCompacted);
        agent.off("exited", onExit);
        resolve(v);
      };
      const onCompacted = (info: { preTokens?: number; postTokens?: number }) =>
        done({ ...info, durationMs: Date.now() - started });
      const onExit = () => done(null);
      const timer = setTimeout(() => done(null), timeoutMs);
      agent.on("compacted", onCompacted);
      agent.once("exited", onExit);
    });
  }

  /**
   * End this session's agent; the record stays, so the next message resumes
   * the conversation. Refused while autopilot runs: it would bring it back.
   */
  async exitSession(key: string): Promise<"exited" | "not-running" | "autopilot"> {
    if (isRunning(loadAutopilot(key))) return "autopilot";
    const session = this.sessions.get(key);
    if (!session?.agent) return "not-running";
    await this.stopAgent(session);
    logger.info("session exited by command", { key });
    return "exited";
  }

  /**
   * Start this chat over in a new conversation, on the agent and workspace
   * given, else the ones it has. Nothing is carried over to the new agent; the
   * chat's own settings (who may talk, @-mention, notices, links) stay, and the
   * old conversation stays wherever its agent keeps it. The next message starts
   * the new one.
   */
  async resetSession(
    key: string,
    opts: { agent?: AgentKind; workspace?: string } = {}
  ): Promise<{ ok: true; meta: SessionMeta } | { ok: false; reason: "autopilot" | "no-session" }> {
    if (isRunning(loadAutopilot(key))) return { ok: false, reason: "autopilot" };
    const session = this.sessions.get(key);
    const meta = session?.meta ?? loadSession(key);
    if (!meta) return { ok: false, reason: "no-session" };
    if (session) await this.stopAgent(session);
    const before = { agent: sessionAgent(meta), workspace: meta.workspace, sessionId: meta.sessionId };
    meta.agent = opts.agent ?? before.agent;
    if (opts.workspace) meta.workspace = opts.workspace;
    meta.sessionId = uuidv4();
    meta.claudeSessionStarted = false;
    meta.lastActiveAt = new Date().toISOString();
    saveSession(key, meta);
    this.rememberId(key, meta);
    logger.info("session reset", { key, before, agent: meta.agent, workspace: meta.workspace, sessionId: meta.sessionId });
    return { ok: true, meta };
  }

  /** Like /reset with an explicit agent, but only switch an idle session. */
  private readonly switching = new Set<string>();

  async switchAgent(key: string, agent: AgentKind): Promise<string | undefined> {
    const session = this.getSessionByKey(key);
    if (!session || session.meta.linkTo) return "Session unavailable.";
    if (this.switching.has(key)) return "Already switching agents.";
    if (sessionAgent(session.meta) === agent) return "This agent is already selected.";
    if (session.state === "starting" || this.sessionActivity(key) !== "free" || session.messageQueue.length)
      return "Wait for the current turn to finish or stop the session first.";
    this.switching.add(key);
    try {
      const result = await this.resetSession(key, { agent });
      if (!result.ok) return result.reason === "autopilot" ? "Stop autopilot first." : "Session unavailable.";
      this.startSessionByKey(key, { byUser: true });
    } finally {
      this.switching.delete(key);
    }
  }

  /** Stop the turn in progress, if there is one. */
  async interrupt(key: string): Promise<void> {
    await this.agentOf(key)?.interrupt();
  }

  /** What the agent is doing: free, mid-turn, or waiting on a person. */
  /**
   * What a live view shows: whether the agent is up, what it is doing, and
   * for a running turn the tool call it is on.
   */
  liveActivity(key: string): { state: "off" | "starting" | "idle" | "busy" | "waiting"; doing?: string } {
    const s = this.sessions.get(key);
    if (!s || s.state === "inactive") return { state: "off" };
    if (s.state === "starting") return { state: "starting" };
    const a = this.sessionActivity(key);
    if (a === "free") return { state: "idle" };
    return { state: a, ...(a === "busy" && s.doing ? { doing: s.doing } : {}) };
  }

  /** The work running beside the session's turn; empty when its agent is not up. */
  backgroundTasks(key: string): BackgroundTasks {
    return this.agentOf(key)?.backgroundTasks() ?? { tasks: [] };
  }

  /** Have the agent bring them up to date; a change comes as an "activity" event. */
  async refreshTasks(key: string): Promise<void> {
    await this.agentOf(key)?.refreshTasks();
  }

  async taskOutput(key: string, id: string): Promise<TaskOutput | null> {
    return (await this.agentOf(key)?.taskOutput(id)) ?? null;
  }

  sessionActivity(key: string): "free" | "busy" | "waiting" {
    const agent = this.agentOf(key);
    if (!agent) return "free";
    if (agent.pending().length > 0) return "waiting";
    return agent.busy() ? "busy" : "free";
  }

  /** What the watcher needs to run autopilot for this session. */
  private autopilotHooks(key: string): AutopilotHooks {
    return {
      read: () => loadAutopilot(key),
      update: (patch: Partial<AutopilotRecord>) => {
        updateAutopilot(key, patch);
      },
      stop: (reason: AutopilotStopReason, detail?: string) => {
        stopAutopilot(key, reason, detail);
      },
      isAlive: () => {
        const s = this.sessions.get(key);
        return s?.state === "starting" || !!s?.agent?.alive();
      },
      restart: () => this.startSessionByKey(key),
      contextWindow: () => this.config.claude.contextWindow ?? 0,
      compactPercent: () => this.config.claude.autoCompactPercent ?? DEFAULT_COMPACT_PERCENT,
    };
  }


  /**
   * Start an autopilot run's watcher and tell the model to begin, once the agent
   * is connected. False when it did not come up in time, or the session is
   * unknown — the record is already `running` either way, and the watcher
   * restarts a dead agent on its own.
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
    const kind = sessionAgent(meta);
    const verdict = await runEvaluator(
      {
        workspace: meta.workspace,
        sessionDir: sessionDir(key),
        transcript: await this.transcriptOf(key, meta),
        model: EVALUATOR_MODEL[kind](this.config),
        PATH: this.panePath(),
        runStartedAt,
      },
      // The run's own agent judges it: the user may have only that account.
      this.backends.get(kind)
    );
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
    // session can be mid-restart when a verdict lands, and a not-met verdict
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
    if (this.sessions.get(key)?.watcher) return;
    this.startSessionByKey(key);
  }

  /**
   * What the session's agent says about its conversation: its log, when it
   * last moved, the context usage. The running agent's model and context
   * window win over the record's, which are from the last request.
   */
  async conversationInfo(key: string, meta: SessionMeta): Promise<ConversationInfo> {
    const [info, window] = await Promise.all([
      this.recordedConversation(key, meta),
      this.sessions.get(key)?.agent?.contextWindow(),
    ]);
    return window ? { ...info, usage: { ...info.usage, contextWindow: window } } : info;
  }

  /** conversationInfo without asking the running agent, for frequent reads. */
  private async recordedConversation(key: string, meta: SessionMeta): Promise<ConversationInfo> {
    const info = await this.backends
      .get(sessionAgent(meta))
      .conversationInfo(meta.sessionId, meta.workspace)
      .catch(() => ({}) as ConversationInfo);
    const agent = this.sessions.get(key)?.agent;
    const live = agent?.currentModel();
    return {
      ...info,
      ...(agent?.transcriptPath() ? { transcript: agent.transcriptPath()! } : {}),
      ...(live ? { usage: { ...info.usage, model: live } } : {}),
    };
  }

  /** The session's conversation log and how its agent reads a row of it. */
  async historyOf(key: string, meta: SessionMeta): Promise<{ file: string; parse: (row: Record<string, unknown>) => HistoryItem[] }> {
    const backend = this.backends.get(sessionAgent(meta));
    return { file: await this.transcriptOf(key, meta), parse: (row) => backend.historyItems(row) };
  }

  /** The agent's own log of this session's conversation; "" when not known. */
  async transcriptOf(key: string, meta: SessionMeta): Promise<string> {
    return (await this.recordedConversation(key, meta)).transcript ?? "";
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
      // session is back.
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
   * ask each whether it has work to pick up: the ones the last daemon recorded as
   * busy as it stopped, and any that took part in the conversation in the last minute — work in
   * flight when the daemon was killed some other way, or a turn that had only
   * just ended. Autopilot runs are left to resumeAutopilots and their watcher.
   *
   * Nothing is posted to the chat; a session with nothing to do answers with an
   * empty reply. Returns the keys woken.
   */
  async wakeInterrupted(now = Date.now()): Promise<string[]> {
    const keys = new Set(takeRestartRecord(now));
    // The fallback for a daemon that died without a shutdown: the agent's own
    // record of when each conversation last moved.
    await Promise.all(
      listSessions().map(async ({ key, meta }) => {
        if (keys.has(key) || isLocal(meta) || !meta.claudeSessionStarted) return;
        const info = await this.backends
          .get(sessionAgent(meta))
          .conversationInfo(meta.sessionId, meta.workspace)
          .catch(() => ({}) as { lastActivityAt?: number });
        if (info.lastActivityAt && now - info.lastActivityAt < RESTART_RECENT_WRITE_MS) keys.add(key);
      })
    );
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
   * message to start it, and a Remote Control message goes to the agent
   * process, which is gone. Only the agent comes back; nothing is sent to it.
   *
   * One with no exchange in LOCAL_IDLE_STOP_MS is not brought back, and is no
   * longer marked: it has been forgotten, and the sweep would stop it anyway.
   * Returns the keys started.
   */
  restoreLocalSessions(now = Date.now()): string[] {
    const started: string[] = [];
    for (const { key, meta } of listSessions()) {
      if (!isLocal(meta) || !meta.keepAlive) continue;
      if (this.sessions.get(key)?.state !== undefined && this.sessions.get(key)?.state !== "inactive") continue;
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
   * bot removed from it. Nobody can reach those sessions again, so leaving them
   * running holds an agent process per dead chat.
   *
   * Sweeps disk as well as memory: a record the daemon has not loaded would
   * otherwise resurrect the dead chat in `cork status`.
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
      const session = this.sessions.get(key);
      if (session) void this.stopAgent(session);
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
   * Bring up the agent for a session that already has a record. A chat nobody
   * has spoken in since the daemon restarted has a record but no agent, and the
   * web view offers to start it directly rather than making the user go say
   * something in the chat. Resume applies as usual, so the model picks up its
   * own history rather than starting cold.
   *
   * These three (start/stop/forget) are keyed by session rather than by chat,
   * unlike `destroyChatSessions` — the web view lists a chat and each of its
   * threads separately and acts on exactly the one that was clicked.
   */
  /**
   * Make sure the session's agent is running, starting it if need be. False
   * when it did not come up in time.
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
   * Stop a session's agent but keep its record, so starting it again resumes the
   * same conversation. Queued messages are dropped rather than held: they were
   * addressed to an agent that no longer exists, and delivering them whenever it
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
    const session = this.sessions.get(key);
    if (session) void this.stopAgent(session);
    logger.info("stopped session", { key });
    return true;
  }

  /**
   * Start the sweep that stops agents nobody has used in `idleStopHours`.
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
   * One pass over every running session: stop the ones idleVerdict says have
   * been left alone. A chat session after `limitMs`: the next message resumes
   * it. A local session only after LOCAL_IDLE_STOP_MS: it has no chat to bring
   * it back.
   *
   * Returns the keys it stopped, for the log and the tests.
   */
  stopIdleSessions(now: number, limitMs: number): string[] {
    const stopped: string[] = [];
    for (const [key, session] of this.sessions) {
      if (session.state !== "connected") continue;
      const meta = session.meta;
      const local = isLocal(meta);
      const limit = local ? LOCAL_IDLE_STOP_MS : limitMs;

      const facts: IdleFacts = {
        status: this.sessionActivity(key) === "free" ? "idle" : this.sessionActivity(key),
        autopilot: isRunning(loadAutopilot(key)),
        // A local session is brought back on every daemon start; that is not use.
        lastInteractionAt: Math.max(
          session.activeAt ?? 0,
          local ? 0 : session.startedAt ?? 0,
          Date.parse(meta.lastActiveAt ?? "") || 0
        ),
      };
      const verdict = idleVerdict(facts, now, limit);
      if (!verdict.stop) {
        // Quiet past the limit yet kept: say why, for the first half hour only.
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

  /**
   * Drop a session entirely: stop its agent and forget cork's record of it.
   * The chat is left alone, and so is the agent's own record of the
   * conversation. Only cork stops tracking the pairing.
   */
  forgetSessionByKey(key: string): boolean {
    const meta = this.sessions.get(key)?.meta ?? loadSession(key);
    if (!meta) return false;
    const session = this.sessions.get(key);
    if (session) void this.stopAgent(session);
    this.forgetId(meta);
    this.sessions.delete(key);
    deleteSession(key);
    logger.info("forgot session", { key });
    return true;
  }

  /**
   * Create a session that belongs to no chat and start its agent.
   *
   * The point is the browser view: a session you can open, drive and tear down
   * there without inventing a Lark group to hang it on. It is an ordinary
   * session in every other respect — same key shape, same store file — so the
   * list and start/stop/delete work on it with no special case. What it lacks
   * is the chat wiring: no cork MCP, nothing to reply to. See startOptions.
   */
  createLocalSession(opts: { name?: string; workspace?: string; agent?: AgentKind }): {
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
      agent: opts.agent ?? this.defaultAgent(),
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
      generation: 0,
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
    // Control characters would land in a chat title.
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


  /**
   * Warm a session ahead of the first user message: create or reuse its meta and
   * start the agent now, so that by the time the user speaks it is already
   * connected and the message is answered without the startup wait.
   *
   * Used by the new-chat flow — cork creates the group, greets the owner, then
   * prepares the session in the background. Idempotent: if the session is
   * already starting or connected it only reconciles `mentionRequired` and
   * returns, never starting a second agent. Safe against the race with a user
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
    /** The agent a session made here runs; an existing record keeps its own. */
    agent?: AgentKind;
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
        agent: opts.agent ?? this.defaultAgent(),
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
        generation: 0,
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
    // Read live: announcesToOwner checks it on every notice.
    if (opts.ownerNotices !== undefined) {
      session.meta.ownerNotices = opts.ownerNotices;
    }
    saveSession(key, session.meta);

    // Already warm (or warming): do not start a second agent.
    if (session.state !== "inactive") return;

    // Warm with an empty queue — when Claude connects nothing is pending, so it
    // just waits for the user's first message.
    this.startSession(session);
  }

  async shutdown(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
    // Sessions mid-turn or waiting on a person, for the next daemon to wake.
    const busy: string[] = [];
    for (const [key, session] of this.sessions) {
      const a = session.agent;
      if (a && !isLocal(session.meta) && (a.busy() || a.pending().length > 0)) busy.push(key);
    }
    recordBusy(busy);
    await Promise.all([...this.sessions.values()].map((s) => this.stopAgent(s)));
    this.sessions.clear();
    await this.backends.shutdown();
  }

  // --- Private ---

  /**
   * Whether to resume the agent's conversation or start a new one. The agent
   * may have deleted it (Claude Code reaps transcripts idle past
   * cleanupPeriodDays); then a new conversation starts, and the chat is told
   * when it had spoken in the old one.
   */
  resolveResume(
    key: string,
    meta: SessionMeta,
    canResume: (id: string, workspace: string, used: boolean) => boolean
  ): boolean {
    if (canResume(meta.sessionId, meta.workspace, meta.claudeSessionStarted)) return true;
    if (!meta.claudeSessionStarted) return false;
    logger.warn("conversation to resume is gone — starting a new one", { key, sessionId: meta.sessionId });
    if (!isLocal(meta)) {
      this.emit("error", key, "The previous conversation was cleaned up — continuing in a new one.");
    }
    return false;
  }

  /**
   * The PATH an agent starts with: the login shell's, read now, as a new
   * terminal would get it (see login-path.ts). Falls back to the daemon's own.
   */
  panePath(): string {
    const resolved = resolveLoginPath();
    if (resolved) return resolved;
    logger.warn("could not read PATH from the login shell; using the daemon's", { PATH: process.env.PATH });
    return process.env.PATH ?? "";
  }

  /** An executable on the session PATH; throws with what to do when it is missing. */
  private findBin(name: string): string {
    const found = which(name, this.panePath());
    if (!found) {
      throw new Error(
        `${name} was not found on PATH — check that your shell rc still puts it there, ` +
          "or run `cork stop && cork start` to refresh cork's own PATH"
      );
    }
    return found;
  }

  /** The environment an agent process starts with. */
  private agentEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      // The daemon may itself have been started from inside an agent or tmux.
      if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k === "TMUX" || k === "TMUX_PANE") continue;
      env[k] = v;
    }
    const locale = process.env.LANG || process.env.LC_ALL || "en_US.UTF-8";
    env.PATH = this.panePath();
    env.LANG = locale;
    env.LC_CTYPE = locale;
    const pct = this.config.claude.autoCompactPercent;
    if (pct !== undefined && Number.isFinite(pct) && pct > 0 && pct <= 100) {
      env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(Math.floor(pct));
    }
    Object.assign(env, loadCorkEnv());
    return env;
  }

  /** What an agent is started with for this session. */
  startOptions(key: string, meta: SessionMeta, resume: boolean, kind: AgentKind = sessionAgent(meta)): StartOptions {
    const channel = meta.channel ?? "lark";
    const local = isLocal(meta);
    const me = this.identify?.(channel);
    const identity = {
      channelName: channel,
      ...(me?.openId && me.name ? { botName: me.name, botOpenId: me.openId } : {}),
      ...(me?.openId && me.name && me.owner?.openId
        ? { ownerOpenId: me.owner.openId, ...(me.owner.name ? { ownerName: me.owner.name } : {}) }
        : {}),
    };
    const mcpEnv: Record<string, string> = {
      CORK_SOCKET: process.env.CORK_SOCKET || paths.socketPath,
      CORK_SESSION_KEY: key,
      CORK_CHANNEL_NAME: channel,
      ...(identity.botName ? { CORK_BOT_NAME: identity.botName, CORK_BOT_OPEN_ID: identity.botOpenId! } : {}),
      ...(identity.ownerOpenId ? { CORK_OWNER_OPEN_ID: identity.ownerOpenId } : {}),
      ...(identity.ownerName ? { CORK_OWNER_NAME: identity.ownerName } : {}),
    };
    const name = claudeName(meta);
    return {
      key,
      workspace: meta.workspace,
      ...(resume ? { resume: meta.sessionId } : { newId: meta.sessionId }),
      ...(name ? { name } : {}),
      permissionMode: this.permissionModeFor(kind, local),
      env: { ...this.agentEnv(), CORK_SESSION_KEY: key },
      // A local session has no chat, so no cork tools and no chat instructions.
      ...(local
        ? {}
        : {
            // Cork's skills, and the session's own files (GOAL.md, PROJECT.md…).
            addDirs: [paths.agentDir, sessionDir(key)],
            mcp: { command: process.execPath, args: [path.join(__dirname, "../channel-mcp/server.js")], env: mcpEnv },
            instructions: channelInstructions(identity),
            settingsPath: this.settingsPath,
          }),
    };
  }

  /**
   * The mode an agent's sessions start in: `agent.<kind>.permissionMode`, one
   * of that agent's own modes, and its full-access mode when unset. A local
   * session is made on purpose, on the owner's own machine, and has no chat to
   * send a prompt to: always full access.
   */
  private permissionModeFor(kind: AgentKind, local: boolean): PermissionMode {
    const backend = this.backends.get(kind);
    const set = this.config.agent?.[kind]?.permissionMode;
    if (local || !set) return backend.fullAccessMode;
    if (backend.permissionModes.some((m) => m.mode === set)) return set;
    logger.error(`agent.${kind}.permissionMode: ${agentName(kind)} has no "${set}" mode — using ${backend.fullAccessMode}`, {
      modes: backend.permissionModes.map((m) => m.mode),
    });
    return backend.fullAccessMode;
  }

  private startSession(session: ActiveSession): void {
    const { key, meta } = session;
    const generation = ++session.generation;
    fs.mkdirSync(meta.workspace, { recursive: true });
    fs.mkdirSync(sessionDir(key), { recursive: true });
    session.state = "starting";
    this.emit("activity", key, "state");

    // A previous agent that died on its own still has its watcher.
    session.watcher?.stop();
    const kind = sessionAgent(meta);
    session.watcher = isLocal(meta)
      ? undefined
      : new SessionWatcher({
          sessionKey: key,
          agentName: agentName(kind),
          inject: (text, senderId) => this.dispatchSystemMessage(key, meta.chatId, text, senderId),
          notify: (text: string, opts?: NotifyOptions) => this.emit("notify", key, text, opts),
          autopilot: this.autopilotHooks(key),
        });
    session.watcher?.start();

    if (session.startingTimer) clearTimeout(session.startingTimer);
    session.startingTimer = setTimeout(() => {
      session.startingTimer = undefined;
      if (session.state !== "starting" || session.generation !== generation) return;
      this.failStart(session, `${agentName(kind)} did not start within ${STARTING_TIMEOUT_MS / 1000}s`);
    }, STARTING_TIMEOUT_MS);

    logger.info("starting agent", { key, agent: kind, workspace: meta.workspace });
    void this.launch(session, generation, kind).catch((err) => {
      if (session.generation !== generation) return;
      logger.error("agent failed to start", { key, err: (err as Error).message });
      this.failStart(session, `Failed to start ${agentName(kind)}: ${(err as Error).message}`);
    });
  }

  private async launch(session: ActiveSession, generation: number, kind: AgentKind): Promise<void> {
    const { key, meta } = session;
    const backend = this.backends.get(kind);
    const resume = this.resolveResume(key, meta, (id, ws, used) => backend.canResume(id, ws, used));
    let agent: AgentSession;
    try {
      agent = await backend.start(this.startOptions(key, meta, resume, kind));
    } catch (err) {
      if (!resume) throw err;
      // Held elsewhere, not lost: keep it, and let the next message try again.
      if (err instanceof ConversationInUseError) throw err;
      // The conversation could not be picked up: carry on in a new one.
      logger.warn("resume failed — starting a new conversation", { key, err: (err as Error).message });
      if (!isLocal(meta)) this.emit("error", key, "The previous conversation could not be resumed — continuing in a new one.");
      meta.sessionId = uuidv4();
      agent = await backend.start(this.startOptions(key, meta, false, kind));
    }

    if (session.generation !== generation || session.state !== "starting") {
      await agent.close().catch(() => {});
      return;
    }
    if (agent.id !== meta.sessionId || meta.agent !== kind) {
      meta.sessionId = agent.id;
      meta.agent = kind;
      saveSession(key, meta);
    }
    session.agent = agent;
    this.wire(session, agent);
    if (session.startingTimer) clearTimeout(session.startingTimer);
    session.startingTimer = undefined;
    session.state = "connected";
    session.startedAt = Date.now();
    this.emit("activity", key, "state");
    logger.info("session connected", { key, agent: kind, queuedMessages: session.messageQueue.length });
    const queued = session.messageQueue;
    session.messageQueue = [];
    for (const msg of queued) this.sendToAgent(session, msg);
  }

  private failStart(session: ActiveSession, why: string): void {
    session.state = "inactive";
    const queued = session.messageQueue.length;
    session.messageQueue = [];
    if (session.startingTimer) clearTimeout(session.startingTimer);
    session.startingTimer = undefined;
    session.generation++;
    this.emit("activity", session.key, "state");
    if (queued) logger.warn("dropped messages queued for a failed start", { key: session.key, queued });
    this.emit("error", session.key, why);
  }

  /** Route an agent's events to the watcher and to cork's own listeners. */
  private wire(session: ActiveSession, agent: AgentSession): void {
    const { key } = session;
    const mine = () => session.agent === agent;
    const w = () => (mine() ? session.watcher : undefined);
    // For live views (the web page): "state" when what the agent is doing
    // changed, "output" when its log grew.
    const live = (kind: "state" | "output" | "tasks") => {
      if (mine()) this.emit("activity", key, kind);
    };
    agent.on("turnStarted", () => live("state"));
    agent.on("inputTaken", () => live("output"));
    agent.on("tasksChanged", () => live("tasks"));
    const doing = (what: string | undefined) => {
      if (!mine() || session.doing === what) return;
      session.doing = what;
      live("state");
    };
    agent.on("text", () => {
      w()?.activity();
      live("output");
      doing(undefined);
    });
    agent.on("toolUse", (name, input) => {
      w()?.activity();
      live("output");
      // As Claude's apps show it: the call's own description when it has one
      // (Bash, Agent), else the tool and what it acts on.
      // An MCP tool goes by its own name (mcp__cork-channel__reply → reply), and
      // input with no field worth showing is left out rather than dumped.
      // One line, as the folded call shows it: a script's first line, not the script.
      const firstLine = (v: unknown) => (typeof v === "string" ? v.trim().split("\n")[0].trim() : "");
      const desc = firstLine(input.description);
      const short = name.startsWith("mcp__") ? name.split("__").slice(2).join("__") || name : name;
      const target = [input.command, input.file_path, input.path, input.url, input.pattern, input.query]
        .map(firstLine)
        .find((v) => v.length > 0);
      doing(desc || (target ? `${short}: ${target.length > 160 ? target.slice(0, 160) + "…" : target}` : short));
    });
    agent.on("model", (model) => w()?.model(model));
    agent.on("compacted", () => w()?.compacted());
    agent.on("turnCompleted", (r) => {
      if (mine()) {
        session.activeAt = Date.now();
        session.doing = undefined;
      }
      w()?.turnCompleted(r);
      live("state");
    });
    agent.on("request", (r) => {
      if (!mine()) return;
      w()?.activity();
      this.emit("request", key, r);
      live("state");
    });
    agent.on("requestResolved", (id) => {
      if (mine()) this.emit("requestResolved", key, id);
      live("state");
    });
    agent.on("error", (message, fatal) => {
      logger.warn("agent error", { key, fatal, message: message.slice(0, 300) });
      if (fatal && mine()) this.emit("error", key, `${agentName(agent.kind)} stopped: ${message.slice(0, 300)}`);
    });
    agent.on("exited", () => {
      if (!mine()) return;
      logger.info("agent exited", { key });
      session.agent = undefined;
      session.state = "inactive";
      this.emit("activity", key, "state");
    });
  }

  /** Close a session's agent and its watcher; the record stays. */
  private async stopAgent(session: ActiveSession): Promise<void> {
    if (session.startingTimer) clearTimeout(session.startingTimer);
    session.startingTimer = undefined;
    session.generation++;
    session.watcher?.stop();
    session.watcher = undefined;
    const agent = session.agent;
    session.agent = undefined;
    session.state = "inactive";
    session.messageQueue = [];
    this.emit("activity", session.key, "state");
    if (agent) await agent.close().catch((err) => logger.warn("agent close failed", { key: session.key, err: String(err) }));
  }

  private sendToAgent(session: ActiveSession, msg: QueuedMessage): void {
    const agent = session.agent;
    if (!agent) {
      session.messageQueue.push(msg);
      if (session.state === "inactive") this.startSession(session);
      return;
    }
    if (msg.fromChat) session.watcher?.chatMessage();
    session.activeAt = Date.now();
    const text = msg.raw ? msg.content : channelTag(msg.content, msg.meta);
    agent.send(text).catch((err) => {
      logger.warn("message not delivered to the agent", { key: session.key, err: (err as Error).message });
      this.emit("error", session.key, `The message did not reach ${agentName(agent.kind)}: ${(err as Error).message}`);
    });
    // From here the agent has a conversation to lose; see resolveResume.
    if (!session.meta.claudeSessionStarted) {
      session.meta.claudeSessionStarted = true;
      saveSession(session.key, session.meta);
    }
  }

  private get settingsPath(): string {
    return `${paths.corkDir}/claude-settings.json`;
  }

  /**
   * Write ~/.cork/claude-settings.json — an extra settings layer for Claude
   * sessions, on top of the user's own. It carries the PreCompact hook, which
   * adds what a summariser cannot know about an autopilot run to the summary
   * prompt. (Whether a turn replied is the watcher's job now, for every agent.)
   */
  writeClaudeSettings(): void {
    const preCompactHook = path.join(__dirname, "../hooks/pre-compact-hook.js");
    const settings = {
      hooks: {
        PreCompact: [{ hooks: [{ type: "command", command: `node '${preCompactHook}'` }] }],
      },
    };
    fs.mkdirSync(paths.corkDir, { recursive: true });
    fs.writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2));
  }
}
