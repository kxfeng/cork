import { enqueueCommand } from "../daemon/command-spool.js";
import { listSessions } from "../session/store.js";
import { chatRecord, checkLink, checkUnlink, type LinkRecord } from "../session/links.js";

export interface LinkDeps {
  records: () => LinkRecord[];
  enqueue: (cmd: string, args: Record<string, unknown>) => string;
  sleep: (ms: number) => Promise<void>;
  /** How long to wait for the daemon to apply the change. */
  timeoutMs: number;
}

const defaultDeps: LinkDeps = {
  records: listSessions,
  enqueue: enqueueCommand,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timeoutMs: 10_000,
};

const POLL_MS = 200;

/**
 * The daemon owns the records, so the CLI hands it the change, then watches
 * the record until it shows — the model running this needs to know it worked,
 * and the spool carries nothing back. The same rules are checked first, so a
 * refusal comes with its reason; one the daemon makes on its own (something
 * changed in between) shows as the change never landing.
 */
async function applied(
  deps: LinkDeps,
  channel: string,
  chatId: string,
  done: (linkTo: string | undefined) => boolean
): Promise<boolean> {
  const deadline = Date.now() + deps.timeoutMs;
  while (Date.now() < deadline) {
    if (done(chatRecord(deps.records(), channel, chatId)?.meta.linkTo)) return true;
    await deps.sleep(POLL_MS);
  }
  return false;
}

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
  deps.enqueue("link_chat", { channel: opts.channel, chatId: opts.chat, to: opts.to });
  if (!(await applied(deps, opts.channel, opts.chat, (l) => l === opts.to))) {
    console.error("not linked: cork did not apply it — is the daemon running? see ~/.cork/logs/cork.log");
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
  deps.enqueue("unlink_chat", { channel: opts.channel, chatId: opts.chat });
  if (!(await applied(deps, opts.channel, opts.chat, (l) => !l))) {
    console.error("not unlinked: cork did not apply it — is the daemon running? see ~/.cork/logs/cork.log");
    return 1;
  }
  const key = chatRecord(deps.records(), opts.channel, opts.chat)?.key;
  console.log(`unlinked ${opts.chat}: its own session ${key} is starting`);
  return 0;
}
