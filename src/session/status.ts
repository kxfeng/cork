import type { ContextUsage } from "../agent/types.js";
import { formatModelName, formatTokens } from "./transcript.js";
import { listSessions, type SessionMeta } from "./store.js";
import { linkedInto } from "./links.js";

/** A chat linked to a session, as the status shows it. */
export interface LinkedChat {
  chatId: string;
  chatName: string;
}

/** How many linked chats `/status` names before it only counts the rest. */
export const STATUS_LINKS_SHOWN = 8;

/** Shown for a linked chat whose title cork has not learned yet. */
export const UNNAMED_CHAT = "(unnamed chat)";

/** The chats linked to a session, by name. */
export function linkedChats(key: string): LinkedChat[] {
  return linkedInto(listSessions(), key)
    .map(({ meta }) => ({
      chatId: meta.chatId,
      // The chat's own title as the platform gives it; never the id, which
      // says nothing to a person reading the list.
      chatName: meta.chatName && meta.chatName !== meta.chatId ? meta.chatName : UNNAMED_CHAT,
    }))
    .sort((a, b) => a.chatName.localeCompare(b.chatName));
}

/**
 * Everything `/status` reports about one session, as data rather than prose.
 *
 * Two very different surfaces render this — the `/status` reply in a chat and
 * the web view's Info panel — and they drifted apart the moment either one
 * grew a field the other did not. Collecting it once means the panel cannot
 * quietly disagree with the chat about which workspace a session is pointed at.
 */
export interface SessionStatus {
  key: string;
  chatName: string;
  channel: string;
  chatType: "p2p" | "group";
  isThread: boolean;
  /** Only meaningful for a group chat; the renderers hide it otherwise. */
  mentionRequired: boolean;
  workspace: string;
  /** The agent this session runs: "claude", "codex". */
  agent: string;
  sessionId: string;
  /** Pre-formatted, e.g. "Opus 5 | 100K/1M | 10%" — see formatContext. */
  context: string;
  /** Chats whose messages come to this session (see links.ts). */
  linked: LinkedChat[];
}

/** "Opus 5 | 100K/1M | 10%", as much of it as the agent said. */
export function formatContext(u: ContextUsage | undefined): string {
  if (!u || (!u.model && u.contextTokens === undefined)) return "(nothing yet)";
  const parts = [u.model ? formatModelName(u.model) : "unknown model"];
  if (u.contextTokens !== undefined) {
    if (u.contextWindow) {
      parts.push(`${formatTokens(u.contextTokens)}/${formatTokens(u.contextWindow)}`);
      parts.push(`${Math.round((u.contextTokens / u.contextWindow) * 100)}%`);
    } else {
      parts.push(formatTokens(u.contextTokens));
    }
  }
  return parts.join(" | ");
}

/**
 * Everything `/status` shows, with the context usage the agent reports for
 * the conversation (AgentBackend.conversationInfo).
 */
export function collectStatus(key: string, meta: SessionMeta, usage: ContextUsage | undefined): SessionStatus {
  const agent = meta.agent ?? "claude";
  const context = formatContext(usage);
  return {
    key,
    chatName: meta.chatName,
    channel: meta.channel ?? "lark",
    chatType: meta.chatType,
    isThread: !!meta.threadId,
    mentionRequired: meta.mentionRequired ?? true,
    workspace: meta.workspace,
    agent,
    sessionId: meta.sessionId,
    context,
    linked: linkedChats(key),
  };
}

/** The `/status` reply body, without the leading header line. */
export function formatStatusMarkdown(s: SessionStatus): string {
  const lines: string[] = [];
  if (s.chatType === "group") {
    lines.push(`Mention: \`${s.mentionRequired ? "on" : "off"}\``);
  }
  lines.push(`Workspace: \`${s.workspace}\``);
  lines.push(`Cork session: \`${s.key}\``);
  lines.push(`Agent: \`${s.agent}\``);
  lines.push(`Agent session: \`${s.sessionId}\``);
  lines.push(`Context: \`${s.context}\``);
  if (s.linked.length === 1) {
    lines.push(`Linked chat: ${s.linked[0].chatName}`);
  } else if (s.linked.length > 1) {
    // One chat per line; past a handful, the count says enough.
    lines.push(`Linked chats (${s.linked.length}):`);
    for (const c of s.linked.slice(0, STATUS_LINKS_SHOWN)) lines.push(`- ${c.chatName}`);
    const more = s.linked.length - STATUS_LINKS_SHOWN;
    if (more > 0) lines.push(`- … and ${more} more`);
  }
  return lines.join("\n");
}
