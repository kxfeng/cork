import { scanCodeRanges, scanImages } from "../markdown.js";
import { chunkText } from "../text.js";

const CHAT_ID = /^[CDG][A-Z0-9]+$/;
const USER_ID = /^[UW][A-Z0-9]+$/;
const TIMESTAMP = /^\d+\.\d{6}$/;
const SLACK_MENTION = /<@([UWB][A-Z0-9]+)(?:\|[^>\n]+)?>/g;

export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
}

export interface SlackEvent {
  type: string;
  subtype?: string;
  channel?: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: SlackFile[];
  hidden?: boolean;
}

export function isSlackChatId(id: string): boolean {
  return CHAT_ID.test(id);
}

export function isSlackUserId(id: string): boolean {
  return USER_ID.test(id);
}

export function isSlackTimestamp(ts: string): boolean {
  return TIMESTAMP.test(ts);
}

export function slackMessageId(chatId: string, ts: string): string {
  return `${chatId}:${ts}`;
}

export function parseSlackMessageId(id: string): { chatId: string; ts: string } | undefined {
  const [chatId, ts, extra] = id.split(":");
  return chatId && ts && extra === undefined && isSlackChatId(chatId) && isSlackTimestamp(ts)
    ? { chatId, ts }
    : undefined;
}

export function slackMessageTimestamp(chatId: string, messageId: string): string {
  const message = parseSlackMessageId(messageId);
  if (!message || message.chatId !== chatId) {
    throw new Error("Slack message ID does not belong to the destination conversation.");
  }
  return message.ts;
}

export function slackMentionIds(text: string): string[] {
  const code = scanCodeRanges(text);
  const ids = new Set<string>();
  for (const match of text.matchAll(SLACK_MENTION)) {
    if (!code.some(([start, end]) => match.index >= start && match.index < end)) {
      ids.add(match[1]);
    }
  }
  return [...ids];
}

export function slackCommandText(text: string, selfIds: Set<string>): string | undefined {
  let rest = text.trimStart();
  while (true) {
    const mention = /^<@([UWB][A-Z0-9]+)(?:\|[^>\n]+)?>/.exec(rest);
    if (!mention || !selfIds.has(mention[1])) break;
    rest = rest.slice(mention[0].length).trimStart();
  }
  if (/^![a-z0-9][a-z0-9-]*(?=\s|$)/.test(rest)) return `/${rest.slice(1)}`;
  return rest === text.trimStart() ? undefined : rest;
}

export function decodeSlackText(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, (entity) => (
    entity === "&amp;" ? "&" : entity === "&lt;" ? "<" : ">"
  ));
}

/** Leave room for a continued code fence and Slack's 12,000-character limit. */
export function slackMarkdownChunks(text: string): string[] {
  const chunks = chunkText(text, 11_000);
  let fence: { marker: string; opener: string } | undefined;
  return chunks.map((chunk, index) => {
    const opener = fence?.opener;
    for (const line of chunk.split("\n")) {
      const match = /^[ \t]*(`{3,32}|~{3,32})([^`~\r\n]{0,200})$/.exec(line);
      if (!match) continue;
      const [, marker, suffix] = match;
      if (!fence) {
        fence = { marker, opener: marker + suffix };
      } else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !suffix.trim()) {
        fence = undefined;
      }
    }
    const prefix = opener ? opener + "\n" : "";
    const suffix = fence && index < chunks.length - 1 ? "\n" + fence.marker : "";
    return prefix + chunk + suffix;
  });
}

export type SlackContentBlock =
  | { type: "markdown"; text: string }
  | ({ type: "image"; alt_text: string } & ({ image_url: string } | { slack_file: { id: string } }));

/** Preserve the order of prose, public image URLs and private Slack uploads. */
export async function slackMessageBlocks(
  text: string, uploadImage: (file: string) => Promise<string | undefined>,
): Promise<SlackContentBlock[][]> {
  const parts: SlackContentBlock[] = [];
  const addMarkdown = (value: string) => {
    if (!value.trim()) return;
    for (const chunk of slackMarkdownChunks(value)) parts.push({ type: "markdown", text: chunk });
  };
  const { refs, skipped } = scanImages(text);
  const images = [...refs, ...skipped.filter((ref) => ref.reason === "remote")]
    .sort((a, b) => a.start - b.start);
  let cursor = 0;
  let pending = "";
  for (const ref of images) {
    const alt = ref.alt.trim().slice(0, 2000);
    const alt_text = alt || "Image";
    let block: SlackContentBlock;
    if ("reason" in ref) {
      const url = URL.parse(ref.path);
      if (!url?.hostname || !["http:", "https:"].includes(url.protocol) ||
          url.username || url.password || url.href.length > 3000) continue;
      block = { type: "image", image_url: url.href, alt_text };
    } else {
      if (!/\.(?:png|jpe?g|gif)$/i.test(ref.path)) continue;
      const id = await uploadImage(ref.path);
      if (!id) {
        pending += text.slice(cursor, ref.start) + (alt ? `Image: ${alt}` : "Image");
        cursor = ref.end;
        continue;
      }
      block = { type: "image", slack_file: { id }, alt_text };
    }
    addMarkdown(pending + text.slice(cursor, ref.start));
    pending = "";
    parts.push(block);
    cursor = ref.end;
  }
  addMarkdown(pending + text.slice(cursor));

  const messages: SlackContentBlock[][] = [];
  let batch: SlackContentBlock[] = [];
  let markdownLength = 0;
  for (const part of parts) {
    const length = part.type === "markdown" ? part.text.length : 0;
    // Reserve one block for mentions and keep all Markdown within Slack's limit.
    if (batch.length >= 49 || markdownLength + length > 12_000) {
      messages.push(batch);
      batch = [];
      markdownLength = 0;
    }
    batch.push(part);
    markdownLength += length;
  }
  if (batch.length) messages.push(batch);
  return messages;
}
