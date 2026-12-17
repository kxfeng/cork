import { saidItems, flatInput, type HistoryItem } from "./history.js";

/** The items one row of a Codex rollout contributes, in order. */
export function codexHistoryItems(row: Record<string, unknown>): HistoryItem[] {
  const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;
  if (row.type === "compacted") return [{ kind: "note", text: "Conversation compacted", ts }];
  if (row.type === "response_item") return responseItems(row.payload as Record<string, unknown> | undefined, ts);
  if (row.type === "event_msg") return generatedImage(row.payload as Record<string, unknown> | undefined, ts);
  return [];
}

/** One `response_item`: a message, or a tool call. */
function responseItems(p: Record<string, unknown> | undefined, ts?: string): HistoryItem[] {
  if (!p) return [];
  if (p.type === "message") {
    const text = (Array.isArray(p.content) ? (p.content as Array<{ text?: unknown }>) : [])
      .map((b) => (typeof b?.text === "string" ? b.text : ""))
      .join("\n")
      .trim();
    if (!text) return [];
    if (p.role === "assistant") return [{ kind: "assistant", text, ts }];
    // Codex's own context blocks (`<environment_context>` …) are user rows nobody typed.
    if (p.role === "user" && !/^<(?!channel\s)[\w-]+>/.test(text)) return saidItems(text, ts);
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

/**
 * An image Codex drew (its image_gen tool): not in any message, but an item of
 * its own, saved to a file. Shown as the agent showing that file.
 */
function generatedImage(p: Record<string, unknown> | undefined, ts?: string): HistoryItem[] {
  if (p?.type !== "item_completed") return [];
  const item = p.item as { type?: unknown; kind?: unknown; status?: unknown; savedPath?: unknown } | undefined;
  if (item?.type !== "Extension" || item.kind !== "image_gen.generation" || item.status !== "completed") return [];
  return typeof item.savedPath === "string" && item.savedPath ? [{ kind: "assistant", text: `![](${item.savedPath})`, ts }] : [];
}
