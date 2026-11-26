import { enqueueCommand, newResultId, takeCommandResult } from "../daemon/command-spool.js";
import { listSessions } from "../session/store.js";
import { chatRecord, checkLink, checkUnlink, type LinkRecord } from "../session/links.js";

export interface LinkDeps {
  records: () => LinkRecord[];
  enqueue: (cmd: string, args: Record<string, unknown>) => string;
  /** The daemon's answer to the command with this result id, once written. */
  result: (id: string) => { ok: boolean; error?: string } | undefined;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for the daemon's answer. */
  timeoutMs: number;
}

export const defaultDeps: LinkDeps = {
  records: listSessions,
  enqueue: enqueueCommand,
  result: takeCommandResult,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs: 15_000,
};

const POLL_MS = 200;

/**
 * Hand the change to the daemon, which owns the records, and wait for its
 * answer — the model running this needs to know whether it worked, and why
 * not. The rules are checked here first against the records on disk, so most
 * refusals need no daemon at all; the daemon checks again (and asks the
 * channel whether a chat it has never seen is a direct message).
 */
export async function ask(
  deps: LinkDeps,
  cmd: string,
  args: Record<string, unknown>
): Promise<{ ok: boolean; error?: string } | undefined> {
  const resultId = newResultId();
  deps.enqueue(cmd, { ...args, resultId });
  const deadline = Date.now() + deps.timeoutMs;
  while (Date.now() < deadline) {
    const res = deps.result(resultId);
    if (res) return res;
    await deps.sleep(POLL_MS);
  }
  return undefined;
}

export const NO_ANSWER = "cork did not answer — is the daemon running? see ~/.cork/logs/cork.log";

function nameOf(records: LinkRecord[], key: string): string {
  const meta = records.find((r) => r.key === key)?.meta;
  return meta?.chatName && meta.chatName !== meta.chatId ? meta.chatName : key;
}

/** `cork link`: exit code, 0 when the chat is linked. */
export async function linkCommand(
  opts: { channel: string; chat: string; to: string },
  deps: LinkDeps = defaultDeps
): Promise<number> {
  const records = deps.records();
  const check = checkLink(records, opts.channel, opts.chat, opts.to);
  if (!check.ok) {
    console.error(`cannot link: ${check.error}`);
    return 1;
  }
  const res = await ask(deps, "link_chat", { channel: opts.channel, chatId: opts.chat, to: opts.to });
  if (!res?.ok) {
    console.error(`cannot link: ${res?.error ?? NO_ANSWER}`);
    return 1;
  }
  console.log(`linked ${opts.chat} → ${opts.to} (${nameOf(records, opts.to)})`);
  return 0;
}

/** `cork unlink`: exit code, 0 when the chat has its own session again. */
export async function unlinkCommand(
  opts: { channel: string; chat: string },
  deps: LinkDeps = defaultDeps
): Promise<number> {
  const check = checkUnlink(deps.records(), opts.channel, opts.chat);
  if (!check.ok) {
    console.error(`cannot unlink: ${check.error}`);
    return 1;
  }
  const res = await ask(deps, "unlink_chat", { channel: opts.channel, chatId: opts.chat });
  if (!res?.ok) {
    console.error(`cannot unlink: ${res?.error ?? NO_ANSWER}`);
    return 1;
  }
  const key = chatRecord(deps.records(), opts.channel, opts.chat)?.key;
  console.log(`unlinked ${opts.chat}: its own session ${key} is starting`);
  return 0;
}
