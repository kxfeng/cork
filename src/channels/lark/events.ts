import * as lark from "@larksuiteoapi/node-sdk";
import { createSdkLogger } from "./client.js";
import { answerFromCallback, fillCommand, menuCallbackValue, requestCallbackValue } from "./request-card.js";
import type { Dispatcher, IncomingMessage, MentionRef } from "../types.js";
import type { LarkChannelConfig } from "../../config/schema.js";
import { getLogger } from "../../logger.js";
import { formatMergeForward, formatThreadSeed } from "./merge-forward.js";
import { parseMessageContent } from "./content.js";
import { mentionsSelf, stripLeadingSelfMention } from "./mentions.js";
import { lookupName, nameMentions, NAME_TTL_MS } from "./names.js";
import { formatLeafContent, wrapAsMessage, formatTime } from "./message-format.js";

const logger = getLogger("lark-events");

// Deduplication cache: message_id -> timestamp. Map iteration follows insertion
// order, so the oldest key is always the first entry — cheap FIFO eviction.
const seenMessages = new Map<string, number>();
const DEDUP_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours, covers Lark's long-interval replays
const DEDUP_MAX_ENTRIES = 5000;

// Chat name cache: chat_id -> { name, fetched at }. Held for an hour, so a group
// renamed in Lark stops showing its old title in `cork status` and the web view
// without waiting for a restart. Nothing pushes a rename at us, so this TTL is
// the only bound on how stale a title can get.
const chatNameCache = new Map<string, { name: string; at: number }>();


// Startup time: drop messages that predate cork startup (reconnect replay batch).
const startupTime = Date.now();
const STALE_THRESHOLD_MS = 30_000; // 30 seconds grace period

// Messages whose createTime is older than this are considered no longer
// relevant (e.g. Lark replayed a long-ago message after a network hiccup).
const OLD_MESSAGE_THRESHOLD_MS = 5 * 60 * 1000;
// Debounce window before emitting the "discarded N stale messages" notice, so a
// burst of replayed events collapses into a single reply.
const STALE_NOTICE_DEBOUNCE_MS = 2000;

function isDuplicate(messageId: string): boolean {
  const now = Date.now();
  if (seenMessages.has(messageId)) return true;
  // FIFO eviction: drop oldest entries once we exceed capacity or they expire.
  if (seenMessages.size >= DEDUP_MAX_ENTRIES) {
    const oldestKey = seenMessages.keys().next().value;
    if (oldestKey !== undefined) seenMessages.delete(oldestKey);
  }
  // Opportunistic TTL sweep of head entries (they're the oldest in insertion order).
  for (const [id, ts] of seenMessages) {
    if (now - ts <= DEDUP_TTL_MS) break;
    seenMessages.delete(id);
  }
  seenMessages.set(messageId, now);
  return false;
}

interface StaleBuffer {
  count: number;
  lastMessageId: string;
  timer: NodeJS.Timeout;
}
const staleBuffers = new Map<string, StaleBuffer>();

function enqueueStaleNotice(
  ctx: LarkEventContext,
  chatId: string,
  messageId: string
): void {
  const existing = staleBuffers.get(chatId);
  if (existing) {
    clearTimeout(existing.timer);
    existing.count += 1;
    existing.lastMessageId = messageId;
    existing.timer = setTimeout(() => flushStaleNotice(ctx, chatId), STALE_NOTICE_DEBOUNCE_MS);
    return;
  }
  const buf: StaleBuffer = {
    count: 1,
    lastMessageId: messageId,
    timer: setTimeout(() => flushStaleNotice(ctx, chatId), STALE_NOTICE_DEBOUNCE_MS),
  };
  staleBuffers.set(chatId, buf);
}

async function flushStaleNotice(ctx: LarkEventContext, chatId: string): Promise<void> {
  const buf = staleBuffers.get(chatId);
  if (!buf) return;
  staleBuffers.delete(chatId);
  // For the owner only: a public group has no use for cork's downtime.
  if (ctx.dispatcher.ownerNoticesIn && !ctx.dispatcher.ownerNoticesIn("lark", chatId)) {
    logger.info("stale notice not posted: chat has no ownerNotices", { chatId, count: buf.count });
    return;
  }
  const text = `⏱️ Discarded ${buf.count} stale message${buf.count > 1 ? "s" : ""} from offline period. Please resend if you still need them.`;
  try {
    await ctx.channel.sendReply(chatId, text);
  } catch (err) {
    logger.warn("failed to send stale-notice reply", { err, chatId });
  }
}

export function clearStaleBuffers(): void {
  for (const buf of staleBuffers.values()) clearTimeout(buf.timer);
  staleBuffers.clear();
}

export interface LarkEventContext {
  config: LarkChannelConfig;
  /** How long a message waits for a later one quoting it; QUOTE_WAIT_MS unless set. */
  quoteWaitMs?: number;
  dispatcher: Dispatcher;
  channel: import("./index.js").LarkChannel;
  resolveSessionKey?: (channel: string, chatId: string, threadId?: string) => string;
}

/**
 * Clean up after a chat cork can no longer reach. Best-effort by design: this
 * runs on an event nobody is waiting for, and a failure here must not take the
 * event loop — or the WebSocket — down with it.
 */
function handleChatGone(
  ctx: LarkEventContext,
  data: any,
  reason: string
): void {
  const chatId = data?.chat_id;
  if (!chatId) {
    logger.warn("chat-gone event without a chat_id", { reason });
    return;
  }
  try {
    const keys = ctx.dispatcher.destroyChatSessions?.("lark", chatId) ?? [];
    logger.info("cleaned up sessions for gone chat", {
      chatId,
      reason,
      destroyed: keys.length,
    });
  } catch (err) {
    logger.error("failed to clean up gone chat", { chatId, reason, err });
  }
}

/**
 * A click on a menu card (see menuCard): run its command as if the person had
 * typed it in that chat, and turn the card into what was chosen. Only owners'
 * clicks run anything — commands are theirs alone.
 */
export function handleMenuCallback(ctx: LarkEventContext, data: any): Record<string, unknown> | undefined {
  const v = menuCallbackValue(data?.action?.value);
  if (!v) return undefined;
  const operator = data?.operator?.open_id;
  const chatId = data?.context?.open_chat_id;
  if (!operator || !ctx.config.owners.includes(operator)) {
    return { toast: { type: "error", content: "Only the owner can do this." } };
  }
  if (!chatId) return { toast: { type: "error", content: "This card has lost its chat." } };
  if (v.cancel) {
    const id: string | undefined = data?.context?.open_message_id;
    if (id) {
      void ctx.channel
        .settleMenu(id, v.title ?? "", "⏹ Cancelled", { command: "" })
        .catch((err) => logger.warn("menu not settled", { err: (err as Error).message }));
    }
    return { toast: { type: "info", content: "Cancelled" } };
  }
  const cmd = v.form ? fillCommand(v.cmd, data?.action?.form_value) : v.cmd;
  const menuId: string | undefined = data?.context?.open_message_id;
  const message: IncomingMessage = {
    channel: "lark",
    chatId,
    chatType: "group",
    messageId: `card-${menuId ?? Date.now()}`,
    senderId: operator,
    text: cmd,
    commandText: cmd,
    fromOwner: true,
    ...(menuId
      ? { menu: { messageId: menuId, title: v.title ?? v.label, command: v.cmd, ...(v.form ? { values: data?.action?.form_value ?? {} } : {}) } }
      : {}),
  };
  // Not awaited: the callback has to be answered within seconds.
  void ctx.dispatcher.handleMessage(ctx.channel, message).catch((err) =>
    logger.warn("menu command failed", { cmd, err: (err as Error).message })
  );
  logger.info("menu choice", { cmd });
  // No card here: the command's reply takes the menu's place when it lands.
  return { toast: { type: "success", content: v.label } };
}

/** Answer a request from a card click, and return the card's next state. */
export function handleRequestCallback(ctx: LarkEventContext, data: any): Record<string, unknown> | undefined {
  const v = requestCallbackValue(data?.action?.value);
  if (!v) return undefined;
  const toast = (type: "success" | "error" | "info", content: string) => ({ toast: { type, content } });
  const operator = data?.operator?.open_id;
  if (!operator || !ctx.config.owners.includes(operator)) {
    logger.info("request card click from someone who is not an owner", { requestId: v.r });
    return toast("error", "Only the owner can answer this.");
  }
  const request = ctx.dispatcher.pendingRequest?.(v.k, v.r) ?? null;
  if (!request) {
    return toast("info", "This is no longer waiting for an answer.");
  }
  const answer = answerFromCallback(request, v, data?.action?.form_value);
  if ("error" in answer) return toast("error", answer.error);
  if (!ctx.dispatcher.answerRequest?.(v.k, v.r, answer)) {
    return toast("info", "This is no longer waiting for an answer.");
  }
  logger.info("request answered from a card", { requestId: v.r, cancel: "cancel" in answer });
  // No card here: the daemon settles it when the answer lands (settleRequest).
  return toast("success", "cancel" in answer ? "Cancelled" : "Answered");
}

export function createEventDispatcher(ctx: LarkEventContext): lark.EventDispatcher {
  // The SDK's own warnings (an event with no handler, say) go to cork's log.
  const dispatcher = new lark.EventDispatcher({ logger: createSdkLogger() });

  let handlerCallCount = 0;

  dispatcher.register({
    // A click on a request card (see request-card.ts). Arrives over the same
    // long connection; what this returns goes back as the callback's response
    // and replaces the card.
    "card.action.trigger": async (data: any) => {
      ctx.channel.markEventReceived();
      return handleMenuCallback(ctx, data) ?? handleRequestCallback(ctx, data);
    },
    "im.message.receive_v1": async (data: any) => {
      ctx.channel.markEventReceived();
      const callId = ++handlerCallCount;
      const msgId = data?.message?.message_id || "unknown";
      logger.debug("handler invoked by SDK", { callId, messageId: msgId });
      try {
        await handleMessageEvent(ctx, data);
      } catch (err) {
        logger.error("error handling lark message event", { err, callId });
      }
    },
    // The chat is gone — disbanded, or the bot was removed from it. Either way
    // nobody can reach its sessions again, so tear them down instead of leaving
    // a Claude process and a tmux pane running for a chat that no longer exists.
    "im.chat.disbanded_v1": async (data: any) => {
      ctx.channel.markEventReceived();
      handleChatGone(ctx, data, "disbanded");
    },
    "im.chat.member.bot.deleted_v1": async (data: any) => {
      ctx.channel.markEventReceived();
      handleChatGone(ctx, data, "bot removed");
    },
    // Register no-op handlers to suppress Lark SDK warnings.
    // They still count as liveness signals for the watchdog.
    "im.message.message_read_v1": async () => { ctx.channel.markEventReceived(); },
    "im.message.reaction.created_v1": async () => { ctx.channel.markEventReceived(); },
    "im.message.reaction.deleted_v1": async () => { ctx.channel.markEventReceived(); },
  });

  return dispatcher;
}

function truncate(text: string, maxLen = 80): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + "...";
}

function formatCreateTime(ms: number): string {
  if (ms <= 0) return "unknown";
  return new Date(ms).toISOString();
}

/**
 * Whether the sender may use this bot.
 *
 * An empty list means nobody, not everybody. The reverse reading used to be
 * the rule here, and it turned a failed owner lookup during setup into a bot
 * that answered the entire tenant — running Claude in bypassPermissions mode,
 * with no second gate behind this one. Telegram has always read it this way
 * ("Empty = nobody paired yet"); Lark was the outlier.
 *
 * Callers must distinguish the two rejections: an empty list is a setup that
 * never finished, while a non-empty one that excludes the sender is a plain
 * no. They are told apart by `owners.length`, and answered differently.
 */
function isOwner(senderId: string, owners: string[]): boolean {
  return owners.includes(senderId);
}

/** This message's mentions as the model and the commands see them. */
function mentionRefs(
  mentions: Array<{ id?: unknown; name?: string }>,
  selfIds: string[]
): MentionRef[] | undefined {
  const out: MentionRef[] = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    const id =
      typeof m.id === "string" ? m.id : (m.id as { open_id?: string } | undefined)?.open_id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ name: m.name || id, id, ...(selfIds.includes(id) ? { self: true } : {}) });
  }
  return out.length ? out : undefined;
}

/**
 * Whether a sender may talk to the bot in this chat at all: an owner, someone
 * on the allows list (`"*"` is anyone), or someone `/allow` let into this
 * chat. Unless allowsRequireOwnerInGroup is off, the last two only in a group,
 * one an owner is in, and `"*"` only in one of fewer than
 * allowsAnyoneMaxMembers — as far as Lark says: when it does not answer,
 * allows alone decides. Only owners may also command
 * it — see IncomingMessage.fromOwner.
 */
async function isAdmitted(
  ctx: LarkEventContext,
  senderId: string,
  chatId: string,
  chatType: "p2p" | "group"
): Promise<boolean> {
  const config = ctx.config;
  if (isOwner(senderId, config.owners)) return true;
  const allows = config.allows ?? [];
  const chatAllows = ctx.dispatcher.getAllows?.("lark", chatId) ?? [];
  const named = allows.includes(senderId) || chatAllows.includes(senderId);
  // `"*"` in a chat's own list opens that chat alone, under the same rules.
  if (!named && !allows.includes("*") && !chatAllows.includes("*")) return false;
  if (config.allowsRequireOwnerInGroup === false) return true;
  if (chatType !== "group") return false;
  const owners = await chatOwners(ctx, chatId);
  if (!owners) return true;
  if (!owners.hasAny) return false;
  // In a bigger group the owner cannot keep an eye on everyone who may talk to it.
  return named || owners.members < (config.allowsAnyoneMaxMembers ?? 100);
}

// chat_id -> its owner membership and when that was asked. Within the TTL an
// entry answers; past it the message waits for Lark again, so an owner who
// left is noticed by the first message after, not the one after that. When
// Lark does not answer, the message goes by allows alone and the entry is
// asked about again next time. Messages arriving together share one request.
const chatOwnersCache = new Map<string, { hasAny: boolean; members: number; at: number }>();
const chatOwnersRefreshing = new Map<string, Promise<{ hasAny: boolean; members: number } | undefined>>();
const CHAT_OWNERS_TTL_MS = 15 * 60 * 1000;

/** A chat's owner membership, or undefined when Lark did not say. */
async function chatOwners(
  ctx: LarkEventContext,
  chatId: string
): Promise<{ hasAny: boolean; members: number } | undefined> {
  const cached = chatOwnersCache.get(chatId);
  if (cached && Date.now() - cached.at < CHAT_OWNERS_TTL_MS) return cached;
  const inFlight = chatOwnersRefreshing.get(chatId);
  if (inFlight) return inFlight;
  const ask = (async () => {
    try {
      const got = await ctx.channel.chatOwners(chatId);
      if (got === "denied") {
        void ctx.channel.noticeMissingMembersScope();
        return undefined;
      }
      if (got) chatOwnersCache.set(chatId, { ...got, at: Date.now() });
      return got;
    } catch {
      return undefined;
    } finally {
      chatOwnersRefreshing.delete(chatId);
    }
  })();
  chatOwnersRefreshing.set(chatId, ask);
  return ask;
}

/**
 * What to tell someone the bot will not serve.
 *
 * The two rejections are different situations and get different text. With an
 * allowlist configured, the sender simply is not on it — nothing they can act
 * on, so say only that. With none configured, setup never finished, and the
 * person reading this is most likely the operator: hand them their own id and
 * the command that uses it, so the message is the fix rather than a dead end.
 */
function rejectionNotice(owners: string[], senderId: string): string {
  if (owners.length > 0) {
    return "⚠️ This bot only responds to authorized users.";
  }
  // Owners are granted by editing the config and nothing else, so that is the
  // fix to hand over.
  return (
    "⚠️ No owners are configured, so this bot cannot verify anyone.\n" +
    `Your ID: ${senderId}\n` +
    "If you are the owner, add it to channels.lark.owners in ~/.cork/config.json, then run:  cork restart"
  );
}

/**
 * When each sender was last told they are not authorized.
 *
 * Holds only the senders still inside the cooldown. Past that point an entry
 * decides nothing — an expired timestamp and a missing one both mean "say it"
 * — so entries are dropped as they expire and the map stays the size of the
 * last ten minutes rather than of the process's whole life.
 */
/**
 * "Forward with a comment" arrives as two messages: the forwarded one, and the
 * comment quoting it — created ~200ms apart, delivered by Lark in either order
 * and up to ~0.9s apart, then finished by cork in whatever order their content
 * takes to fetch. Each became its own turn, the first one a pointless one: the
 * comment's quote already carries all of it.
 *
 * So a message is handed on no sooner than QUOTE_WAIT_MS after it arrived, and
 * dropped if by then a message from the same person in the same chat has quoted
 * it. The quote is noted as the quoting message's event arrives, from its own
 * `parent_id` — nothing waits for content — so it counts whichever arrives
 * first. Measured, the comment lands at most ~0.4s after the forward.
 * The wait costs nothing it did not already: handing on used to wait ~0.7s for
 * the ack reaction, which now runs alongside instead.
 *
 * Not in threads: a thread reply's parent is not rendered as a quote.
 */
export const QUOTE_WAIT_MS = 500;
const QUOTE_TTL_MS = 10_000;
const quotedRecently = new Map<string, number>();

function quoteKey(chatId: string, senderId: string, messageId: string): string {
  return `${chatId}|${senderId}|${messageId}`;
}

function noteQuote(chatId: string, senderId: string, parentId: string): void {
  const now = Date.now();
  for (const [k, at] of quotedRecently) {
    if (now - at >= QUOTE_TTL_MS) quotedRecently.delete(k);
  }
  quotedRecently.set(quoteKey(chatId, senderId, parentId), now);
}

function isQuoted(chatId: string, senderId: string, messageId: string): boolean {
  const at = quotedRecently.get(quoteKey(chatId, senderId, messageId));
  return at !== undefined && Date.now() - at < QUOTE_TTL_MS;
}

/** For tests. */
export function clearQuoteRecords(): void {
  quotedRecently.clear();
}

const refusalNoticeSent = new Map<string, number>();
const REFUSAL_NOTICE_COOLDOWN_MS = 10 * 60 * 1000;

// Cache of "is this thread rooted by the bot" per thread_id, so the @-gate
// resolves it with at most one fetchMessage per thread.
const threadBotRootedCache = new Map<string, boolean>();

/**
 * Whether a thread's root message was authored by this bot. Used to waive the
 * @bot requirement inside threads the bot itself started — the user replying in
 * such a thread is already addressing the bot. At most one fetch per thread.
 */
async function isThreadBotRooted(
  ctx: LarkEventContext,
  threadId: string,
  rootId: string
): Promise<boolean> {
  const cached = threadBotRootedCache.get(threadId);
  if (cached !== undefined) return cached;
  if (!rootId) return false;
  let rooted = false;
  try {
    const root = await ctx.channel.fetchMessage(rootId);
    if (root && root.senderType === "app") {
      rooted =
        root.senderId === ctx.channel.botAppId ||
        root.senderId === ctx.channel.botOpenId;
    }
  } catch (err) {
    logger.debug("failed to resolve thread root author", { err, threadId, rootId });
  }
  threadBotRootedCache.set(threadId, rooted);
  return rooted;
}

async function handleMessageEvent(
  ctx: LarkEventContext,
  data: any
): Promise<void> {
  const receivedAt = Date.now();
  const event = data;
  const message = event?.message;
  const sender = event?.sender;

  if (!message || !sender) {
    logger.warn("received message event without message or sender");
    return;
  }

  const senderId = sender.sender_id?.open_id || "";
  const chatId = message.chat_id || "";
  const chatType = message.chat_type === "p2p" ? "p2p" : "group";
  const messageId = message.message_id || "";
  const msgType = message.message_type || "";
  const createTime = parseInt(message.create_time || "0", 10);
  const mentions = message.mentions || [];
  // Lark stamps thread_id on any message that belongs to a thread (present on
  // the raw receive event even though the get/mget API omits it). Empty for
  // ordinary whole-chat messages → routes to the plain `lark_<chatId>` session.
  const threadId = message.thread_id || "";
  const corkSession = ctx.resolveSessionKey?.("lark", chatId, threadId) || "";

  // --- Early filtering (before content parsing, minimal logging) ---

  // Never answer ourselves.
  //
  // Lark does not push a bot its own messages today — measured over 944 received
  // events in a live group, not one came from an app — so this drops nothing
  // now. It is here because the cost of being wrong has no floor: a reply
  // arriving back as an event would be handed to the model, answered, and the
  // answer delivered to the chat for real, which arrives as another event.
  // Nothing in that loop gets tired and every turn of it is public.
  //
  // Matched on the open id alone. `senderId` is the sender's open id or nothing,
  // so comparing it against the app id would never fire, and an event carrying
  // no open id is already turned away by the owner check below — which compares
  // the same empty string against the allowlist.
  //
  // Only *our own* messages go. Another bot is a correspondent, not an echo: a
  // group can hold several and a message from one may be exactly what the user
  // wants read, so `sender_type === "app"` is not the test.
  if (senderId && senderId === ctx.channel.botOpenId) {
    logger.debug("dropping own message", { messageId, chatId, chatType });
    return;
  }

  // Deduplicate: Lark WebSocket delivers at-least-once
  if (messageId && isDuplicate(messageId)) {
    logger.debug("dropping duplicate message", { messageId, chatId, chatType });
    return;
  }

  // Reject stale messages (replayed after restart/reconnect)
  if (createTime > 0 && createTime < startupTime - STALE_THRESHOLD_MS) {
    logger.debug("dropping stale message", { messageId, chatId, chatType, age: startupTime - createTime });
    return;
  }

  // Supported message types
  const supportedTypes = new Set([
    "text", "post", "merge_forward", "image", "file",
    "audio", "media", "sticker", "interactive",
    "share_chat", "share_user", "location",
  ]);
  if (!supportedTypes.has(msgType)) {
    logger.debug("ignoring unsupported message type", { messageId, chatId, chatType, msgType });
    return;
  }

  // Both ids: a receive-event mention carries the bot's open id, a mention
  // read back over REST carries its app id (`cli_…`). Matching only one made
  // the @-gate miss half the cases.
  //
  // The open id is awaited rather than read: if startup failed to resolve it,
  // the app id alone cannot match a receive-event mention, and the @-gate would
  // quietly reject every message in every group that requires one.
  const botOpenId = await ctx.channel.ensureBotOpenId();
  const selfIds = [botOpenId, ctx.channel.botAppId].filter((v): v is string => !!v);
  const ownerCheck = isOwner(senderId, ctx.config.owners);
  const admitted = await isAdmitted(ctx, senderId, chatId, chatType);
  // mentionsSelf, not a local matcher: the @-gate and the text rendering
  // must agree on what "mentions me" means across both of Lark's id shapes.
  const mentioned = mentionsSelf(mentions, selfIds);

  // --- Access control ---
  // Identity first, addressing second. They answer different questions — "may
  // you use this bot" and "was this meant for me" — and keeping them in that
  // order means the thread lookup below is only paid for on behalf of someone
  // entitled to it.
  if (!admitted) {
    let noticeSent = false;
    // A DM is addressed to the bot by existing, so it always deserves an
    // answer. In a group, only a message that named the bot does: replying to
    // every passing remark would make the bot a nuisance in a chat it was
    // merely invited to.
    //
    // Only where the owner hears cork's notices: elsewhere the missing ack
    // already says the bot is not answering. With no owners configured the
    // notice is the setup instructions, and no chat has a record yet to ask.
    const told =
      ctx.config.owners.length === 0 ||
      !ctx.dispatcher.ownerNoticesIn ||
      ctx.dispatcher.ownerNoticesIn("lark", chatId);
    if ((chatType === "p2p" || mentioned) && told) {
      // At most one notice per sender per cooldown.
      //
      // The notice is for a person who can act on it, and a person needs to
      // read it once. Saying it again on their next message adds nothing, and
      // when the sender is another bot it is actively dangerous: two bots that
      // both answer refusals with a refusal trade the notice forever. That is
      // not hypothetical — it ran at four seconds a round for 37 turns, in a
      // group, in public, and stopped only because the other side went down.
      //
      // What set it off was adding an @ to this notice. Without one, the other
      // bot's group gate saw a message that did not name it and stayed quiet;
      // with one, every refusal read as addressed and earned a refusal back.
      // The @ is worth keeping — a notice that names nobody helps nobody — so
      // the loop is cut here instead, where it cannot come back through some
      // other door.
      //
      // Deliberately not "don't answer bots": the receive event's sender_type
      // does not say "app" for a bot — this exact loop kept running through a
      // build that checked for it — and a fix resting on a field nobody has
      // confirmed is how the loop got written in the first place. A cooldown
      // needs to know nothing about who is on the other end.
      const now = Date.now();
      const lastSent = refusalNoticeSent.get(senderId) ?? 0;
      if (now - lastSent >= REFUSAL_NOTICE_COOLDOWN_MS) {
        // Swept here rather than on a timer: this runs only when a notice is
        // actually going out, which is rare, and the map is at most the people
        // refused in the last ten minutes. Removing an expired entry changes
        // no behaviour — it already said "say it" — so this is only about not
        // holding ids forever.
        for (const [id, at] of refusalNoticeSent) {
          if (now - at >= REFUSAL_NOTICE_COOLDOWN_MS) refusalNoticeSent.delete(id);
        }
        refusalNoticeSent.set(senderId, now);
        noticeSent = true;
      }
    }
    if (noticeSent) {
      try {
        // In a group the notice has to say who it is for. It lands among other
        // people's messages, and a warning with no addressee reads as aimed at
        // whoever happens to be looking — or at nobody, which is worse: the
        // person actually turned away has no reason to think it concerns them.
        // The quote says which message, the @ says which person.
        //
        // A DM gets neither. There is one other party, they just spoke, and
        // quoting them back to themselves is noise.
        await ctx.channel.sendReply(
          chatId,
          rejectionNotice(ctx.config.owners, senderId),
          chatType === "group"
            ? { replyToMessageId: messageId, atUserIds: [senderId] }
            : {}
        );
      } catch {}
    }
    logger.debug("ignoring message from non-owner", {
      messageId,
      chatId,
      chatType,
      senderId,
      // Recorded because a fix once assumed it reads "app" for a bot. It does
      // not, and nothing else in this file should trust it until this line has
      // shown what it actually carries.
      senderType: sender.sender_type,
      ownersConfigured: ctx.config.owners.length,
      ownerNotices: told,
      noticeSent,
    });
    return;
  }

  // Let in, so what this message quotes is spoken for — noted now, from the
  // event alone, before any content is fetched: events are handled
  // concurrently, and the quoted message must see it however the two arrive.
  // Only a message from the same person counts (see QUOTE_WAIT_MS).
  if (!threadId && message.parent_id) noteQuote(chatId, senderId, message.parent_id);

  // Already quoted by one that got here first: drop it before fetching any of
  // its content — a merge_forward with a card and an image costs seconds, all
  // of which the quoting message is fetching again anyway. The check before
  // dispatch below covers the other order.
  if (!threadId && isQuoted(chatId, senderId, messageId)) {
    logger.info("skipping a message a later one quotes", { messageId, chatId, early: true });
    return;
  }

  // --- Group addressing ---
  if (chatType === "group") {
    let mentionRequired = ctx.dispatcher.getMentionRequired?.("lark", chatId) ?? true;
    // A thread the bot itself started needs no @mention — the user replying in
    // it is already addressing the bot. Only checked when the group otherwise
    // requires a mention and the user didn't @ the bot this message.
    if (mentionRequired && threadId && !mentioned) {
      const rootId = message.root_id || message.parent_id || "";
      if (await isThreadBotRooted(ctx, threadId, rootId)) {
        mentionRequired = false;
      }
    }
    const inListenMode = !mentionRequired;

    // Owner in group: check @bot or listen mode
    if (!mentioned && !inListenMode) {
      // Owner didn't @bot and listen mode is off — ignore silently
      logger.debug("ignoring group message without @bot", { messageId, chatId });
      return;
    }
  }

  // Running-state stale check: the message passed access control but its
  // createTime is older than OLD_MESSAGE_THRESHOLD_MS — likely a replay burst
  // after a reconnect. Coalesce into a single user-visible notice per chat.
  if (createTime > 0 && Date.now() - createTime > OLD_MESSAGE_THRESHOLD_MS) {
    logger.debug("enqueuing stale notice", { messageId, chatId, age: Date.now() - createTime });
    enqueueStaleNotice(ctx, chatId, messageId);
    return;
  }

  // --- Content parsing (only for messages that pass access control) ---

  // Extract text preview for logging
  let textPreview = "";
  try {
    textPreview = truncate(parseMessageContent(msgType, message.content || "{}").trim());
  } catch {}

  const logCtx = {
    messageId,
    chatId,
    chatType,
    createTime: formatCreateTime(createTime),
    corkSession: corkSession || undefined,
    preview: textPreview || undefined,
  };

  // Name resolver for sender names (cached)
  // Sender names are stamped into forwarded and quoted message text too, all
  // through the one cache in names.ts.
  const resolveName = (openId: string): Promise<string> =>
    lookupName(ctx.channel, openId);

  // The receive event marks a bot sender "bot" (not "app", which is what the
  // REST API says) — measured. Anything else is left to the lookup to sort out.
  const senderKind =
    sender.sender_type === "bot" ? "bot" : sender.sender_type === "user" ? "user" : undefined;

  // Named once here, so the text, the `mentions` list and the formatter below
  // all read the same names — and the lookups are paid once.
  const namedMentions = (await nameMentions(mentions, ctx.channel)) ?? [];

  // For interactive (card) messages the WebSocket event only carries a
  // degraded placeholder; fetch the full raw card body so it can be parsed
  // and its images downloaded. Falls back to the event content on failure.
  let effectiveContent = message.content || "{}";
  if (msgType === "interactive") {
    const raw = await ctx.channel.fetchCardContent(messageId);
    if (raw) {
      effectiveContent = raw;
    } else {
      logger.warn("failed to fetch raw card content", logCtx);
    }
  }

  const bot = {
    openId: ctx.channel.botOpenId,
    appId: ctx.channel.botAppId,
    name: ctx.channel.botName,
  };

  // Format the message content per the channel message format. formatLeafContent
  // and formatMergeForward download any media (images/files) themselves.
  let text = "";
  if (msgType === "merge_forward") {
    try {
      const items = await ctx.channel.fetchSubMessages(messageId);
      text = await formatMergeForward(items, messageId, ctx.channel, resolveName, bot);
    } catch (err) {
      logger.warn("failed to fetch merge_forward sub-messages", { ...logCtx, err });
      text = "[failed to load forwarded messages]";
    }
  } else {
    text = await formatLeafContent(ctx.channel, {
      messageId,
      msgType,
      content: effectiveContent,
      mentions: namedMentions,
    });
  }

  // Lark thread handling. A threaded message routes to its own per-thread
  // session. On the FIRST message of a thread cork hasn't seen yet, seed the
  // model with the bounded thread context (root + head/tail replies) so it
  // isn't amnesiac about a thread it just cold-joined. Later messages in the
  // thread arrive plain, one by one — and the per-message <quote> below is
  // suppressed for threads (the thread context replaces it).
  if (ctx.config.threadSessions === true && threadId && !ctx.dispatcher.sessionExists?.("lark", chatId, threadId)) {
    try {
      const rootId = message.root_id || message.parent_id || "";
      const root = rootId ? await ctx.channel.fetchMessage(rootId) : null;
      const replies = await ctx.channel.fetchThreadMessages(threadId);
      if (root || replies.length > 0) {
        text = await formatThreadSeed(
          root,
          replies,
          threadId,
          ctx.channel,
          resolveName,
          bot
        );
      }
    } catch (err) {
      logger.debug("failed to seed thread context", { err, threadId });
    }
  }

  // Resolve quoted/replied-to message (parent_id) into <quote><message>…</message></quote>
  // Skipped for threads — thread context is handled by the seeding above.
  const parentId = message.parent_id || "";
  if (!threadId && parentId) {
    try {
      const parentMsg = await ctx.channel.fetchMessage(parentId);
      if (parentMsg) {
        let quotedContent: string;
        if (parentMsg.msgType === "merge_forward") {
          try {
            const items = await ctx.channel.fetchSubMessages(parentId);
            quotedContent = await formatMergeForward(items, parentId, ctx.channel, resolveName, bot);
          } catch (err) {
            logger.debug("failed to fetch quoted merge_forward sub-messages", { err, parentId });
            quotedContent = "[forwarded messages]";
          }
        } else {
          quotedContent = await formatLeafContent(ctx.channel, {
            messageId: parentId,
            msgType: parentMsg.msgType,
            content: parentMsg.content,
            mentions: parentMsg.mentions,
          });
        }
        if (quotedContent.trim()) {
          // Resolve sender name for the quoted message.
          let senderName = "";
          if (parentMsg.senderId) {
            if (parentMsg.senderType === "app") {
              // mget API returns app_id (cli_xxx) as sender.id for bots
              const isOwnBot = parentMsg.senderId === ctx.channel.botOpenId
                || parentMsg.senderId === ctx.channel.botAppId;
              senderName = isOwnBot ? ctx.channel.botName : "Bot";
            } else {
              senderName = (await resolveName(parentMsg.senderId)) || parentMsg.senderId;
            }
          }
          const quotedMsg = wrapAsMessage(
            {
              type: parentMsg.msgType,
              messageId: parentId,
              sender: senderName || "unknown",
              time: formatTime(parentMsg.createTime || 0),
            },
            quotedContent
          );
          // Current message first, quoted context after — so the Claude Code
          // UI shows the actual message up top instead of a (truncated) quote.
          text = `${text}\n<quote>\n${quotedMsg}\n</quote>`;
        }
      }
    } catch (err) {
      logger.debug("failed to fetch quoted message", { err, parentId });
    }
  }

  if (!text.trim()) return;

  // Fetch the chat name (cached). A failed lookup returns "" and is cached like
  // any other result, so a chat the bot cannot read does not re-ask on every
  // message; "" never reaches the session record, which keeps its old title.
  const cached = chatNameCache.get(chatId);
  let chatName: string;
  if (cached && Date.now() - cached.at < NAME_TTL_MS) {
    chatName = cached.name;
  } else {
    chatName = await ctx.channel.fetchChatName(chatId, senderId);
    chatNameCache.set(chatId, { name: chatName, at: Date.now() });
  }

  const incoming: IncomingMessage = {
    channel: "lark",
    chatId,
    chatType: chatType as "p2p" | "group",
    messageId,
    senderId,
    text: text.trim(),
    chatName: chatName || undefined,
    threadId: threadId || undefined,
    // Present on every message in a thread; the only chance to capture it.
    threadRootId: threadId
      ? message.root_id || message.parent_id || undefined
      : undefined,
    // Best-effort and cached; an unresolved name simply omits the attribute
    // rather than echoing the raw id back as if it were one.
    senderName: (await lookupName(ctx.channel, senderId, senderKind)) || undefined,
    // Only for groups — see IncomingMessage.mentionsYou.
    mentionsYou: chatType === "group" ? mentioned : undefined,
    // Computed from the raw body, not from `text`: both derive from the same
    // source and neither consumes the other, so what the model sees keeps its
    // mentions intact. Only simple text carries commands, and only an owner's:
    // see IncomingMessage.fromOwner.
    fromOwner: ownerCheck,
    mentions: mentionRefs(namedMentions, selfIds),
    commandText:
      msgType === "text" && ownerCheck
        ? stripLeadingSelfMention(
            parseMessageContent(msgType, effectiveContent),
            mentions,
            selfIds
          ).trim()
        : undefined,
  };

  logger.info(
    "received message",
    { ...logCtx, senderId, textLen: text.trim().length, preview: truncate(text.trim()) }
  );

  // Ack with emoji, alongside rather than before: it is a round trip to Lark,
  // and nothing below needs to wait for it.
  const ackEmoji = ctx.config.ackEmoji || "OnIt";
  const reaction: Promise<string | undefined> = ctx.channel
    .addReaction(chatId, messageId, ackEmoji)
    .then(
      (id) => {
        logger.debug("ack reaction added", { messageId, reactionId: id });
        return id;
      },
      (err) => {
        logger.warn("failed to add ack reaction", { err, messageId });
        return undefined;
      }
    );

  const wait = receivedAt + (ctx.quoteWaitMs ?? QUOTE_WAIT_MS) - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  if (!threadId && isQuoted(chatId, senderId, messageId)) {
    logger.info("skipping a message a later one quotes", { messageId, chatId });
    const id = await reaction;
    if (id) {
      try {
        await ctx.channel.removeReaction(chatId, messageId, id);
      } catch (err) {
        logger.debug("failed to remove ack reaction", { err });
      }
    }
    return;
  }

  let result: { syncReplied: boolean } = { syncReplied: false };
  let dispatchError: unknown;
  try {
    logger.debug("dispatching to claude", { messageId });
    result = await ctx.dispatcher.handleMessage(ctx.channel, incoming);
    logger.debug("dispatch completed", { messageId, syncReplied: result.syncReplied });
  } catch (err) {
    dispatchError = err;
  }

  const reactionId = await reaction;
  if (!reactionId) return;

  // For sync replies (commands) or dispatch errors, remove emoji now.
  // For async replies (Claude), defer removal until reply arrives.
  if (result.syncReplied || dispatchError) {
    try {
      await ctx.channel.removeReaction(chatId, messageId, reactionId);
      logger.debug("ack reaction removed (sync)", { messageId });
    } catch (err) {
      logger.debug("failed to remove ack reaction", { err });
    }
    if (dispatchError) throw dispatchError;
  } else {
    ctx.dispatcher.trackPendingReaction?.("lark", chatId, messageId, reactionId, threadId);
    logger.debug("ack reaction tracked for async removal", { messageId });
  }
}

