import { enqueueCommand } from "../daemon/command-spool.js";
import { listSessions } from "../session/store.js";
import { chatRecord, linkedInto } from "../session/links.js";
import type { SessionMeta } from "../session/store.js";
import { AgentBackends } from "../agent/index.js";
import { loadConfig } from "../config/loader.js";
import { formatContext } from "../session/status.js";

/**
 * What to call a chat. A session warmed before anyone spoke, or one on a
 * channel that cannot look titles up, is stored under its own chat id — show
 * that rather than an empty column.
 */
function displayName(meta: SessionMeta): string {
  return meta.chatName && meta.chatName !== meta.chatId
    ? meta.chatName
    : meta.chatId;
}

/**
 * Order sessions for `cork session list`: by name, not by recency as the web
 * view does. The two differ because a terminal scrolls — 8 lines per session
 * means a long list leaves you at the bottom, so putting the most recent first
 * hides it. A name order also holds still between runs, which is what a
 * command you run several times a day wants.
 *
 * Key breaks the tie, which is load-bearing rather than cosmetic: a thread
 * session carries its parent chat's name, so without it a thread can sort
 * above the chat it belongs to. Keys share the parent's prefix, so the parent
 * always comes first.
 */
export function sortSessionsForDisplay<
  T extends { key: string; meta: SessionMeta },
>(sessions: T[]): T[] {
  return [...sessions].sort(
    (a, b) =>
      displayName(a.meta).localeCompare(displayName(b.meta)) ||
      a.key.localeCompare(b.key)
  );
}

/**
 * The full session inventory. It lives here rather than in `cork status`
 * because it grows without bound: one busy day of chats pushes the daemon
 * header — the part you ran `status` for — off the top of the screen. `status`
 * keeps the count and points here.
 */
export async function sessionList(): Promise<void> {
  const sessions = sortSessionsForDisplay(listSessions());
  console.log(`=== Sessions (${sessions.length}) ===`);
  if (sessions.length === 0) {
    console.log("No sessions.");
    return;
  }

  const byKey = new Map(sessions.map((s) => [s.key, s.meta]));
  // Context usage is the agent's to report (conversationInfo), as for /status.
  const backends = new AgentBackends(loadConfig(), (bin) => bin);
  for (const { key, meta } of sessions) {
    const typeLabel = meta.chatType === "group" ? "Group" : "P2P";
    // Without this a thread is indistinguishable from its parent chat: both
    // carry the same name and type, and only the key suffix tells them apart.
    const label = meta.threadId ? `${typeLabel}, thread` : typeLabel;
    const name = displayName(meta);
    const usage = meta.linkTo
      ? undefined
      : (await backends.get(meta.agent ?? "claude").conversationInfo(meta.sessionId, meta.workspace).catch(() => ({ usage: undefined }))).usage;
    // Labels padded to a common 15-char column so the colons line up.
    console.log(`[${key}]`);
    console.log(`  Chat:           ${name} (${label})`);
    if (meta.linkTo) {
      // Nothing else of a linked chat's record is in use: no agent runs for it.
      const to = byKey.get(meta.linkTo);
      console.log(`  Chat id:        ${meta.chatId}`);
      console.log(`  Linked to:      ${meta.linkTo}${to ? ` (${displayName(to)})` : " (missing)"}`);
      console.log(`  Last active:    ${meta.lastActiveAt}`);
      console.log();
      continue;
    }
    const linked = linkedInto(sessions, key);
    if (linked.length) {
      console.log(`  Linked chats:   ${linked.map((r) => `${displayName(r.meta)} (${r.meta.chatId})`).join(", ")}`);
    }
    console.log(`  Workspace:      ${meta.workspace}`);
    console.log(`  Agent:          ${meta.agent ?? "claude"}`);
    console.log(`  Agent session:  ${meta.sessionId}`);
    console.log(`  Context:        ${formatContext(usage)}`);
    console.log(`  Last active:    ${meta.lastActiveAt}`);
    console.log(`  Last msg:       ${meta.lastMessagePreview || "(none)"}`);
    console.log();
  }
  await backends.shutdown();
}

/**
 * Session settings `cork session create` can set, by their session.json name —
 * `--ownerNotices false` writes `ownerNotices: false`, no renaming in
 * between. Only what cork or a skill actually sets is listed; anything else is
 * an unknown option, so a stray `--sessionId` cannot reach the record.
 */
export const CREATE_SETTINGS = {
  chatName: "string",
  ownerNotices: "boolean",
  mentionRequired: "boolean",
} as const;

export type CreateSettings = {
  chatName?: string;
  ownerNotices?: boolean;
  mentionRequired?: boolean;
};

export interface SessionCreateOpts extends CreateSettings {
  channel: string;
  chat: string;
  workspace?: string;
}

/** A boolean setting's value as typed: exactly `true` or `false`. */
export function parseBool(name: string, v: string): boolean {
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(`--${name} takes true or false, not "${v}"`);
}

/**
 * Ask the daemon to create and warm a session for a chat, so the pane is already
 * connected by the time the first user message arrives (see
 * SessionManager.prepareSession). The new-chat flow runs this right after
 * creating the group and greeting the owner.
 *
 * Settings not given are left to the daemon: a new session gets the defaults
 * (an @mention required in a group, dialogs announced, the title looked up), an
 * existing one keeps what it has.
 *
 * Fire-and-forget: enqueues the command and returns. If the daemon is down the
 * command is discarded at its next startup (commands are immediate intent, not
 * durable work — see command-spool.ts).
 */
export function sessionCreate(opts: SessionCreateOpts): void {
  // A linked chat's messages go to another session; giving it one of its own
  // is what `cork unlink` is for, and doing it here would leave a session
  // nothing reaches.
  if (chatRecord(listSessions(), opts.channel, opts.chat)?.meta.linkTo) {
    throw new Error(`${opts.chat} is linked to another session; use \`cork unlink --chat ${opts.chat}\``);
  }
  const settings: CreateSettings = {};
  for (const name of Object.keys(CREATE_SETTINGS) as (keyof CreateSettings)[]) {
    if (opts[name] !== undefined) (settings as Record<string, unknown>)[name] = opts[name];
  }
  const id = enqueueCommand("create_session", {
    channel: opts.channel,
    chatId: opts.chat,
    workspace: opts.workspace,
    ...settings,
  });
  console.log(`queued create_session (${id}) for ${opts.channel}:${opts.chat}`);
}
