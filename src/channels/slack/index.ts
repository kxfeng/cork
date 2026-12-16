import { createHash } from "node:crypto";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient, type ChatPostMessageArguments } from "@slack/web-api";
import type { SlackChannelConfig } from "../../config/schema.js";
import { getLogger } from "../../logger.js";
import { ConnectionWatchdog } from "../watchdog.js";
import type {
  Channel, CreatedChat, Dispatcher, IncomingMessage, ReplyResult, SendReplyOptions,
} from "../types.js";
import { describeSlackFiles, uploadSlackFile, uploadSlackInlineImage } from "./files.js";
import {
  decodeSlackText, isSlackChatId, isSlackTimestamp, isSlackUserId, parseSlackMessageId,
  slackCommandText, slackMarkdownChunks, slackMentionIds, slackMessageBlocks, slackMessageId,
  slackMessageTimestamp, type SlackContentBlock, type SlackEvent,
} from "./message.js";

const logger = getLogger("slack");
const MESSAGE_SUBTYPES = new Set(["bot_message", "file_share", "me_message", "thread_broadcast"]);
const SEEN_MESSAGES_LIMIT = 2048;
const MEMBERSHIP_TTL_MS = 60_000;
const WILDCARD_MEMBER_LIMIT = 100;
const NAME_TTL_MS = 60 * 60_000;
const MISSING_NAME_TTL_MS = 60_000;
const NAME_CACHE_LIMIT = 2048;
// Socket Mode's default retries apps.connections.open 100 times with a delay
// growing by 1.3x and no cap: after a long outage the next try can be hours
// away, and once the tries run out a network error ends the client for good.
// Cap the delay; the watchdog replaces a client that still gives up.
const SOCKET_RETRY = { retries: 10, factor: 1.5, maxTimeout: 30_000 };

type ChatType = IncomingMessage["chatType"];
type CachedName = { until: number; result: Promise<string | undefined> };
type Membership = { hasOwner: boolean; size: number };
type SocketEnvelope = {
  ack: () => Promise<void>;
  type: string;
  body?: { team_id?: string; event?: SlackEvent };
};

export class SlackChannel implements Channel {
  readonly name = "slack";
  private readonly client: WebClient;
  private socket: SocketModeClient;
  private watchdog?: ConnectionWatchdog;
  private dispatcher?: Dispatcher;
  private identity?: NonNullable<ReturnType<NonNullable<Channel["botIdentity"]>>>;
  private teamId?: string;
  private readonly selfIds = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly names = new Map<string, CachedName>();
  private readonly memberships = new Map<string, { until: number; result: Promise<Membership> }>();
  private readonly botRoots = new Map<string, Promise<boolean>>();

  constructor(private readonly config: SlackChannelConfig) {
    this.client = new WebClient(config.botToken, { timeout: 15_000, retryConfig: { retries: 2 } });
    this.socket = this.createSocket();
  }

  private createSocket(): SocketModeClient {
    const socket = new SocketModeClient({
      appToken: this.config.appToken,
      clientOptions: { retryConfig: { ...SOCKET_RETRY } },
    });
    socket.on("slack_event", this.onEnvelope);
    socket.on("connected", () => {
      // A client replaced by the watchdog may still finish connecting later.
      if (socket !== this.socket) {
        void socket.disconnect().catch(() => {});
        return;
      }
      logger.debug("Slack socket connected");
    });
    socket.on("reconnecting", () => {
      if (socket === this.socket) logger.info("Slack socket reconnecting");
    });
    return socket;
  }

  private socketOpen(): boolean {
    const ws = (this.socket as unknown as { websocket?: { readyState?: number } }).websocket;
    return ws?.readyState === 1;
  }

  private async reconnectSocket(): Promise<void> {
    const old = this.socket;
    old.off("slack_event", this.onEnvelope);
    this.socket = this.createSocket();
    void old.disconnect().catch(() => {});
    await this.socket.start();
  }

  async start(dispatcher: Dispatcher): Promise<void> {
    const auth = await this.client.auth.test();
    const userId = auth.user_id;
    const botId = auth.bot_id;
    if (!userId || !botId) throw new Error("Slack credentials did not identify a bot user.");
    this.selfIds.add(userId);
    this.selfIds.add(botId);
    this.teamId = auth.team_id;
    const ownerId = this.config.owners[0];
    this.identity = {
      name: auth.user || "Cork",
      openId: userId,
      ...(ownerId ? { owner: { openId: ownerId, name: "" } } : {}),
    };
    this.dispatcher = dispatcher;
    try {
      await this.socket.start();
    } catch (err) {
      this.socket.off("slack_event", this.onEnvelope);
      this.dispatcher = undefined;
      await this.socket.disconnect().catch(() => {});
      throw err;
    }
    logger.info("Slack Socket Mode connected", { teamId: this.teamId, userId });
    this.watchdog = new ConnectionWatchdog({
      probeHost: "slack.com",
      isOpen: () => this.socketOpen(),
      reconnect: () => this.reconnectSocket(),
      logger,
      label: "Slack socket",
    });
    this.watchdog.start();
  }

  async stop(): Promise<void> {
    this.watchdog?.stop();
    this.watchdog = undefined;
    this.dispatcher = undefined;
    this.socket.off("slack_event", this.onEnvelope);
    await this.socket.disconnect();
  }

  botIdentity() {
    return this.identity;
  }

  admitsEverywhere(id: string): boolean {
    return this.config.owners.includes(id) || (this.config.allows ?? []).includes(id);
  }

  private onEnvelope = (envelope: SocketEnvelope): void => {
    void this.handleEnvelope(envelope).catch((err) => {
      logger.error("Slack event failed", { error: (err as Error).message });
    });
  };

  private async handleEnvelope({ ack, type, body }: SocketEnvelope): Promise<void> {
    await ack().catch((err) => logger.warn("Slack event ack failed", { error: (err as Error).message }));
    const event = body?.event;
    const dispatcher = this.dispatcher;
    const chatId = event?.channel;
    if (type !== "events_api" || !event || !dispatcher || !chatId || !isSlackChatId(chatId)) return;
    if (this.teamId && body.team_id && body.team_id !== this.teamId) return;

    if (event.type === "member_left_channel" || event.type === "member_joined_channel") {
      this.memberships.delete(chatId);
      if (event.type === "member_left_channel" && event.user && this.selfIds.has(event.user)) {
        dispatcher.destroyChatSessions?.(this.name, chatId);
      }
      return;
    }
    if (event.type !== "message" || !event.ts || !isSlackTimestamp(event.ts) || event.hidden) return;
    if (event.subtype && !MESSAGE_SUBTYPES.has(event.subtype)) return;
    const senderId = event.user ?? event.bot_id;
    if (!senderId || this.selfIds.has(senderId) || (event.bot_id && this.selfIds.has(event.bot_id))) return;
    // An Events API callback can be delivered more than once after reconnecting.
    const messageId = slackMessageId(chatId, event.ts);
    if (this.seen.has(messageId)) return;
    this.seen.add(messageId);
    if (this.seen.size > SEEN_MESSAGES_LIMIT) this.seen.delete(this.seen.values().next().value!);

    const chatType: ChatType = event.channel_type === "im" ||
      (!event.channel_type && chatId.startsWith("D")) ? "p2p" : "group";
    const fromBot = !!event.bot_id || event.subtype === "bot_message";
    const fromOwner = !fromBot && this.config.owners.includes(senderId);
    const raw = event.text ?? "";
    const mentionIds = slackMentionIds(raw);
    const mentioned = mentionIds.some((id) => this.selfIds.has(id));
    const threadId = event.thread_ts && event.thread_ts !== event.ts && isSlackTimestamp(event.thread_ts)
      ? event.thread_ts : undefined;

    if (!fromOwner && !(await this.admitsGuest(dispatcher, chatId, chatType, senderId, fromBot))) return;
    if (chatType === "group" && !mentioned &&
        (dispatcher.getMentionRequired?.(this.name, chatId) ?? true) &&
        !(threadId && await this.threadStartedByBot(chatId, threadId))) return;

    const [senderName, attachments, groupName] = await Promise.all([
      this.userName(senderId),
      describeSlackFiles(event.files ?? [], this.config.botToken, this.client),
      chatType === "group" ? this.fetchChatName(chatId) : undefined,
    ]);
    const messageText = [decodeSlackText(raw).trim(), ...attachments].filter(Boolean).join("\n");
    if (!messageText) return;
    const chatName = chatType === "p2p" ? senderName : groupName;
    const command = slackCommandText(raw, this.selfIds);
    const message: IncomingMessage = {
      channel: this.name,
      chatId,
      chatType,
      messageId,
      senderId,
      senderName,
      // Carry a resolved name even for an existing session, but never
      // replace a known name with the fallback conversation ID.
      ...(chatName && chatName !== chatId ? { chatName } : {}),
      text: messageText,
      fromOwner,
      mentionsYou: chatType === "group" ? mentioned : undefined,
      mentions: await Promise.all(mentionIds.map(async (id) => ({
        id,
        name: this.selfIds.has(id) ? (this.identity?.name ?? id) : ((await this.userName(id)) ?? id),
        self: this.selfIds.has(id),
      }))),
      ...(command !== undefined ? { commandText: decodeSlackText(command) } : {}),
      ...(threadId ? { threadId, threadRootId: slackMessageId(chatId, threadId) } : {}),
    };
    await this.dispatchWithReaction(dispatcher, message);
  }

  private async admitsGuest(
    dispatcher: Dispatcher, chatId: string, chatType: ChatType, senderId: string, fromBot: boolean
  ): Promise<boolean> {
    if (chatType !== "group") return false;
    const allowed = [...(this.config.allows ?? []), ...(dispatcher.getAllows?.(this.name, chatId) ?? [])];
    const named = allowed.includes(senderId);
    if (!named && (fromBot || !allowed.includes("*"))) return false;
    try {
      const membership = await this.chatMembership(chatId);
      return membership.hasOwner && (named || membership.size < WILDCARD_MEMBER_LIMIT);
    } catch (err) {
      logger.warn("Slack guest access could not be verified", { chatId, error: (err as Error).message });
      return false;
    }
  }

  private chatMembership(chatId: string): Promise<Membership> {
    const now = Date.now();
    const cached = this.memberships.get(chatId);
    if (cached && cached.until > now) return cached.result;
    const result = (async () => {
      let hasOwner = false;
      let size = 0;
      let cursor: string | undefined;
      do {
        const page = await this.client.conversations.members({ channel: chatId, limit: 200, cursor });
        const members = page.members ?? [];
        hasOwner ||= members.some((id) => this.config.owners.includes(id));
        size += members.length;
        cursor = page.response_metadata?.next_cursor || undefined;
      } while (cursor);
      return { hasOwner, size };
    })();
    this.memberships.set(chatId, { until: now + MEMBERSHIP_TTL_MS, result });
    return result;
  }

  private threadStartedByBot(chatId: string, ts: string): Promise<boolean> {
    const key = slackMessageId(chatId, ts);
    const cached = this.botRoots.get(key);
    if (cached) return cached;
    const result = this.client.conversations.history({ channel: chatId, latest: ts, inclusive: true, limit: 1 })
      .then(({ messages }) => {
        const root = messages?.[0];
        return root?.ts === ts && [root.user, root.bot_id].some((id) => !!id && this.selfIds.has(id));
      }, () => {
        this.botRoots.delete(key);
        return false;
      });
    this.rememberThreadRoot(key, result);
    return result;
  }

  private rememberThreadRoot(key: string, isOurs: Promise<boolean>): void {
    this.botRoots.set(key, isOurs);
    if (this.botRoots.size > SEEN_MESSAGES_LIMIT) this.botRoots.delete(this.botRoots.keys().next().value!);
  }

  private cachedName(id: string, lookup: () => Promise<string | undefined>): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.names.get(id);
    if (cached && cached.until > now) return cached.result;

    const entry = { until: now + NAME_TTL_MS, result: lookup().catch(() => undefined) };
    // A temporary lookup failure or missing scope must not stick indefinitely.
    void entry.result.then((name) => {
      if (!name) entry.until = Date.now() + MISSING_NAME_TTL_MS;
    });
    this.names.set(id, entry);
    if (this.names.size > NAME_CACHE_LIMIT) this.names.delete(this.names.keys().next().value!);
    return entry.result;
  }

  private async userName(id: string): Promise<string | undefined> {
    if (!isSlackUserId(id)) return undefined;
    return this.cachedName(id, async () => {
      const { user } = await this.client.users.info({ user: id });
      return user?.profile?.display_name?.trim() || user?.real_name?.trim() || user?.name?.trim() || undefined;
    });
  }

  private async dispatchWithReaction(dispatcher: Dispatcher, message: IncomingMessage): Promise<void> {
    const { chatId, messageId, threadId } = message;
    const emoji = this.config.ackReaction ?? "eyes";
    const reaction = emoji
      ? this.addReaction(chatId, messageId, emoji).catch((err) => {
        logger.debug("Slack ack reaction unavailable", { messageId, error: (err as Error).message });
        return undefined;
      })
      : undefined;
    let asyncReply = false;
    try {
      asyncReply = !(await dispatcher.handleMessage(this, message)).syncReplied;
    } finally {
      const id = await reaction;
      if (id) {
        if (asyncReply && dispatcher.trackPendingReaction) {
          dispatcher.trackPendingReaction(this.name, chatId, messageId, id, threadId);
        } else {
          await this.removeReaction(chatId, messageId, id).catch(() => {});
        }
      }
    }
  }

  async sendReply(chatId: string, content: string, opts?: SendReplyOptions): Promise<ReplyResult> {
    if (!isSlackChatId(chatId)) throw new Error("Invalid Slack conversation ID.");
    let text = content.trim();
    const replyTs = opts?.replyToMessageId ? slackMessageTimestamp(chatId, opts.replyToMessageId) : undefined;
    const threadTs = opts?.replyInThread ? replyTs : undefined;
    if (text && replyTs && !threadTs) {
      const { permalink } = await this.client.chat.getPermalink({ channel: chatId, message_ts: replyTs });
      if (permalink) text = `[↪ Original message](${permalink})\n\n${text}`;
    }
    const users = [...new Set(opts?.atUserIds ?? [])].filter(isSlackUserId);
    const uploads = new Map<string, string | undefined>();
    const messages = await slackMessageBlocks(text, async (file) => {
      if (!uploads.has(file)) {
        try {
          uploads.set(file, await uploadSlackInlineImage(this.client, file));
        } catch (err) {
          uploads.set(file, undefined);
          logger.warn("Slack inline image upload failed", { chatId, error: (err as Error).message });
        }
      }
      return uploads.get(file);
    });
    if (!messages.length && users.length) messages.push([]);
    let messageId = "";
    const inlined = new Set<string>();
    for (const [index, blocks] of messages.entries()) {
      const mentions = index === 0 ? users : [];
      try {
        messageId = await this.postReplyBlocks(chatId, threadTs, blocks, mentions);
        for (const block of blocks) {
          if ("slack_file" in block) inlined.add(block.slack_file.id);
        }
      } catch (err) {
        // Retry only if Slack positively rejected the post. Preserve URLs and
        // leave local images eligible for the ordinary attachment path below.
        if ((err as { data?: { error?: string } }).data?.error !== "invalid_blocks" ||
            !blocks.some((block) => block.type === "image")) throw err;
        const fallback = blocks.map((block) => {
          if (block.type === "markdown") return block.text.replace(/^[\r\n]+|[\r\n]+$/g, "");
          return "image_url" in block ? `${block.alt_text} • <${block.image_url}>` : block.alt_text;
        }).join("\n\n");
        for (const [i, text] of slackMarkdownChunks(fallback).entries()) {
          messageId = await this.postReplyBlocks(chatId, threadTs, [{ type: "markdown", text }], i === 0 ? mentions : []);
        }
      }
    }
    for (const file of new Set([...uploads.keys(), ...(opts?.files ?? [])])) {
      const inlineId = uploads.get(file);
      if (inlineId && inlined.has(inlineId)) continue;
      try {
        const id = await uploadSlackFile(this.client, chatId, file, threadTs);
        messageId ||= id;
      } catch (err) {
        logger.warn("Slack attachment upload failed", { chatId, error: (err as Error).message });
      }
    }
    return { messageId };
  }

  private async postReplyBlocks(
    chatId: string, threadTs: string | undefined, blocks: SlackContentBlock[], users: string[],
  ): Promise<string> {
    const destination = {
      channel: chatId, ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false, unfurl_media: false,
    };
    const body = blocks.map((block) => block.type === "markdown" ? block.text : block.alt_text).join("\n");
    const message: ChatPostMessageArguments = !users.length && blocks.length === 1 && blocks[0].type === "markdown"
      ? { ...destination, markdown_text: blocks[0].text }
      : {
          ...destination,
          text: [...users.map((id) => `<@${id}>`), body.slice(0, 3000)].filter(Boolean).join(" "),
          blocks: [
            ...(users.length ? [{
              type: "rich_text" as const,
              elements: [{
                type: "rich_text_section" as const,
                elements: users.flatMap((user_id) => [
                  { type: "user" as const, user_id },
                  { type: "text" as const, text: " " },
                ]),
              }],
            }] : []),
            ...blocks,
          ],
        };
    const sent = await this.client.chat.postMessage(message);
    if (!sent.ts || !isSlackTimestamp(sent.ts)) throw new Error("Slack did not return a message timestamp.");
    const id = slackMessageId(chatId, sent.ts);
    if (!threadTs) this.rememberThreadRoot(id, Promise.resolve(true));
    return id;
  }

  async sendImage(
    chatId: string,
    filePath: string,
    opts?: Pick<SendReplyOptions, "replyToMessageId" | "replyInThread">,
  ): Promise<ReplyResult> {
    if (!isSlackChatId(chatId)) throw new Error("Invalid Slack conversation ID.");
    const threadTs = opts?.replyInThread && opts.replyToMessageId
      ? slackMessageTimestamp(chatId, opts.replyToMessageId) : undefined;
    const messageId = await uploadSlackFile(this.client, chatId, filePath, threadTs);
    return { messageId };
  }

  async addReaction(chatId: string, messageId: string, emoji: string): Promise<string> {
    const name = emoji.replace(/^:|:$/g, "");
    const timestamp = slackMessageTimestamp(chatId, messageId);
    try {
      await this.client.reactions.add({ channel: chatId, timestamp, name });
    } catch (err) {
      if ((err as { data?: { error?: string } }).data?.error !== "already_reacted") throw err;
    }
    return name;
  }

  async removeReaction(chatId: string, messageId: string, reactionId: string): Promise<void> {
    await this.client.reactions.remove({
      channel: chatId, timestamp: slackMessageTimestamp(chatId, messageId), name: reactionId,
    });
  }

  async fetchChatName(chatId: string, senderId?: string): Promise<string> {
    const dm = chatId.startsWith("D");
    if (dm && senderId) return (await this.userName(senderId)) ?? chatId;

    const name = await this.cachedName(chatId, async () => {
      const { channel } = await this.client.conversations.info({ channel: chatId });
      if (dm && channel && "user" in channel && typeof channel.user === "string") {
        return this.userName(channel.user);
      }
      return channel?.name?.trim() || undefined;
    });
    return name ?? chatId;
  }

  /**
   * A private channel named after `title` (see slackChannelName), with
   * `ownerId` invited. Needs the bot scope groups:write.
   */
  async createChat(title: string, ownerId: string): Promise<CreatedChat> {
    const name = slackChannelName(title);
    const call = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        const code = (err as { data?: { error?: string } }).data?.error;
        if (code === "name_taken") throw new Error(`a channel named #${name} already exists`);
        if (code === "missing_scope") throw new Error("the Slack app needs the bot scope groups:write");
        throw new Error(`${what} failed (${code ?? (err as Error).message})`);
      }
    };
    const { channel } = await call("conversations.create", () =>
      this.client.conversations.create({ name, is_private: true })
    );
    const chatId = channel?.id;
    if (!chatId || !isSlackChatId(chatId)) throw new Error(`Slack returned no channel id; check whether #${name} exists`);
    try {
      await this.client.conversations.invite({ channel: chatId, users: ownerId });
    } catch (err) {
      if ((err as { data?: { error?: string } }).data?.error !== "already_in_channel") {
        throw new Error(`created #${name}, but could not invite you (${(err as { data?: { error?: string } }).data?.error ?? (err as Error).message})`);
      }
    }
    const link = this.teamId ? `[#${name}](https://app.slack.com/client/${this.teamId}/${chatId})` : `#${name}`;
    return { chatId, chatName: name, link };
  }

  async chatType(chatId: string): Promise<ChatType | undefined> {
    if (!isSlackChatId(chatId)) return undefined;
    const { channel } = await this.client.conversations.info({ channel: chatId });
    if (!channel) return undefined;
    return channel.is_im ? "p2p" : "group";
  }

  async messageChatId(messageId: string): Promise<string | undefined> {
    return parseSlackMessageId(messageId)?.chatId;
  }
}

/**
 * A Slack channel name for a title: lowercase, at most 80 characters of
 * [a-z0-9_-], prefixed `cork-`. A title with nothing usable (all CJK, say)
 * becomes `cork-chat-<hash>`; one too long is cut and given a hash, so two
 * long titles that share a start still get different names.
 */
export function slackChannelName(title: string): string {
  const prefix = "cork-";
  const max = 80;
  const slug = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  const rest = slug.startsWith(prefix) ? slug.slice(prefix.length) : slug;
  const name = prefix + rest;
  if (rest && name.length <= max) return name;
  const hash = createHash("sha256").update(title.normalize("NFC")).digest("hex").slice(0, 8);
  if (!rest) return `${prefix}chat-${hash}`;
  return `${name.slice(0, max - hash.length - 1).replace(/[-_]+$/g, "")}-${hash}`;
}
