import * as lark from "@larksuiteoapi/node-sdk";
import { getLogger } from "../../logger.js";
import { loadRawConfig, saveConfig } from "../../config/loader.js";
import type { AgentRequest, RequestAnswer } from "../../agent/types.js";
import { chosenFromAnswer, frozenCard, menuCard, requestCard, settledCard, type Chosen } from "./request-card.js";
import type {
  Channel,
  CreatedChat,
  Dispatcher,
  Menu,
  MenuChoice,
  ReplyResult,
  SendReplyOptions,
} from "../types.js";
import type { LarkChannelConfig } from "../../config/schema.js";
import { ConnectionWatchdog } from "../watchdog.js";
import {
  detectOwner,
  createLarkClient,
  createSdkLogger,
  sendMessage,
  addReaction as larkAddReaction,
  removeReaction as larkRemoveReaction,
  getChatName as larkGetChatName,
  getChatMode as larkGetChatMode,
  createChat as larkCreateChat,
  patchCard,
  chatMembership as larkChatMembership,
  fetchSubMessages as larkFetchSubMessages,
  fetchMessage as larkFetchMessage,
  fetchThreadMessages as larkFetchThreadMessages,
  fetchCardContent as larkFetchCardContent,
  downloadMessageResource as larkDownloadResource,
  getBotInfo,
  uploadImage,
  uploadFile,
  getUserName as larkGetUserName,
  getBotName as larkGetBotName,
  type SubMessageItem,
  type FetchedMessage,
  type ThreadMessageItem,
} from "./client.js";
import {
  buildPostContent,
  buildPostContentFromSegments,
  mentionPrefix,
} from "./card.js";
import { usableAtTargets } from "./mentions.js";
import { cachedName } from "./names.js";
import { scanImages, escapeSkipped, buildSegments } from "./markdown.js";
import { createEventDispatcher, clearStaleBuffers } from "./events.js";

const logger = getLogger("lark-channel");

// How often the owner may be told this app cannot list chat members.
const MENUS_KEPT = 50;
const SCOPE_NOTICE_INTERVAL_MS = 60 * 60 * 1000;

export class LarkChannel implements Channel {
  readonly name = "lark";
  private client: lark.Client;
  private wsClient: lark.WSClient | null = null;
  private config: LarkChannelConfig;
  botOpenId = "";
  botName = "bot";
  /** Menus sent, by message id, so a used one can be shown as it was. */
  private menus = new Map<string, Menu>();
  /** In-flight late identity lookup, shared by concurrent callers. */
  private botIdentityRefresh: Promise<void> | null = null;
  botAppId = "";

  // Watchdog state
  private eventDispatcher: lark.EventDispatcher | null = null;
  private watchdog?: ConnectionWatchdog;
  private lastEventAt = Date.now();

  constructor(config: LarkChannelConfig) {
    this.config = config;
    this.client = createLarkClient(config);
  }

  /**
   * The bot's own open id, fetched now if startup could not get it.
   *
   * Every @mention check compares against this, so an id missing since startup
   * makes the bot deaf to being named — for as long as the daemon runs. Rather
   * than carry that until someone notices and restarts, retry when the value
   * is actually needed: the next message repairs the session.
   *
   * Concurrent callers share one request. Messages arrive in bursts, and a
   * still-failing lookup would otherwise fire once per message in the burst.
   */
  async ensureBotOpenId(): Promise<string> {
    if (this.botOpenId) return this.botOpenId;
    if (!this.botIdentityRefresh) {
      this.botIdentityRefresh = getBotInfo(this.client)
        .then((info) => {
          if (!info.openId) return;
          this.botOpenId = info.openId;
          this.botName = info.name;
          logger.info("bot identity resolved late", {
            botOpenId: this.botOpenId,
            botName: this.botName,
          });
        })
        .finally(() => {
          this.botIdentityRefresh = null;
        });
    }
    await this.botIdentityRefresh;
    return this.botOpenId;
  }

  /**
   * Fill in the owner allowlist if it is empty, and persist what it finds.
   *
   * An empty list means the bot serves nobody, so this is the difference
   * between a working install and a mute one. Setup normally fills it; this
   * covers the installs that predate the stricter setup, and the ones where
   * the lookup failed then but works now.
   *
   * The result is written back to the config file rather than kept in memory:
   * otherwise every start would re-derive it, and the file would keep claiming
   * the bot has no owner. Doing so edits the user's config, so it says plainly
   * what it added.
   */
  private async backfillOwner(): Promise<void> {
    if (this.config.owners.length > 0) return;
    logger.warn("no owners configured — attempting to detect the app owner");
    const found = await detectOwner(
      this.config.domain,
      this.config.appId,
      this.config.appSecret
    );
    if (!found.openId) {
      logger.warn("could not detect an owner; the bot will refuse everyone", {
        reason: found.reason,
      });
      return;
    }
    // Mutating the live config object too, so this run honours it without a
    // restart — `this.config` is the same object the event handler reads.
    this.config.owners.push(found.openId);
    try {
      const stored = loadRawConfig();
      const lark = stored.channels?.lark;
      if (lark && lark.owners.length === 0) {
        lark.owners.push(found.openId);
        saveConfig(stored);
      }
      logger.info("added app owner to the allowlist", { owner: found.openId });
      console.log(`✓ Added app owner to the allowlist: ${found.openId}`);
    } catch (err) {
      // Kept in memory even if the write failed — better a working session
      // than a mute one.
      logger.warn("could not persist the detected owner", { err });
    }
  }

  async start(dispatcher: Dispatcher): Promise<void> {
    // Fetch bot's own info for @bot detection and name display. Three tries:
    // the open id gates every @mention check, and losing it costs far more
    // than a couple of seconds at startup.
    const botInfo = await getBotInfo(this.client, 3);
    this.botOpenId = botInfo.openId;
    this.botName = botInfo.name;
    this.botAppId = this.config.appId;
    if (this.botOpenId) {
      logger.info("bot identity resolved", { botOpenId: this.botOpenId, botName: this.botName });
    } else {
      logger.warn("could not resolve bot open_id, @bot detection in groups may not work");
    }

    await this.backfillOwner();

    this.eventDispatcher = createEventDispatcher({
      config: this.config,
      dispatcher,
      channel: this,
      resolveSessionKey: (channel, chatId, threadId) =>
        dispatcher.resolveSessionKey?.(channel, chatId, threadId) || "",
    });

    await this.connectWs();
    logger.info("lark websocket connected");

    this.startWatchdog();
  }

  async stop(): Promise<void> {
    this.stopWatchdog();
    if (this.wsClient) {
      try { this.wsClient.close({ force: true }); } catch {}
    }
    this.wsClient = null;
    this.eventDispatcher = null;
    clearStaleBuffers();
    logger.info("lark channel stopped");
  }

  /** Called from event handlers to mark liveness for the watchdog. */
  markEventReceived(): void {
    this.lastEventAt = Date.now();
  }

  // --- Watchdog ---

  private async connectWs(): Promise<void> {
    if (!this.eventDispatcher) {
      throw new Error("eventDispatcher not initialized");
    }
    this.wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      domain:
        this.config.domain === "lark"
          ? lark.Domain.Lark
          : lark.Domain.Feishu,
      loggerLevel: lark.LoggerLevel.info,
      logger: createSdkLogger(),
    });
    await this.wsClient.start({ eventDispatcher: this.eventDispatcher });
  }

  private startWatchdog(): void {
    this.lastEventAt = Date.now();
    this.watchdog = new ConnectionWatchdog({
      probeHost: this.config.domain === "lark" ? "open.larksuite.com" : "open.feishu.cn",
      isOpen: () => this.wsState() === "open",
      reconnect: () => this.reconnectWs(),
      logger,
      label: "lark ws",
    });
    this.watchdog.start();
  }

  private stopWatchdog(): void {
    this.watchdog?.stop();
    this.watchdog = undefined;
  }

  private wsState(): "open" | "closed" | "missing" {
    const ws = (this.wsClient as unknown as {
      wsConfig?: { getWSInstance?: () => { readyState?: number } | null };
    } | null)?.wsConfig?.getWSInstance?.();
    if (!ws) return "missing";
    return ws.readyState === 1 ? "open" : "closed";
  }

  private async reconnectWs(): Promise<void> {
    try {
      this.wsClient?.close({ force: true });
    } catch (err) {
      logger.debug("error while closing previous wsClient", { err });
    }
    this.wsClient = null;
    await this.connectWs();
    this.lastEventAt = Date.now();
  }

  /**
   * Turn the model's markdown into post content, uploading any local images it
   * referenced. Never throws: an image that cannot be uploaded stays as its
   * literal markdown, and if anything else goes wrong the caller still gets a
   * plain-text post.
   */
  private async buildPost(content: string): Promise<string> {
    try {
      let text = content;
      let scan = scanImages(text);

      if (scan.skipped.length > 0) {
        // Worth saying out loud — otherwise the reply quietly arrives without
        // the picture and nothing explains why.
        logger.warn("image references not sent", {
          skipped: scan.skipped.map((s) => ({ path: s.path, reason: s.reason })),
        });
        // Lark renders the `md` element itself, so an un-uploaded reference
        // would come out as "<Image data error>" rather than as text. Escaping
        // keeps the path visible; rescan so offsets match the rewritten text.
        text = escapeSkipped(text, scan);
        scan = scanImages(text);
      }

      const refs = scan.refs;
      if (refs.length === 0) return buildPostContent(text);

      const keys = await Promise.all(
        refs.map(async (ref) => {
          try {
            return await uploadImage(this.client, ref.path);
          } catch (err) {
            logger.warn("image upload failed, keeping markdown reference", {
              path: ref.path,
              err,
            });
            return null;
          }
        })
      );

      if (keys.every((k) => k === null)) return buildPostContent(text);
      return buildPostContentFromSegments(buildSegments(text, refs, keys));
    } catch (err) {
      logger.warn("post build failed, falling back to plain text", { err });
      return buildPostContent(content);
    }
  }

  async sendReply(
    chatId: string,
    content: string,
    opts?: SendReplyOptions
  ): Promise<ReplyResult> {
    // Every channel reply is sent as a Feishu post rich-text message. When opts
    // carries a replyToMessageId, it is sent as a thread reply instead of a
    // plain chat message.
    //
    // Local images the model referenced as `![](path)` are uploaded and inlined
    // where they appeared. Uploading is best-effort by design: any failure
    // leaves that reference as literal text, and a total failure falls back to
    // the plain-text post — sending the words always beats sending nothing.
    // Mentions come either from cork itself (`cork send --at`) or from a model
    // reply that filled in `at`. The prefix goes on before the post is built,
    // so the mention is part of the markdown rather than something spliced into
    // the structure afterwards.
    // An id that cannot render as a mention is dropped rather than passed
    // through: `<at id=cli_…>` reaches the chat as literal markup, which reads
    // as a bug to everyone who sees it. See usableAtTargets.
    //
    // No text means the reply is its attachments alone (see Channel.sendReply);
    // an `at` then has nothing to ride on and is dropped with it.
    let messageId = "";
    if (content.trim()) {
      const atTargets = usableAtTargets(opts?.atUserIds ?? []);
      const postContent = await this.buildPost(
        mentionPrefix(atTargets) + content
      );
      messageId = await sendMessage(this.client, chatId, "post", postContent, {
        replyToMessageId: opts?.replyToMessageId,
        replyInThread: opts?.replyInThread,
      });
    }

    // Attachments follow the text, one message each — Lark has no way to inline
    // a file into a post. Sent after the text and never allowed to throw, so a
    // bad path costs the attachment, not the reply.
    for (const filePath of opts?.files ?? []) {
      try {
        const { fileKey, fileName } = await uploadFile(this.client, filePath);
        const fileMessageId = await sendMessage(
          this.client,
          chatId,
          "file",
          JSON.stringify({ file_key: fileKey }),
          {
            replyToMessageId: opts?.replyToMessageId,
            replyInThread: opts?.replyInThread,
          }
        );
        messageId ||= fileMessageId;
        logger.info("sent attachment", { fileName });
      } catch (err) {
        logger.warn("attachment failed, skipping", { filePath, err });
      }
    }

    return { messageId };
  }

  async sendImage(
    chatId: string,
    filePath: string,
    opts?: Pick<SendReplyOptions, "replyToMessageId" | "replyInThread">
  ): Promise<ReplyResult> {
    const imageKey = await uploadImage(this.client, filePath);
    const messageId = await sendMessage(
      this.client, chatId, "image", JSON.stringify({ image_key: imageKey }), opts
    );
    if (!messageId) throw new Error("Lark image reply returned no message ID");
    return { messageId };
  }

  async addReaction(
    _chatId: string,
    messageId: string,
    emoji: string
  ): Promise<string> {
    return larkAddReaction(this.client, messageId, emoji);
  }

  async removeReaction(
    _chatId: string,
    messageId: string,
    reactionId: string
  ): Promise<void> {
    return larkRemoveReaction(this.client, messageId, reactionId);
  }

  async fetchChatName(chatId: string, senderId?: string): Promise<string> {
    return larkGetChatName(this.client, chatId, senderId);
  }

  async chatOwners(chatId: string): Promise<{ hasAny: boolean; members: number } | "denied" | undefined> {
    return larkChatMembership(this.client, chatId, this.config.owners);
  }

  private scopeNoticeAt = 0;

  /**
   * Tell the primary owner, in a DM and at most once an hour, that this app
   * cannot list chat members, so allowsRequireOwnerInGroup is not enforced.
   */
  async noticeMissingMembersScope(): Promise<void> {
    const owner = this.config.owners[0];
    if (!owner || Date.now() - this.scopeNoticeAt < SCOPE_NOTICE_INTERVAL_MS) return;
    this.scopeNoticeAt = Date.now();
    const host = this.config.domain === "lark" ? "open.larksuite.com" : "open.feishu.cn";
    const url = `https://${host}/app/${this.config.appId}/auth?q=im:chat.members:read&op_from=openapi&token_type=tenant`;
    const text =
      "⚠️ This bot cannot read group members, so allowsRequireOwnerInGroup is not in effect: " +
      "anyone on allows is served in any group, whether an owner is in it or not.\n" +
      `Grant the app the im:chat.members:read scope: ${url}`;
    try {
      await sendMessage(this.client, owner, "post", await this.buildPost(text), { toUser: true });
    } catch (err) {
      logger.warn("failed to tell the owner about the missing scope", { err });
    }
  }

  async fetchSubMessages(messageId: string): Promise<SubMessageItem[]> {
    return larkFetchSubMessages(this.client, messageId);
  }

  async fetchMessage(messageId: string): Promise<FetchedMessage | null> {
    return larkFetchMessage(this.client, messageId);
  }

  async chatType(chatId: string): Promise<"p2p" | "group" | undefined> {
    return larkGetChatMode(this.client, chatId);
  }

  async sendRequest(chatId: string, sessionKey: string, request: AgentRequest, opts?: SendReplyOptions): Promise<string> {
    const card = requestCard(request, sessionKey);
    return sendMessage(this.client, chatId, "interactive", JSON.stringify(card), opts);
  }

  async sendMenu(chatId: string, menu: Menu, opts?: SendReplyOptions): Promise<string> {
    const id = await sendMessage(this.client, chatId, "interactive", JSON.stringify(menuCard(menu)), opts);
    this.menus.set(id, menu);
    // Oldest out: a menu forgotten here still settles, as title and outcome.
    if (this.menus.size > MENUS_KEPT) this.menus.delete(this.menus.keys().next().value!);
    return id;
  }

  async settleMenu(messageId: string, title: string, text: string, chosen?: MenuChoice): Promise<void> {
    const menu = this.menus.get(messageId);
    this.menus.delete(messageId);
    const picked: Chosen = { values: chosen?.values, button: (v) => v.cmd === chosen?.command };
    await this.settle(messageId, menu && chosen ? frozenCard(menuCard(menu), picked, text) : undefined, settledCard(title, text));
  }

  async settleRequest(messageId: string, request: AgentRequest, note: string, answer?: RequestAnswer): Promise<void> {
    const frozen = answer ? frozenCard(requestCard(request, ""), chosenFromAnswer(request, answer), note) : undefined;
    await this.settle(messageId, frozen, settledCard(request.title, note));
  }

  /** Put the used card in the message's place, or the plain one if Lark refuses it. */
  private async settle(messageId: string, frozen: Record<string, unknown> | undefined, plain: Record<string, unknown>): Promise<void> {
    if (frozen) {
      try {
        return await patchCard(this.client, messageId, frozen);
      } catch (err) {
        logger.warn("frozen card refused, settling plain", { err: (err as Error).message });
      }
    }
    await patchCard(this.client, messageId, plain);
  }

  async createChat(title: string, ownerId: string): Promise<CreatedChat> {
    const chatName = `Cork · ${title}`.slice(0, 60);
    const chatId = await larkCreateChat(this.client, chatName, ownerId);
    const host = this.config.domain === "lark" ? "applink.larksuite.com" : "applink.feishu.cn";
    return { chatId, chatName, link: `[${chatName}](https://${host}/client/chat/open?openChatId=${chatId})` };
  }

  async messageChatId(messageId: string): Promise<string | undefined> {
    return (await larkFetchMessage(this.client, messageId))?.chatId || undefined;
  }

  async fetchThreadMessages(threadId: string): Promise<ThreadMessageItem[]> {
    return larkFetchThreadMessages(this.client, threadId);
  }

  async fetchCardContent(messageId: string): Promise<string> {
    return larkFetchCardContent(this.client, messageId);
  }

  async getUserName(openId: string): Promise<string> {
    return larkGetUserName(this.client, openId);
  }

  async getBotName(openId: string): Promise<string> {
    return larkGetBotName(this.client, openId);
  }

  /**
   * Who the bot is, and who it works for.
   *
   * `owner` is `owners[0]` — the config's first entry, the one the bot can
   * name when it has to say whose go-ahead it is waiting for. Its name comes
   * from the name cache only: this is called while a session starts, so it
   * cannot wait on a lookup, and an id alone still identifies the owner.
   */
  botIdentity():
    | { name: string; openId: string; owner?: { name: string; openId: string } }
    | undefined {
    if (!this.botOpenId) return undefined;
    const ownerId = this.config.owners[0];
    return {
      name: this.botName,
      openId: this.botOpenId,
      ...(ownerId ? { owner: { name: cachedName(ownerId), openId: ownerId } } : {}),
    };
  }

  admitsEverywhere(id: string): boolean {
    const allows = this.config.allows ?? [];
    return this.config.owners.includes(id) || allows.includes("*") || allows.includes(id);
  }

  async downloadResource(
    messageId: string,
    fileKey: string,
    type: "image" | "file"
  ): Promise<{ buffer: Buffer; fileName?: string }> {
    return larkDownloadResource(this.client, messageId, fileKey, type);
  }
}
