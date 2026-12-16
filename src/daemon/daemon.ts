import type { Channel } from "../channels/types.js";
import { formatRequest } from "../session/requests.js";
import type { AgentRequest, RequestAnswer } from "../agent/types.js";
import { MessageRouter } from "../dispatcher/router.js";
import type { CorkConfig } from "../config/schema.js";
import { ensureDirs } from "../config/loader.js";
import { UdsServer, type ReplyMessage, type CommandMessage } from "./uds-server.js";
import { CommandSpool, writeCommandResult, type SpoolCommand } from "./command-spool.js";
import { writeSkills } from "../skills/index.js";
import { paths } from "../config/paths.js";
import { WebServer } from "../web/server.js";
import { getLogger } from "../logger.js";

const logger = getLogger("daemon");

/** How long warming a new chat's session waits on its name. */
const CHAT_NAME_TIMEOUT_MS = 3000;

export class CorkDaemon {
  private router: MessageRouter;
  private channels: Channel[] = [];
  private udsServer: UdsServer;
  private webServer: WebServer | null = null;
  private commandSpool: CommandSpool | null = null;
  private running = false;
  /** Request cards still showing controls, by request id. */
  private requestCards = new Map<string, { channel: Channel; messageId: string; request: AgentRequest }>();

  constructor(
    private config: CorkConfig,
    channels: Channel[],
    socketPath?: string
  ) {
    this.router = new MessageRouter(config);
    this.channels = channels;
    this.udsServer = new UdsServer(socketPath || paths.socketPath);
  }

  get dispatcher(): MessageRouter {
    return this.router;
  }

  async start(): Promise<void> {
    ensureDirs();
    logger.info("starting cork daemon");

    // Before anything can start an agent — an inbound message or an autopilot
    // resume — so every session is told who the bot is when it starts. Looked
    // up at launch time, which also covers an identity resolved late.
    this.router.sessionManager.identify = (channel) =>
      this.findChannel({ channel })?.botIdentity?.();

    // Refresh ~/.cork/claude-settings.json (PreCompact hook) so it points at
    // the hooks shipped with the running cork install.
    this.router.sessionManager.writeClaudeSettings();

    // Refresh cork's injected skills so the on-disk copies match this cork
    // version. A skill reads the bot app id from config at runtime, so nothing
    // is passed in here. Never throws.
    writeSkills();

    // Start UDS server
    await this.udsServer.start();
    logger.info("UDS server started");

    // Handle replies from Claude via UDS → forward to Lark
    this.udsServer.on("reply", (msg: ReplyMessage) => {
      this.handleReply(msg).catch((err) => logger.error("reply handling failed", { err }));
    });

    // Commands the model issues through the channel MCP's `cork` tool. Each is
    // answered on the same socket, so the tool call returns what cork did.
    this.udsServer.on("command", (msg: CommandMessage) => {
      void this.router.sessionManager
        .runModelCommand(msg.corkSessionKey, msg.command)
        .catch((err: Error) => {
          logger.error("model command failed", { err, command: msg.command });
          return { ok: false, text: `cork failed: ${err.message}` };
        })
        .then((res) => {
          this.udsServer.sendToChannel(msg.corkSessionKey, {
            type: "command-result",
            requestId: msg.requestId,
            ok: res.ok,
            text: res.text,
          });
        });
    });

    // Handle session errors (starting timeout, etc.)
    this.router.sessionManager.on("error", (sessionKey: string, errorMsg: string) => {
      this.handleSessionError(sessionKey, errorMsg);
    });

    // Things cork itself has to say — an autopilot run finished, stalled, or could
    // not be restarted. Unlike "error" these are not failures, so they carry no
    // warning sign of their own.
    this.router.sessionManager.on(
      "notify",
      (sessionKey: string, text: string, opts?: { endsTurn?: boolean }) => {
        this.handleSessionNotice(sessionKey, text, opts?.endsTurn);
      }
    );

    // The agent is waiting on a person: a permission, a question. Posted as
    // text and answered with `/pick`; a channel that can render buttons would
    // build the same RequestAnswer from them (SessionManager.answerRequest).
    this.router.sessionManager.on("request", (sessionKey: string, request: AgentRequest) => {
      this.postRequest(sessionKey, request);
    });
    // Keep a request's card honest once it is settled, however that happened:
    // answered here, from the web, with `/pick`, or withdrawn by the agent.
    this.router.sessionManager.on(
      "requestAnswered",
      (_key: string, request: AgentRequest, answer: RequestAnswer) => {
        this.settleCard(request, "cancel" in answer ? "⏹ Cancelled" : "✅ Answered", answer);
      }
    );
    this.router.sessionManager.on("requestResolved", (_key: string, id: string) => {
      // After any requestAnswered for the same id, which says more.
      setImmediate(() => {
        const card = this.requestCards.get(id);
        if (card) this.settleCard(card.request, "⏹ No longer waiting");
      });
    });

    // Start channels (Lark WebSocket, etc.)
    for (const channel of this.channels) {
      logger.info("starting channel", { channel: channel.name });
      await channel.start(this.router);
    }

    // Browser terminal — opt-in (absent from config ⇒ never listens).
    if (this.config.web) {
      this.webServer = new WebServer(this.config.web, this.router.sessionManager);
      try {
        await this.webServer.start();
      } catch (err) {
        // A busy port must not take the daemon down with it.
        logger.error("web terminal failed to start", { err });
        this.webServer = null;
      }
    }

    // Command spool: CLI → daemon control channel (new-chat orchestration, …).
    // Started last, after channels and the session manager are up, so a command
    // consumed on the first tick already has everything it needs to act.
    this.commandSpool = new CommandSpool((cmd) => this.handleCommand(cmd));
    this.commandSpool.start();

    this.running = true;
    logger.info("cork daemon started");

    // Last: pick up any session that was mid-long-task when cork stopped. It
    // starts agents, so everything they talk to has to be up first.
    const resumed = this.router.sessionManager.resumeAutopilots();
    if (resumed.length > 0) {
      logger.info("resumed autopilot runs", { count: resumed.length });
    }

    void this.router.sessionManager.wakeInterrupted();
    this.router.sessionManager.restoreLocalSessions();
    this.router.sessionManager.startIdleStop();
  }

  async stop(): Promise<void> {
    logger.info("stopping cork daemon");
    this.running = false;

    this.commandSpool?.stop();
    this.commandSpool = null;

    await this.webServer?.stop();

    for (const channel of this.channels) {
      await channel.stop();
    }

    await this.router.shutdown();
    await this.udsServer.stop();
    logger.info("cork daemon stopped");
  }

  isRunning(): boolean {
    return this.running;
  }

  /**
   * Dispatch a command enqueued by a CLI (see command-spool.ts). One switch arm
   * per command; unknown commands are logged and dropped. Handlers are added as
   * the commands they carry are implemented (prepare_session, send_message, …).
   */
  private async handleCommand(command: SpoolCommand): Promise<void> {
    logger.info("handling spool command", { cmd: command.cmd });
    switch (command.cmd) {
      case "create_session":
        this.handleCreateSession(command.args);
        break;
      case "send_message":
        this.handleSendMessage(command.args);
        break;
      case "link_chat":
      case "unlink_chat":
        await this.handleLink(command.cmd, command.args);
        break;
      case "chat_allows":
        this.handleChatAllows(command.args);
        break;
      default:
        logger.warn("unknown spool command", { cmd: command.cmd });
    }
  }

  /**
   * `cork link` / `cork unlink`. The CLI checked the same rules against the
   * records on disk and waits for the record to change, so a refusal here —
   * something changed in between — shows there as the change never landing.
   */
  private async handleLink(cmd: string, args: Record<string, unknown>): Promise<void> {
    const channel = typeof args.channel === "string" ? args.channel : "lark";
    const chatId = typeof args.chatId === "string" ? args.chatId : "";
    const to = typeof args.to === "string" ? args.to : "";
    const answer = (res: { ok: boolean; error?: string }) =>
      writeCommandResult(args.resultId, res);
    if (!chatId || (cmd === "link_chat" && !to)) {
      logger.warn("link command missing arguments", { cmd, args });
      answer({ ok: false, error: "missing arguments" });
      return;
    }
    const mgr = this.router.sessionManager;
    let res;
    if (cmd === "link_chat") {
      // A chat cork has no record of could be a direct message — its id does
      // not say — so the channel is asked before one is linked.
      // Refused when the channel cannot say: a direct message linked away
      // would leave the owner nowhere to talk to the session handling it.
      const known = mgr.sessionKeyFor(channel, chatId);
      const adapter = this.channels.find((c) => c.name === channel);
      const type = known
        ? "group"
        : adapter?.chatType
          ? await adapter.chatType(chatId).catch(() => undefined)
          : "group";
      res = type
        ? mgr.link(channel, chatId, to, type)
        : { ok: false as const, error: `could not tell whether ${chatId} is a direct message; try again` };
    } else {
      res = mgr.unlink(channel, chatId);
    }
    answer(res);
    if (!res.ok) {
      logger.warn("link command refused", { cmd, chatId, to, error: res.error });
      return;
    }
    // A chat linked before anyone spoke in it has only its id for a name, and
    // the name is what tells the session which chat a message came from.
    this.fetchChatName(channel, chatId).then((name) => {
      if (name) mgr.setChatName(channel, chatId, name);
    });
  }

  /**
   * `cork allow` / `cork disallow`: a chat's own allows, live on its next
   * message. Nothing is posted to the chat; cork.log is the record.
   */
  private handleChatAllows(args: Record<string, unknown>): void {
    const channel = typeof args.channel === "string" ? args.channel : "lark";
    const chatId = typeof args.chatId === "string" ? args.chatId : "";
    const ids = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [];
    const add = ids(args.add);
    const remove = ids(args.remove);
    const answer = (res: { ok: boolean; error?: string } & Record<string, unknown>) =>
      writeCommandResult(args.resultId, res);
    const adapter = this.channels.find((c) => c.name === channel);
    if (!adapter?.admitsEverywhere) {
      answer({ ok: false, error: `allows are not supported on ${channel}` });
      return;
    }
    if (!chatId || (!add.length && !remove.length)) {
      answer({ ok: false, error: "missing arguments" });
      return;
    }
    const change = this.router.sessionManager.updateChatAllows(
      channel,
      chatId,
      add,
      remove,
      adapter.admitsEverywhere.bind(adapter)
    );
    if (!change) {
      answer({ ok: false, error: `cork has no record of ${chatId}: it needs a message there, or \`cork session create\`` });
      return;
    }
    logger.info("chat allows changed from the CLI", {
      channel,
      chatId,
      added: change.added,
      removed: change.removed,
      unchanged: change.unchanged,
      by: typeof args.by === "string" ? args.by : undefined,
    });
    answer({ ok: true, ...change });
  }

  /**
   * Send a cork-initiated message to a chat (the new-chat greeting, …). `chatId`
   * and text or files are required; `channel` selects which channel to send through
   * (defaults to the first), and `at` @mentions the given open ids. Best-effort:
   * a failure is logged, never thrown.
   */
  private handleSendMessage(args: Record<string, unknown>): void {
    const chatId = typeof args.chatId === "string" ? args.chatId : undefined;
    const text = typeof args.text === "string" ? args.text : "";
    const files = normalizeStringList(args.files);
    if (!chatId || (!text.trim() && !files?.length)) {
      logger.warn("send_message missing chatId or content", { chatId });
      return;
    }
    const channelName =
      typeof args.channel === "string" ? args.channel : undefined;
    const channel = channelName
      ? this.channels.find((c) => c.name === channelName)
      : this.channels[0];
    if (!channel) {
      logger.error("send_message: no channel to send through", { channelName });
      return;
    }
    channel
      .sendReply(chatId, text, { atUserIds: normalizeStringList(args.at), ...(files ? { files } : {}) })
      .then(() => logger.info("sent cork message", { chatId }))
      .catch((err) => logger.error("send_message failed", { chatId, err }));
  }

  /**
   * Create and warm a session for the new-chat flow. `channel` and `chatId` are
   * required; `workspace` defaults to the configured one, and `mentionRequired`
   * is passed through so the freshly created group answers without an @mention.
   */
  private handleCreateSession(args: Record<string, unknown>): void {
    const channel = typeof args.channel === "string" ? args.channel : undefined;
    const chatId = typeof args.chatId === "string" ? args.chatId : undefined;
    if (!channel || !chatId) {
      logger.warn("create_session missing channel/chatId", { args });
      return;
    }
    // The name is looked up before warming, not after: claude takes it as
    // `--name` at launch only. A lookup costs far less than claude's startup,
    // and one that fails or hangs warms the session unnamed. A name given with
    // the command is used as is — the bot may not be in the chat yet to look.
    const given = typeof args.chatName === "string" && args.chatName.trim() ? args.chatName.trim() : undefined;
    const named = given ? Promise.resolve(given) : this.fetchChatName(channel, chatId);
    named.then((chatName) => {
      this.router.sessionManager.prepareSession({
        channel,
        chatId,
        threadId: typeof args.threadId === "string" ? args.threadId : undefined,
        workspace: typeof args.workspace === "string" ? args.workspace : undefined,
        mentionRequired:
          typeof args.mentionRequired === "boolean"
            ? args.mentionRequired
            : undefined,
        ownerNotices:
          typeof args.ownerNotices === "boolean" ? args.ownerNotices : undefined,
        chatName,
      });
      logger.info("prepared session", { channel, chatId, chatName });
    });
  }

  private async fetchChatName(channel: string, chatId: string): Promise<string | undefined> {
    const adapter = this.channels.find((c) => c.name === channel);
    if (!adapter?.fetchChatName) return undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(""), CHAT_NAME_TIMEOUT_MS);
    });
    try {
      const name = await Promise.race([adapter.fetchChatName(chatId), timeout]);
      return name || undefined;
    } catch (err) {
      logger.warn("could not fetch chat name", { channel, chatId, err });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Take the acks a session is holding off the messages that carry them.
   * Best-effort: a reaction that cannot be removed is already gone from the
   * queue, so a failure costs one stale emoji, never a retry loop.
   */
  /** `chatId` set: only that chat's acks — the chat a reply went to. Unset:
   * all of them, for a reply that chose silence and so went to no chat. */
  private clearAcks(sessionKey: string, chatId: string, channel: Channel, only?: string): void {
    for (const pending of this.router.sessionManager.takePendingReactions(
      sessionKey,
      only
    )) {
      channel
        .removeReaction(pending.chatId ?? chatId, pending.messageId, pending.reactionId)
        .catch((err) => {
          logger.debug("failed to remove ack reaction", { err });
        });
    }
  }

  private async handleReply(msg: ReplyMessage): Promise<void> {
    const sessionKey = msg.corkSessionKey;
    // The tool call waits on this. A failure is only ever "send error": the
    // channel's own error (codes, request ids) is for the log, not the model,
    // which can do nothing with it but repeat it to the chat.
    const answer = (ok: boolean, messageId?: string): void => {
      if (!msg.requestId) return;
      this.udsServer.sendToChannel(sessionKey, {
        type: "command-result",
        requestId: msg.requestId,
        ok,
        text: ok ? "sent" : "send error",
        ...(messageId ? { messageId } : {}),
      });
    };
    const session = this.router.sessionManager.getSessionByKey(sessionKey);
    if (!session) {
      logger.warn("reply for unknown session", { sessionKey });
      answer(false);
      return;
    }

    // Any reply, an empty one included, answers what the turn owed the chat.
    this.router.sessionManager.noteReply(sessionKey);

    const ownChat = session.meta.chatId;
    const content = msg.content;

    // Find the channel to send through
    const channel = this.findChannel(session.meta);
    if (!channel) {
      // Nothing can be unacked without a channel to call — the acks stay
      // queued for the timeout sweep.
      logger.error("no channel found for reply", { sessionKey });
      answer(false);
      return;
    }

    // Empty text with attachments is a reply of attachments alone — only both
    // empty is the model choosing not to answer. Treating a files-only reply as
    // silence dropped the files without a word.
    if (!content?.trim() && !msg.files?.length) {
      // The model did call the reply tool, it just had nothing to send — it
      // read a message meant for someone else, or let an exchange end. That
      // still counts as answering, so the acks come off. Not logged: it is a
      // normal outcome, and one the model is told to reach for.
      this.clearAcks(sessionKey, ownChat, channel);
      answer(true);
      return;
    }

    const chatId = await this.replyChat(sessionKey, ownChat, channel, msg);
    if (!chatId) {
      answer(false);
      return;
    }
    const ownedThread = chatId === ownChat ? this.threadReplyOpts(session) : undefined;
    const quote = msg.replyToMessageId;
    // A main session only replies in a thread when it quotes a message there.
    // Lark's native reply handles that itself; Slack needs the remembered root.
    const slackRoot = !ownedThread && quote && channel.name === "slack"
      ? this.router.sessionManager.inboundThreadRoot(sessionKey, chatId, quote)
      : undefined;
    const replyOpts = this.replyTarget(chatId === ownChat ? session : undefined, quote, slackRoot);

    logger.info("forwarding reply", {
      sessionKey,
      channel: channel.name,
      chatId,
      threadId: session.meta.threadId,
      inThread: replyOpts?.replyInThread === true,
      contentLen: content.length,
      files: msg.files?.length ?? 0,
      at: !!msg.at,
    });

    channel
      .sendReply(chatId, content, {
        ...replyOpts,
        files: msg.files,
        // Passed on as given. Whether an id can actually carry a mention is a
        // per-channel question — Lark accepts only its open ids — so the
        // channel decides, not the daemon.
        ...(msg.at?.length
          ? { atUserIds: Array.isArray(msg.at) ? msg.at : [msg.at] }
          : {}),
      })
      .then((res) => {
        // Everything acked so far, not just the oldest one: see
        // takePendingReactions for why a reply cannot name the message it
        // answers, and why speaking at all settles the whole backlog.
        this.clearAcks(sessionKey, ownChat, channel, chatId);
        // No id back means nothing went out: the text was empty and every
        // attachment failed, each already logged by the channel.
        if (!res?.messageId) logger.error("reply sent nothing", { sessionKey, channel: channel.name });
        answer(!!res?.messageId, res?.messageId);
      })
      .catch((err) => {
        logger.error("failed to send reply", { sessionKey, channel: channel.name, err });
        answer(false);
      });
  }

  /**
   * The chat a reply goes to, or undefined when it may not be sent.
   *
   * The session's own chat unless the model names another, which must be a
   * chat linked to this session. A quoted message decides on its own where a
   * reply lands — the channel replies in the message's chat whatever else is
   * asked — so it has to be in that same chat: naming one chat and quoting
   * another is refused rather than sent to either. A quote cork cannot place
   * is allowed only in the session's own chat.
   */
  private async replyChat(
    sessionKey: string,
    ownChat: string,
    channel: Channel,
    msg: ReplyMessage
  ): Promise<string | undefined> {
    const mgr = this.router.sessionManager;
    const chatId = msg.chatId || ownChat;
    if (chatId !== ownChat && !mgr.mayReplyTo(sessionKey, chatId)) {
      logger.warn("reply to a chat not linked to this session", { sessionKey, chatId });
      return undefined;
    }
    const quote = msg.replyToMessageId;
    if (!quote) return chatId;
    // Looked up only for another chat: a quote in the session's own chat
    // that cork does not remember is let through unchecked, as it always was,
    // rather than costing every such reply a round trip.
    const quotedChat =
      mgr.inboundChat(sessionKey, quote) ??
      (chatId !== ownChat
        ? await channel.messageChatId?.(quote).catch(() => undefined)
        : undefined);
    if (quotedChat ? quotedChat !== chatId : chatId !== ownChat) {
      logger.warn("reply quotes a message in another chat", { sessionKey, chatId, quotedChat });
      return undefined;
    }
    return chatId;
  }

  private handleSessionError(sessionKey: string, errorMsg: string): void {
    this.handleSessionNotice(sessionKey, `⚠️ ${errorMsg}`, true);
  }

  /** A notice from cork about this session, posted as-is. */
  private handleSessionNotice(sessionKey: string, text: string, endsTurn = false): void {
    if (text) this.postToSessionChat(sessionKey, text);
    if (!endsTurn) return;
    // A turn that ended without a reply: nothing else would take its acks off.
    const session = this.router.sessionManager.getSessionByKey(sessionKey);
    const channel = session && this.findChannel(session.meta);
    if (session && channel) this.clearAcks(sessionKey, session.meta.chatId, channel);
  }

  /**
   * Show a request where owner notices go: as the channel's own controls when
   * it has them (a Lark card), else as text answered with `/pick`.
   */
  private postRequest(sessionKey: string, request: AgentRequest): void {
    const session = this.router.sessionManager.getSessionByKey(sessionKey);
    if (!session) return;
    const channel = this.findChannel(session.meta);
    if (!channel?.sendRequest || !this.router.sessionManager.announcesToOwner(session.meta)) {
      this.postToSessionChat(sessionKey, formatRequest(request));
      return;
    }
    const send = channel.sendRequest.bind(channel);
    send(session.meta.chatId, sessionKey, request, this.threadReplyOpts(session))
      .then((messageId) => {
        if (messageId) this.requestCards.set(request.id, { channel, messageId, request });
      })
      .catch((err) => {
        logger.warn("request card not sent, posting text instead", { err: (err as Error).message });
        this.postToSessionChat(sessionKey, formatRequest(request));
      });
  }

  /** Replace a request's card with its outcome, once. */
  private settleCard(request: AgentRequest, note: string, answer?: RequestAnswer): void {
    const card = this.requestCards.get(request.id);
    if (!card) return;
    this.requestCards.delete(request.id);
    card.channel
      .settleRequest?.(card.messageId, request, note, answer)
      .catch((err) => logger.warn("request card not updated", { err: (err as Error).message }));
  }

  private postToSessionChat(sessionKey: string, text: string): void {
    const session = this.router.sessionManager.getSessionByKey(sessionKey);
    if (!session) return;
    // Errors and autopilot progress are for the owner, not a public group.
    if (!this.router.sessionManager.announcesToOwner(session.meta)) {
      logger.info("notice not posted: chat has no ownerNotices", { sessionKey, text: text.slice(0, 120) });
      return;
    }

    const channel = this.findChannel(session.meta);
    if (!channel) return;

    channel
      .sendReply(session.meta.chatId, text, this.threadReplyOpts(session))
      .catch((err) => {
        logger.error("failed to send session message", { err });
      });
  }

  /**
   * Where a reply goes. A thread session's own chat gets it in the thread,
   * and a quote the model asked for is dropped there: a thread shows no quote,
   * so honouring it could only move the reply to another thread. Elsewhere the
   * quote stands — inside the thread it came from when `threadRoot` (Slack's
   * remembered root) is given.
   */
  private replyTarget(
    ownSession: Parameters<CorkDaemon["threadReplyOpts"]>[0] | undefined,
    quote?: string,
    threadRoot?: string
  ): { replyToMessageId: string; replyInThread: boolean } | undefined {
    const thread = ownSession ? this.threadReplyOpts(ownSession) : undefined;
    if (thread) return thread;
    return quote ? { replyToMessageId: threadRoot ?? quote, replyInThread: !!threadRoot } : undefined;
  }

  /**
   * How to address a reply so it lands in the session's thread, or undefined
   * for an ordinary chat.
   *
   * Lark has no "post to thread X" call — a reply joins a thread by quoting a
   * message already in it, so this needs some message id to aim at. The root
   * is the one that is always available: it is fixed for the thread's lifetime
   * and stored in the session record, whereas the last inbound id lives only
   * in memory and is empty after a restart — which used to send a thread
   * session's replies into the main chat instead.
   *
   * The last inbound id remains as a fallback for sessions recorded before the
   * root was stored; the next message in the thread fills it in for good.
   */
  private threadReplyOpts(session: {
    meta: { threadId?: string; threadRootId?: string };
    lastInboundMessageId?: string;
  }): { replyToMessageId: string; replyInThread: boolean } | undefined {
    if (!session.meta.threadId) return undefined;
    const anchor = session.meta.threadRootId ?? session.lastInboundMessageId;
    return anchor
      ? { replyToMessageId: anchor, replyInThread: true }
      : undefined;
  }

  private findChannel(meta: { channel?: string }): Channel | undefined {
    // Route the reply back through the channel the session belongs to. Falls
    // back to the first channel for pre-multichannel sessions with no `channel`
    // recorded (those predate Telegram support and are all Lark).
    if (meta.channel) {
      const match = this.channels.find((c) => c.name === meta.channel);
      if (match) return match;
    }
    return this.channels[0];
  }
}

/** Coerce a spool arg into a string list: an array (filtered), a lone string, or
 * nothing. Used for mentions and file paths on send_message. */
function normalizeStringList(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const strs = v.filter((x): x is string => typeof x === "string");
    return strs.length > 0 ? strs : undefined;
  }
  if (typeof v === "string") return [v];
  return undefined;
}
