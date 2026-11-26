import type { SessionMeta } from "./store.js";

/**
 * Chat links: a chat whose messages go to another chat's session.
 *
 * A link is a property of the linked chat — "where this chat's messages go" —
 * so it lives on that chat's own record as `linkTo`, next to the settings that
 * keep applying to it (mention rule, allows, name). The record never starts a
 * Claude of its own while the link is set. The target is a cork session id,
 * not a chat id: one chat can hold several sessions (its threads), and the id
 * does not change across `/new`.
 *
 * One level only. A linked chat cannot be a target, a target cannot itself be
 * linked, and a direct message is never linked: it is the place an owner talks
 * to the session that handles the linked chats. A target is a chat's own
 * session, never one of its threads'. Both ends are on the same
 * channel, so a reply always leaves through the channel the chat lives on.
 *
 * The checks are here, apart from the manager, because the CLI runs them
 * against the records on disk to refuse a bad link with a reason, and the
 * daemon runs them again before applying it.
 */

export interface LinkRecord {
  key: string;
  meta: SessionMeta;
}

export type LinkCheck = { ok: true } | { ok: false; error: string };

function channelOf(meta: SessionMeta): string {
  return meta.channel ?? "lark";
}

/** The chat's own record — the whole-chat one, never a thread's. */
export function chatRecord(
  records: LinkRecord[],
  channel: string,
  chatId: string
): LinkRecord | undefined {
  return records.find(
    (r) => channelOf(r.meta) === channel && r.meta.chatId === chatId && !r.meta.threadId
  );
}

export function checkLink(
  records: LinkRecord[],
  channel: string,
  chatId: string,
  to: string
): LinkCheck {
  const target = records.find((r) => r.key === to);
  if (!target) return { ok: false, error: `no session ${to}` };
  // A thread's session cannot be a target: a thread record never carries a
  // link, so its chat could be linked away while it kept serving others —
  // two levels after all.
  if (target.meta.threadId) {
    return { ok: false, error: `session ${to} is a thread's; link to a chat's own session` };
  }
  if (target.meta.linkTo) {
    return { ok: false, error: `session ${to} belongs to a chat that is itself linked` };
  }
  if (channelOf(target.meta) !== channel) {
    return { ok: false, error: `session ${to} is on ${channelOf(target.meta)}, not ${channel}` };
  }
  if (target.meta.chatId === chatId) {
    return { ok: false, error: `session ${to} is this chat's own` };
  }
  const own = chatRecord(records, channel, chatId);
  if (own) {
    if (own.meta.chatType === "p2p") {
      return { ok: false, error: "a direct message cannot be linked" };
    }
    if (own.meta.linkTo === to) return { ok: false, error: `already linked to ${to}` };
    const into = records.filter((r) => r.meta.linkTo === own.key);
    if (into.length) {
      return {
        ok: false,
        error: `other chats are linked to this chat (${into.map((r) => r.meta.chatId).join(", ")}); unlink them first`,
      };
    }
  }
  return { ok: true };
}

export function checkUnlink(
  records: LinkRecord[],
  channel: string,
  chatId: string
): LinkCheck {
  const own = chatRecord(records, channel, chatId);
  if (!own?.meta.linkTo) return { ok: false, error: `${chatId} is not linked` };
  return { ok: true };
}

/** The chats whose messages go to this session. */
export function linkedInto(records: LinkRecord[], key: string): LinkRecord[] {
  return records.filter((r) => r.meta.linkTo === key);
}
