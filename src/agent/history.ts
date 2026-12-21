/**
 * A conversation as cork shows it (the web view), whichever agent ran it: what
 * was typed, what arrived through a channel server (with its source, and who
 * sent it when the channel says so), the model's text, and every tool call —
 * the chat's reply tool is one like any other — as a name and its input.
 *
 * Each agent reads these out of its own log, one row at a time
 * (AgentBackend.historyItems); the helpers here are what they share.
 */
export type HistoryItem =
  | { kind: "user"; text: string; ts?: string }
  | { kind: "channel"; text: string; ts?: string; source: string; sender?: string; chat?: string }
  | { kind: "assistant"; text: string; ts?: string }
  | { kind: "tool"; ts?: string; name: string; input: Record<string, string> }
  | { kind: "note"; text: string; ts?: string; detail?: string; level?: "error" };

/**
 * Something said to the agent: a chat message when it is nothing but
 * <channel> tags (a tag quoted inside other text is not one), else typed.
 */
export function saidItems(text: string, ts?: string): HistoryItem[] {
  if (text.trimStart().startsWith("<channel ")) {
    const channel = channelItems(text, ts);
    if (channel.length) return channel;
  }
  return [{ kind: "user", text, ts }];
}

const CHANNEL_TAG = /<channel\s([^>]*)>\n?([\s\S]*?)\n?<\/channel>/g;
const ATTR = /([\w-]+)="([^"]*)"/g;

export function channelItems(text: string, ts?: string): HistoryItem[] {
  const out: HistoryItem[] = [];
  for (const m of text.matchAll(CHANNEL_TAG)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(ATTR)) attrs[a[1]] = unescapeAttr(a[2]);
    const body = m[2].trim();
    if (!body) continue;
    out.push({
      kind: "channel",
      text: body,
      ts,
      source: attrs.source || "channel",
      ...(attrs.sender ? { sender: attrs.sender } : {}),
      ...(attrs.chatName ? { chat: attrs.chatName } : {}),
    });
  }
  return out;
}

function unescapeAttr(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Longest input value sent to the page; a tool's input can be a whole file. */
const INPUT_MAX = 4000;

/** A tool's input as name → text, each value cut to INPUT_MAX. */
export function flatInput(input: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input || typeof input !== "object") return out;
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined || v === null || v === "") continue;
    let s = typeof v === "string" ? v : JSON.stringify(v);
    if (s.length > INPUT_MAX) s = s.slice(0, INPUT_MAX) + ` … (${s.length - INPUT_MAX} more characters)`;
    out[k] = s;
  }
  return out;
}
