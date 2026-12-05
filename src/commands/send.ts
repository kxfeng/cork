import fs from "node:fs";
import { resolveWorkspacePath } from "../config/loader.js";
import { enqueueCommand } from "../daemon/command-spool.js";

export interface SendOpts {
  channel: string;
  chat: string;
  text?: string;
  files?: string[];
  at?: string[];
}

/**
 * Send a cork-initiated message to a chat via the daemon — the new-chat flow
 * uses this to post the greeting "@owner …" as the bot. `at` open ids are
 * rendered as real @mentions on Lark.
 *
 * Fire-and-forget: enqueues the command and returns. If the daemon is down the
 * command is discarded at its next startup (see command-spool.ts).
 */
export function sendCommand(opts: SendOpts): void {
  const files = opts.files?.filter((file) => file.trim()).map(resolveWorkspacePath);
  if (!opts.text?.trim() && !files?.length) {
    throw new Error("Provide --text or --files.");
  }
  for (const file of files ?? []) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Attachment is not a regular file: ${file}`);
    }
  }
  const id = enqueueCommand("send_message", {
    channel: opts.channel,
    chatId: opts.chat,
    text: opts.text,
    at: opts.at,
    files,
  });
  console.log(`queued send_message (${id}) to ${opts.channel}:${opts.chat}`);
}
