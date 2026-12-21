import { saidItems, flatInput, type HistoryItem } from "./history.js";

/** The items one row of a Codex rollout contributes, in order. */
export function codexHistoryItems(row: Record<string, unknown>): HistoryItem[] {
  const ts = typeof row.timestamp === "string" ? row.timestamp : undefined;
  if (row.type === "compacted") return [{ kind: "note", text: "Conversation compacted", ts }];
  if (row.type === "response_item") return responseItems(row.payload as Record<string, unknown> | undefined, ts);
  if (row.type === "event_msg") return generatedImage(row.payload as Record<string, unknown> | undefined, ts);
  return [];
}

type ContentBlock = { type?: string; text?: unknown };
type MessageMetadata = {
  content_item_kinds?: unknown[];
  content_item_metadata?: { provenance?: { type?: string } }[];
};

/** A user row can mix typed input and injected context. Keep adjacent
 * text together, but never parse context as channel messages or Markdown. */
function userItems(blocks: ContentBlock[], meta: MessageMetadata | undefined, ts?: string): HistoryItem[] {
  const items: HistoryItem[] = [];
  const lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n").trim();
    if (text) items.push(...saidItems(text, ts));
    lines.length = 0;
  };
  for (const [i, block] of blocks.entries()) {
    const kind = meta?.content_item_kinds?.[i];
    const source = meta?.content_item_metadata?.[i]?.provenance?.type;
    const text = typeof block?.text === "string" ? block.text : "";
    if (kind === "user.text" && source === "user" && text) {
      lines.push(text);
      continue;
    }
    flush();
    const label = kind === "agents_md.instructions"
      ? "AGENTS.md instructions · agents_md.instructions"
      : typeof kind === "string" && kind ? kind : "Unclassified";
    const detail = text.trim() || `[${block?.type || "Non-text content"}]`;
    items.push({ kind: "note", text: label, detail, ts });
  }
  flush();
  return items;
}

/** One `response_item`: a message, or a tool call. */
function responseItems(p: Record<string, unknown> | undefined, ts?: string): HistoryItem[] {
  if (!p) return [];
  if (p.type === "message") {
    const blocks: ContentBlock[] = Array.isArray(p.content) ? p.content : [];
    if (p.role === "user") {
      return userItems(blocks, p.internal_chat_message_metadata_passthrough as MessageMetadata | undefined, ts);
    }
    if (p.role !== "assistant") return [];
    const text = blocks.map((b) => typeof b?.text === "string" ? b.text : "").join("\n").trim();
    return text ? [{ kind: "assistant", text, ts }] : [];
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
