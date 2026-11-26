import { ask, defaultDeps, NO_ANSWER, type LinkDeps } from "./link.js";

interface AllowsAnswer {
  ok: boolean;
  error?: string;
  added?: string[];
  removed?: string[];
  unchanged?: string[];
}

/**
 * `cork allow` / `cork disallow`: who may talk to the bot in one chat, changed
 * by the daemon in memory so it holds from the chat's next message. Posts
 * nothing to the chat; the daemon logs the change. Exit code 0 when done.
 */
export async function allowCommand(
  verb: "allow" | "disallow",
  opts: { channel: string; chat: string; ids: string[] },
  deps: LinkDeps = defaultDeps
): Promise<number> {
  const ids = [...new Set(opts.ids.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) {
    console.error(`cannot ${verb}: name at least one open id, or *`);
    return 1;
  }
  const res = (await ask(deps, "chat_allows", {
    channel: opts.channel,
    chatId: opts.chat,
    ...(verb === "allow" ? { add: ids } : { remove: ids }),
    by: process.env.CORK_SESSION_KEY,
  })) as AllowsAnswer | undefined;
  if (!res?.ok) {
    console.error(`cannot ${verb}: ${res?.error ?? NO_ANSWER}`);
    return 1;
  }
  const changed = (verb === "allow" ? res.added : res.removed) ?? [];
  const done = verb === "allow" ? "allowed" : "disallowed";
  const parts = [];
  if (changed.length) parts.push(`${done} in ${opts.chat}: ${changed.join(", ")}`);
  if (res.unchanged?.length) parts.push(`already ${done}: ${res.unchanged.join(", ")}`);
  console.log(parts.join(" · "));
  return 0;
}
