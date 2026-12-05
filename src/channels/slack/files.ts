import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FilesInfoResponse, WebClient } from "@slack/web-api";
import { getLogger } from "../../logger.js";
import { isSlackTimestamp, slackMessageId, type SlackFile } from "./message.js";

const logger = getLogger("slack");
const MEDIA_DIR = path.join(os.tmpdir(), "cork-media");
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

async function uploadSlackFileRecord(
  client: WebClient, filePath: string, destination?: { channel_id: string; thread_ts?: string },
) {
  const args = { file: filePath, filename: path.basename(filePath) };
  const result = await client.filesUploadV2(destination ? { ...args, ...destination } : args);
  const file = result.files.flatMap((entry) => entry.files ?? [])[0];
  if (!file?.id) throw new Error("Slack did not return an uploaded file ID.");
  return { id: file.id, shares: file.shares };
}

export async function uploadSlackInlineImage(client: WebClient, filePath: string): Promise<string> {
  // Don't share the file in a channel here: that would create a second post.
  // The reply's image block references the private upload by its file ID.
  return (await uploadSlackFileRecord(client, filePath)).id;
}

export async function uploadSlackFile(
  client: WebClient, chatId: string, filePath: string, threadTs?: string
): Promise<string> {
  const file = await uploadSlackFileRecord(client, filePath, {
    channel_id: chatId, ...(threadTs ? { thread_ts: threadTs } : {}),
  });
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
