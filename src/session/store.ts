import fs from "node:fs";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { paths } from "../config/paths.js";
import type { AgentKind } from "../agent/types.js";

/**
 * The channel name for a session that belongs to no chat at all — created from
 * the web view, driven only by what is typed there. It is spelled as a channel
 * because meta carries one for every session, and doing so means every lookup
 * keeps working untouched. There is no adapter by this name,
 * which is the point: nothing routes to it.
 */
export const LOCAL_CHANNEL = "local";

/**
 * Where finished autopilot runs are kept, inside a session's directory.
 *
 * Named here rather than beside the code that writes it, because deleting a
 * session has to know what to spare and store.ts cannot import autopilot.ts —
 * that import already runs the other way.
 */
export const ARCHIVE_DIR = "archive";

export interface SessionMeta {
  /** The agent's conversation id: a Claude session id, a Codex thread id. */
  sessionId: string;
  /** The agent this session runs. Absent ⇒ "claude", as every older record is. */
  agent?: AgentKind;
  /** Channel this session belongs to (e.g. "lark", "telegram"). Lets the daemon
   * route replies back through the originating channel. Optional for backward
   * compat with pre-multichannel session files (absent ⇒ treat as "lark"). */
  channel?: string;
  chatId: string;
  /** Lark thread id (omt_…) when this session is a thread; absent for a
   * whole-chat session. Part of what identifies a session, alongside
   * channel + chatId. */
  threadId?: string;
  /**
   * The message this thread hangs off, kept so replies can be addressed to the
   * thread after a restart.
   *
   * Lark places a reply in a thread by quoting a message that belongs to it,
   * so a reply needs some message id to aim at. That used to be the session's
   * last inbound id, which lives in memory only — after a restart it was empty,
   * and a thread session's replies escaped into the main chat. The root is
   * fixed for the life of the thread and survives here.
   */
  threadRootId?: string;
  chatType: "p2p" | "group";
  chatName: string;
  workspace: string;
  createdAt: string;
  lastActiveAt: string;
  lastMessagePreview: string;
  // Whether a message was ever delivered to Claude Code under this sessionId,
  // i.e. whether it has a transcript to resume
  claudeSessionStarted: boolean;
  // Chat settings (previously in separate chat_setting_ files)
  mentionRequired: boolean;
  /**
   * Open ids that may talk to the bot in this chat without commanding it,
   * grown by `/allow @someone`. Kept on the chat's main session — a thread's
   * own record never holds one — and carried across `/new`.
   */
  allows?: string[];
  /**
   * A local session only: someone left it running — created it, or pressed
   * Start in cork web — and has not stopped it since. Removed when it is
   * stopped, by hand or by the idle sweep. The daemon brings back every local
   * session that carries it on start, whatever stopped cork: nothing else
   * would, since a Remote Control message goes to the claude process and
   * never reaches cork. A deliberate start also moves `lastActiveAt`, which is
   * what the 7-day limit counts from.
   */
  keepAlive?: boolean;
  /**
   * `true` posts cork's notices meant for the owner to this chat: claude's
   * dialogs (permission prompts, questions, pickers, and their closing),
   * errors, API errors, autopilot progress, discarded stale messages, the
   * refusal notice to a sender who is not allowed. A chat
   * the bot was merely added to may be a large public group, where they would
   * expose what the session is doing; there, dialogs are answered from cork
   * web and the rest is in cork.log. A record made from a message gets
   * `false`; `/new-chat` sets `true` with `cork session create --ownerNotices
   * true`. Only a chat's own record holds it — a thread follows its chat.
   * Changed live with `cork session create --ownerNotices`, a running agent's
   * requests included; editing session.json needs a cork restart — a running
   * daemon writes the file back from memory. Was `dialogNotices`; loadSession reads
   * that name too.
   */
  ownerNotices?: boolean;
  /**
   * Another session's id: this chat's messages go to that session instead, and
   * this record never starts a Claude of its own while it is set. Set by
   * `cork link`, cleared by `cork unlink` (see links.ts). Only ever on a
   * chat's whole-chat record — its threads follow it.
   */
  linkTo?: string;
  /**
   * A local session only: its name was typed by someone, at creation or in a
   * rename, rather than taken from the workspace's directory. Only such a name
   * is given to claude as `--name`.
   */
  named?: boolean;
}

/**
 * A session id is an opaque uuid, and each session owns a DIRECTORY named by it:
 *
 *   ~/.cork/sessions/<id>/session.json   ← the SessionMeta below
 *   ~/.cork/sessions/<id>/GOAL.md        ← autopilot files, written later
 *   ~/.cork/sessions/<id>/PROJECT.md
 *   ~/.cork/sessions/<id>/AUTOPILOT.json
 *
 * The id deliberately says nothing about which chat it serves: `channel`,
 * `chatId` and `threadId` live in the meta, so a session can be re-pointed at a
 * different channel later without renaming its directory or its files. (It used to be `<channel>_<chatId>[_<threadId>]`, which baked the
 * channel into every one of those names — see migrate-sessions for the
 * one-shot conversion.)
 *
 * Everything outside this module treats the id as opaque and calls it `key`.
 */
const META_FILE = "session.json";

/** Ids we will touch on disk. Anything else is a path traversal attempt or a
 *  stray file, and must not resolve to a directory we would read or delete. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function validId(id: string): boolean {
  return ID_RE.test(id) && id.length <= 128;
}

/** Mint an id for a brand-new session. */
export function newSessionId(): string {
  return uuidv4();
}

/** A session's own directory — where autopilot files live alongside the meta. */
export function sessionDir(id: string): string {
  return path.join(paths.sessionsDir, id);
}

function metaPath(id: string): string {
  return path.join(sessionDir(id), META_FILE);
}

export function loadSession(id: string): SessionMeta | null {
  if (!validId(id)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath(id), "utf-8"));
    // The setting's old name, from before it covered more than dialogs.
    if ("dialogNotices" in meta) {
      meta.ownerNotices ??= meta.dialogNotices;
      delete meta.dialogNotices;
    }
    return meta as SessionMeta;
  } catch {
    // Missing, unreadable, or half-written — all mean "no usable record".
    return null;
  }
}

export function saveSession(id: string, meta: SessionMeta): void {
  if (!validId(id)) throw new Error(`invalid session id: ${id}`);
  fs.mkdirSync(sessionDir(id), { recursive: true });
  fs.writeFileSync(metaPath(id), JSON.stringify(meta, null, 2), "utf-8");
}

/**
 * Forget a session: the directory goes, autopilot files included. Claude's own
 * transcript is untouched — that lives under ~/.claude and is not ours.
 *
 * `keepArchive` spares finished runs, and exists because the two things that
 * call this mean different things. `/new` restarts the conversation in a chat
 * that carries on existing, and the record of what that chat has already
 * finished outlives any one conversation. Forgetting a session, or a chat
 * being disbanded, ends the thing itself — leaving a folder of archived runs
 * behind for a session nobody can reach is just litter.
 */
export function deleteSession(id: string, opts?: { keepArchive?: boolean }): void {
  if (!validId(id)) return;
  const dir = sessionDir(id);
  if (!opts?.keepArchive) {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return; // nothing there to clear
  }
  for (const entry of entries) {
    if (entry === ARCHIVE_DIR) continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

export function listSessions(): Array<{ key: string; meta: SessionMeta }> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(paths.sessionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: Array<{ key: string; meta: SessionMeta }> = [];
  for (const entry of entries) {
    // Only id-shaped directories. Skips the migration backup (`.migrated`),
    // any leftover pre-migration `<key>.json`, and editor droppings.
    if (!entry.isDirectory() || !validId(entry.name)) continue;
    const meta = loadSession(entry.name);
    if (meta) results.push({ key: entry.name, meta });
  }
  return results;
}

/** Does this record serve exactly this (channel, chat, thread)? */
function serves(
  meta: SessionMeta,
  channel: string,
  chatId: string,
  threadId?: string
): boolean {
  return (
    (meta.channel ?? "lark") === channel &&
    meta.chatId === chatId &&
    (meta.threadId ?? undefined) === (threadId ?? undefined)
  );
}

/**
 * The id of the session serving a chat (or one of its threads), or null.
 *
 * Scans the store, so callers that ask per message keep an index instead —
 * SessionManager builds one at startup and maintains it as sessions are
 * created. This is the authority the index is built from, not a hot path.
 */
export function findSessionId(
  channel: string,
  chatId: string,
  threadId?: string
): string | null {
  for (const { key, meta } of listSessions()) {
    if (serves(meta, channel, chatId, threadId)) return key;
  }
  return null;
}

/** Every session belonging to a chat: the chat's own, plus its threads. */
export function findChatSessionIds(channel: string, chatId: string): string[] {
  const ids: string[] = [];
  for (const { key, meta } of listSessions()) {
    if ((meta.channel ?? "lark") === channel && meta.chatId === chatId) {
      ids.push(key);
    }
  }
  return ids;
}
