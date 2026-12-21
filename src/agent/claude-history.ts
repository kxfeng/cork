import { saidItems, flatInput, type HistoryItem } from "./history.js";

/**
 * The items one row of a Claude Code transcript contributes, in order.
 * Thinking, tool output, hook records and the transcript's bookkeeping rows
 * are left out.
 */
export function claudeHistoryItems(row: Record<string, unknown>): HistoryItem[] {
  if (row.isSidechain === true) return [];
  const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;

  if (row.type === "system" && row.subtype === "compact_boundary") {
    return [{ kind: "note", text: "Conversation compacted", ts }];
  }
  // A message sent while a turn ran, taken into that turn: Claude Code keeps
  // it as a queued_command attachment, never as a user row.
  if (row.type === "attachment") {
    const att = row.attachment as { type?: unknown; prompt?: unknown } | undefined;
    return att?.type === "queued_command" && typeof att.prompt === "string" ? userItems(att.prompt, false, ts) : [];
  }

  const message = row.message as { content?: unknown; model?: unknown } | undefined;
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
    // API errors are synthetic too, but explain why a turn stopped.
    if (row.isApiErrorMessage === true) {
      const body = textContent(message.content).trim();
      const code = typeof row.error === "string" ? row.error.trim() : "";
      const first = body.split(/\r?\n/, 1)[0];
      const summary = first.length > 200 ? first.slice(0, 200) + "…" : first;
      const detail = [body, code && `Error code: ${code}`].filter(Boolean).join("\n\n");
      return [{
        kind: "note", level: "error", ts,
        text: summary ? `Claude API error: ${summary}` : "Claude API error",
        ...(detail && detail !== summary ? { detail } : {}),
      }];
    }
    if (message.model === "<synthetic>") return [];
    return assistantItems(message.content, ts);
  }
  return [];
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => b?.type === "text" && typeof b.text === "string" ? b.text : "")
    .filter(Boolean)
    .join("\n");
}

function userItems(content: unknown, isMeta: boolean, ts?: string): HistoryItem[] {
  const text = textContent(content);
  if (!text.trim()) return []; // tool results, which carry no text block

  if (text.startsWith(SUMMARY_PREFIX)) return [];
  // A chat message, meta or not.
  const said = saidItems(text, ts);
  if (said[0]?.kind === "channel") return said;
  // Any other meta row is Claude Code's own injection — reminders, command
  // caveats — and nobody said it.
  if (isMeta) return [];
  const command = /^<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    // A model switch (cork's /model, the web view's menu) is recorded as the
    // command it ran; nobody typed it.
    if (command[1] === "/model") return args ? [{ kind: "note", text: `Model set to ${args}`, ts }] : [];
    return [{ kind: "user", text: args ? `${command[1]} ${args}` : command[1], ts }];
  }
  if (/^<(local-command-|bash-|task-notification)/.test(text) || text.startsWith("Caveat:")) {
    return [];
  }
  if (text.startsWith("[Request interrupted")) {
    return [{ kind: "note", text: "Interrupted", ts }];
  }
  return said;
}

const SUMMARY_PREFIX = "This session is being continued from a previous conversation";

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
