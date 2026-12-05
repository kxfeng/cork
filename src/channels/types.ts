export interface IncomingMessage {
  /** Channel name this message came from (e.g. "lark", "telegram"). Prefixes the
   * session key so different channels never share a session, and lets the daemon
   * route the reply back through the right channel. */
  channel: string;
  chatId: string;
  chatType: "p2p" | "group";
  messageId: string;
  senderId: string;
  text: string;
  chatName?: string;
  /** Lark thread id (omt_…) when the message belongs to a thread. Routes the
   * message to a per-thread session (`lark_<chatId>_<threadId>`). Absent for
   * ordinary whole-chat messages. */
  threadId?: string;
  /**
   * Id of the message a thread hangs off. Only a message inside a thread has
   * one, and it is the only durable way to address that thread: the thread id
   * is not a message id, and the thread listing API leaves the root out, so
   * this is available exactly while the message is being handled.
   */
  threadRootId?: string;
  /**
   * Display name of the sender, when it could be resolved. Surfaced to the
   * model as a `sender` attribute on the channel tag — `senderId` alone is an
   * opaque `ou_…` that names nobody, while a forwarded sub-message has carried
   * a readable `sender=` all along.
   */
  senderName?: string;
  /**
   * Whether this message @mentioned the bot itself, surfaced as the
   * `mentionYou` attribute. The channel already computes this to decide
   * whether to wake at all — passing the answer on costs one boolean, whereas
   * passing the raw mention ids would make the model redo the same matching
   * against an id whose form varies by transport.
   *
   * Group chats only: a DM addresses the bot by existing, so the question
   * never arises and a blanket `false` there would read as a denial.
   *
   * A companion "was a mention required" flag would add nothing: a group that
   * requires one never delivers a message without it, so alongside a visible
   * `false` that flag could only ever read `false` too.
   *
   * It describes THIS message, not quoted or forwarded history — otherwise
   * forwarding any transcript that names the bot would read as summoning it.
   * It is also not a verdict on whether to answer: a thread the bot itself
   * started, or a mention-off group, delivers messages that mention nobody
   * and still expect a reply.
   */
  mentionsYou?: boolean;
  /**
   * The text as a chat command would be typed, with a leading mention of the
   * bot removed. Only the command matcher reads this; `text` — what the model
   * sees — keeps every mention it arrived with.
   *
   * Absent when the channel has nothing to strip, in which case the matcher
   * falls back to `text`.
   */
  commandText?: string;
  /**
   * Whether the sender may run chat commands. Only owners may: an allowed
   * sender — person or bot — is a correspondent, not an operator, and their
   * `/exit` reaches the model as text. Absent on channels with no such split,
   * where every admitted sender may command.
   */
  fromOwner?: boolean;
  /**
   * Who this message @mentioned, in order, with open ids — what lets the model
   * @ them back, and lets `/allow @someone` name its targets. Only this
   * message's own mentions, not those inside a quote or a forward.
   */
  mentions?: MentionRef[];
}

/** What SessionManager.updateAllows did, by id: which changed and which were already so. */
export interface AllowsChange {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export interface MentionRef {
  name: string;
  id: string;
  /** This bot. */
  self?: boolean;
}

export interface ReplyResult {
  messageId: string;
}

export interface SendReplyOptions {
  /** Reply to this specific message (Lark `im.message.reply`) instead of
   * blasting to the chat. Required to land a reply inside a thread. */
  replyToMessageId?: string;
  /** Ask Lark to place the reply in the message's thread. */
  replyInThread?: boolean;
  /** Local file paths to upload and send after the text, one message each. */
  files?: string[];
  /** Open ids to @mention at the head of the message. Lark renders these as real
   * mentions; other channels ignore them. Used by cork-initiated messages such
   * as the new-chat greeting. */
  atUserIds?: string[];
}

export interface DispatchResult {
  /** True if the reply was sent synchronously (e.g. command); false if reply will arrive async via Claude. */
  syncReplied: boolean;
}

export interface Dispatcher {
  handleMessage(channel: Channel, message: IncomingMessage): Promise<DispatchResult>;
  resolveSessionKey?(channel: string, chatId: string, threadId?: string): string;
  /** Whether cork's notices for the owner may be posted in this chat. */
  ownerNoticesIn?(channel: string, chatId: string, threadId?: string): boolean;
  /** Whether a session record already exists (in memory or on disk) for this
   * chat/thread — used to detect a brand-new thread that needs seeding. */
  sessionExists?(channel: string, chatId: string, threadId?: string): boolean;
  /** Track an ack reaction to be removed when Claude replies. */
  trackPendingReaction?(
    channel: string,
    chatId: string,
    messageId: string,
    reactionId: string,
    threadId?: string
  ): void;
  /** Who `/allow` let into this chat: they may talk to the bot, not command it. */
  getAllows?(channel: string, chatId: string): string[];
  /** Whether a group chat currently requires an @bot mention. */
  getMentionRequired?(channel: string, chatId: string): boolean;
  /** Set a group chat's @bot mention requirement. */
  setMentionRequired?(channel: string, chatId: string, value: boolean): void;
  /** Tear down every session for a chat nobody can reach any more — it was
   * disbanded, or the bot was removed from it. Returns the keys destroyed. */
  destroyChatSessions?(channel: string, chatId: string): string[];
}

export interface Channel {
  readonly name: string;
  start(dispatcher: Dispatcher): Promise<void>;
  stop(): Promise<void>;
  /** The bot's own name and id on this channel, once known, plus the primary
   * owner it works for. Handed to each new session so the model can tell which
   * @ in a message is aimed at it, and whose go-ahead a guest's request needs.
   * `owner.name` is "" when nothing has looked that id up yet. */
  botIdentity?():
    | { name: string; openId: string; owner?: { name: string; openId: string } }
    | undefined;
  /** Whether this sender may talk to the bot in every chat already — an owner,
   * or on the channel-wide allows list. Absent where the channel has no allows,
   * and `/allow` is refused there. */
  admitsEverywhere?(id: string): boolean;
  /** `content` may be empty when `opts.files` is not: the reply is then the
   * attachments alone, and no text message is sent. */
  sendReply(
    chatId: string,
    content: string,
    opts?: SendReplyOptions
  ): Promise<ReplyResult>;
  /** Send a standalone image, failing rather than posting its local path. */
  sendImage?(
    chatId: string,
    filePath: string,
    opts?: Pick<SendReplyOptions, "replyToMessageId" | "replyInThread">
  ): Promise<ReplyResult>;
  addReaction(
    chatId: string,
    messageId: string,
    emoji: string
  ): Promise<string>;
  removeReaction(
    chatId: string,
    messageId: string,
    reactionId: string
  ): Promise<void>;
  /**
   * Human-readable title of a chat. Optional: a channel that cannot look one
   * up just leaves sessions named after their chat id.
   */
  fetchChatName?(chatId: string, senderId?: string): Promise<string>;
  /**
   * The chat a message is in, or undefined when it cannot be found. A reply
   * quoting a message lands in that message's chat, so a reply meant for one
   * chat is checked against it. Optional: without it only messages cork
   * delivered itself can be quoted outside a session's own chat.
   */
  messageChatId?(messageId: string): Promise<string | undefined>;
  /** Whether a chat is a direct message or a group, or undefined when it
   * cannot be told. A chat id alone does not say. */
  chatType?(chatId: string): Promise<"p2p" | "group" | undefined>;
}
