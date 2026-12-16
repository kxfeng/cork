import fs from "node:fs";

/**
 * A session's conversation as the web view's chat mode shows it, read back out
 * of the agent's own log: Claude Code's transcript or a Codex rollout.
 *
 * The rules are general, not cork's: what was typed, what arrived through any
 * channel server (shown with its source, and who sent it when the channel says
 * so), the model's text, and every tool call — the chat's reply tool is one
 * like any other — as a name and its input, which the page folds away.
 * Thinking, tool output, hook records and the transcript's bookkeeping rows
 * are left out.
 */
export type HistoryItem =
  | { kind: "user"; text: string; ts?: string }
  | { kind: "channel"; text: string; ts?: string; source: string; sender?: string; chat?: string }
  | { kind: "assistant"; text: string; ts?: string }
  | { kind: "tool"; ts?: string; name: string; input: Record<string, string> }
  | { kind: "note"; text: string; ts?: string; detail?: string };

export interface HistoryPage {
  /** Oldest first, as they are to be drawn. */
  items: HistoryItem[];
  /** Byte offset to pass back as `before` for the page above this one. */
  before: number;
  /** Nothing older is left. */
  done: boolean;
}

/** Bytes read from the file per step backwards. */
const CHUNK = 512 * 1024;
/**
 * Bytes one request may scan before answering with what it found. A stretch of
 * a long run can be megabytes of tool output with no message in it; the page
 * then comes back short and the view asks again, instead of one request
 * reading half the file.
 */
const MAX_SCAN = 8 * 1024 * 1024;

/**
 * The `limit` newest items older than byte offset `before` (the end of the
 * file when absent).
 *
 * Reads backwards from `before` in chunks and stops as soon as it has enough,
 * so opening a session costs the size of its last page, not of its history: a
 * transcript runs to a hundred megabytes on a session a few weeks old, and
 * reading that from the top on every open would be the delay itself.
 */
export function readHistoryPage(
  file: string,
  opts: { before?: number; limit?: number; maxScan?: number; chunk?: number } = {}
): HistoryPage {
  const limit = Math.max(1, opts.limit ?? 40);
  const maxScan = opts.maxScan ?? MAX_SCAN;
  const chunkSize = Math.max(1, opts.chunk ?? CHUNK);

  let fd: number;
  let size: number;
  try {
    fd = fs.openSync(file, "r");
    size = fs.fstatSync(fd).size;
  } catch {
    return { items: [], before: 0, done: true };
  }

  try {
    let pos = Math.min(opts.before ?? size, size);
    const end = pos;
    // Newest first while collecting; reversed once at the end.
    const found: HistoryItem[] = [];
    // The head of a line whose start is in a chunk not read yet.
    let carry = Buffer.alloc(0);
    // Start offset of the oldest whole line consumed: where the next page
    // begins. Stays at `end` until a line is consumed.
    let cursor = end;

    while (pos > 0 && found.length < limit && end - pos < maxScan) {
      const start = Math.max(0, pos - chunkSize);
      const chunk = Buffer.alloc(pos - start);
      fs.readSync(fd, chunk, 0, chunk.length, start);
      const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;

      // Every newline in buf ends a line we now hold in full; the bytes before
      // the first one are only whole when this chunk reaches the file's start.
      let lineEnd = buf.length;
      for (let i = buf.length - 1; i >= -1; i--) {
        if (i >= 0 && buf[i] !== 0x0a) continue;
        if (i < 0 && start > 0) break; // partial head: carried into the next chunk
        const lineStart = i + 1;
        if (lineEnd > lineStart) {
          const items = rowItems(buf.subarray(lineStart, lineEnd));
          for (let k = items.length - 1; k >= 0; k--) found.push(items[k]);
        }
        cursor = start + lineStart;
        lineEnd = i;
        if (found.length >= limit) break;
      }

      if (found.length >= limit) break;
      carry = start > 0 ? Buffer.from(buf.subarray(0, Math.max(0, lineEnd))) : Buffer.alloc(0);
      pos = start;
    }

    return { items: found.reverse(), before: cursor, done: cursor === 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/** The items one transcript row contributes, in order. Unparseable rows give none. */
export function rowItems(raw: Buffer | string): HistoryItem[] {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(raw.toString()) as Record<string, unknown>;
  } catch {
    return []; // a row still being written, or not JSON at all
  }
  if (!row || typeof row !== "object" || row.isSidechain === true) return [];
  const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;

  if (row.type === "system" && row.subtype === "compact_boundary") {
    return [{ kind: "note", text: "Conversation compacted", ts }];
  }
  // Codex rollout rows.
  if (row.type === "compacted") return [{ kind: "note", text: "Conversation compacted", ts }];
  if (row.type === "response_item") return codexItems(row.payload as Record<string, unknown> | undefined, ts);

  // A message sent while a turn ran, taken into that turn: Claude Code keeps
  // it as a queued_command attachment, never as a user row.
  if (row.type === "attachment") {
    const att = row.attachment as { type?: unknown; prompt?: unknown } | undefined;
    return att?.type === "queued_command" && typeof att.prompt === "string" ? userItems(att.prompt, false, ts) : [];
  }

  const message = row.message as { content?: unknown } | undefined;
  if (!message) return [];

  if (row.type === "user") {
    // The summary written after a compaction is a user row nobody said; the
    // compact_boundary note before it already marks the spot.
    if (row.isCompactSummary === true) return [];
    return userItems(message.content, row.isMeta === true, ts);
  }
  // Claude Code writes `<synthetic>` assistant rows of its own — "No response
  // requested." after a turn cut short, and the like. The model never said them.
  if (row.type === "assistant") {
    if ((message as { model?: unknown }).model === "<synthetic>") return [];
    return assistantItems(message.content, ts);
  }
  return [];
}

function userItems(content: unknown, isMeta: boolean, ts?: string): HistoryItem[] {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .map((b: { type?: string; text?: string }) =>
              b?.type === "text" ? b.text ?? "" : b?.type === "image" ? "[image]" : ""
            )
            .filter(Boolean)
            .join("\n")
        : "";
  if (!text.trim()) return []; // tool results, which carry no text block

  if (text.startsWith(SUMMARY_PREFIX)) return [];
  // A chat message is a row that is nothing but <channel> tags; a tag quoted
  // inside other text (a summary, a pasted log) is not one.
  if (text.trimStart().startsWith("<channel ")) {
    const channel = channelItems(text, ts);
    if (channel.length) return channel;
  }
  // Any other meta row is Claude Code's own injection — reminders, command
  // caveats — and nobody said it.
  if (isMeta) return [];
  const command = /^<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return [{ kind: "user", text: args ? `${command[1]} ${args}` : command[1], ts }];
  }
  if (/^<(local-command-|bash-|task-notification)/.test(text) || text.startsWith("Caveat:")) {
    return [];
  }
  if (text.startsWith("[Request interrupted")) {
    return [{ kind: "note", text: "Interrupted", ts }];
  }
  return [{ kind: "user", text, ts }];
}

const SUMMARY_PREFIX = "This session is being continued from a previous conversation";

const CHANNEL_TAG = /<channel\s([^>]*)>\n?([\s\S]*?)\n?<\/channel>/g;
const ATTR = /([\w-]+)="([^"]*)"/g;

function channelItems(text: string, ts?: string): HistoryItem[] {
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

/** One Codex `response_item`: a message, or a tool call. */
function codexItems(p: Record<string, unknown> | undefined, ts?: string): HistoryItem[] {
  if (!p) return [];
  if (p.type === "message") {
    const text = (Array.isArray(p.content) ? (p.content as Array<{ text?: unknown }>) : [])
      .map((b) => (typeof b?.text === "string" ? b.text : ""))
      .join("\n")
      .trim();
    if (!text) return [];
    if (p.role === "assistant") return [{ kind: "assistant", text, ts }];
    // Codex's own context blocks (`<environment_context>` …) are user rows nobody typed.
    if (p.role === "user" && !/^<(?!channel\s)[\w-]+>/.test(text)) return userItems(text, false, ts);
    return [];
  }
  if ((p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
    let input: unknown = p.arguments ?? p.input;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        input = { input };
      }
    }
    return [{ kind: "tool", ts, name: p.name, input: flatInput(input) }];
  }
  return [];
}

function assistantItems(content: unknown, ts?: string): HistoryItem[] {
  if (!Array.isArray(content)) return [];
  const out: HistoryItem[] = [];
  for (const b of content as Array<Record<string, unknown>>) {
    if (b?.type === "text" && typeof b.text === "string") {
      const text = b.text.trim();
      if (text && text !== "(no content)") out.push({ kind: "assistant", text, ts });
    } else if (b?.type === "tool_use" && typeof b.name === "string") {
      out.push({ kind: "tool", ts, name: b.name, input: flatInput(b.input) });
    }
  }
  return out;
}

/** A tool's input as name → text, each value cut to INPUT_MAX. */
function flatInput(input: unknown): Record<string, string> {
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
