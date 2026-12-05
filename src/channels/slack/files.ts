import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FilesInfoResponse, WebClient } from "@slack/web-api";
import { getLogger } from "../../logger.js";
import { scanImages } from "../markdown.js";
import { isSlackTimestamp, slackMessageId, type SlackFile } from "./message.js";

const logger = getLogger("slack");
const MEDIA_DIR = path.join(os.tmpdir(), "cork-media");
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

export function slackReplyFiles(content: string, files: string[]): { text: string; files: string[] } {
  const refs = scanImages(content).refs;
  let text = content;
  for (const ref of refs.slice().reverse()) {
    text = text.slice(0, ref.start) + text.slice(ref.end);
  }
  return { text: text.trim(), files: [...new Set([...refs.map((ref) => ref.path), ...files])] };
}

export async function uploadSlackFile(
  client: WebClient, chatId: string, filePath: string, threadTs?: string
): Promise<string> {
  const args = {
    channel_id: chatId,
    file: filePath,
    filename: path.basename(filePath),
  };
  const result = await client.filesUploadV2(threadTs ? { ...args, thread_ts: threadTs } : args);
  const file = result.files.flatMap((entry) => entry.files ?? [])[0];
  if (!file?.id) throw new Error("Slack did not return an uploaded file ID.");
  const shares: NonNullable<FilesInfoResponse["file"]>["shares"] = file.shares;
  let ts = shares?.public?.[chatId]?.[0]?.ts ?? shares?.private?.[chatId]?.[0]?.ts;
  if (!ts) {
    try {
      const shared = (await client.files.info({ file: file.id })).file?.shares;
      ts = shared?.public?.[chatId]?.[0]?.ts ?? shared?.private?.[chatId]?.[0]?.ts;
    } catch {
      // The share may not be indexed yet. The file ID still confirms the upload.
    }
  }
  return ts && isSlackTimestamp(ts) ? slackMessageId(chatId, ts) : file.id;
}

function safeFileName(name: string): string {
  return (name.split(/[\\/]/).pop() ?? "").replace(/[^\p{L}\p{N}._-]/gu, "_")
    .replace(/^\.+/, "").slice(-120) || "attachment";
}

async function downloadSlackFile(file: SlackFile, token: string, client: WebClient): Promise<string> {
  if (!file.id) throw new Error("Slack attachment has no file ID.");
  if (!file.url_private_download && !file.url_private) {
    file = (await client.files.info({ file: file.id })).file ?? file;
  }
  const url = new URL(file.url_private_download ?? file.url_private ?? "");
  if (url.protocol !== "https:" || url.hostname !== "files.slack.com" || url.port || url.username || url.password) {
    throw new Error("Unsupported Slack attachment URL.");
  }
  if ((file.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error("Slack attachment exceeds the download limit.");
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok || !response.body) throw new Error(`Slack attachment download returned HTTP ${response.status}.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) throw new Error("Slack attachment exceeds the download limit.");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  await fs.mkdir(MEDIA_DIR, { recursive: true });
  const dir = await fs.mkdtemp(path.join(MEDIA_DIR, "slack-"));
  const name = safeFileName(file.name ?? "attachment");
  const destination = path.join(dir, name);
  await fs.writeFile(destination, Buffer.concat(chunks, size), { mode: 0o600 });
  const kind = file.mimetype?.startsWith("image/") ? "!" : "";
  return `${kind}[${name}](<${destination}>)`;
}

export async function describeSlackFiles(
  files: SlackFile[], token: string, client: WebClient
): Promise<string[]> {
  const descriptions: string[] = [];
  for (const file of files) {
    try {
      descriptions.push(await downloadSlackFile(file, token, client));
    } catch (err) {
      logger.warn("Slack attachment unavailable", { fileId: file.id, error: (err as Error).message });
      descriptions.push(`[Attachment unavailable: ${safeFileName(file.name ?? "attachment")}]`);
    }
  }
  return descriptions;
}
