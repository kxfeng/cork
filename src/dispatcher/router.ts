import type { AgentRequest, RequestAnswer } from "../agent/types.js";
import type {
  Channel,
  IncomingMessage,
  Dispatcher,
  DispatchResult,
} from "../channels/types.js";
import type { CorkConfig } from "../config/schema.js";
import { SessionManager } from "../session/manager.js";
import { handleCommand } from "./commands.js";
import { ChatQueue } from "./queue.js";
import { getLogger } from "../logger.js";

const logger = getLogger("dispatcher");

export class MessageRouter implements Dispatcher {
  public readonly sessionManager: SessionManager;
  private queue = new ChatQueue();

  constructor(private config: CorkConfig) {
    this.sessionManager = new SessionManager(config);
  }

  pendingRequest(sessionKey: string, requestId: string): AgentRequest | null {
    return this.sessionManager.pendingRequests(sessionKey).find((r) => r.id === requestId) ?? null;
  }

  answerRequest(sessionKey: string, requestId: string, answer: RequestAnswer): boolean {
    return this.sessionManager.answerRequest(sessionKey, requestId, answer);
  }

  async handleMessage(
    channel: Channel,
    message: IncomingMessage
  ): Promise<DispatchResult> {
    logger.debug("enqueuing message", { messageId: message.messageId, chatId: message.chatId });
    let syncReplied = false;
    if (message.threadId && !this.sessionThreadId(message.channel, message.threadId)) {
      // Keep the original thread visible to the model and command replies,
      // while dispatching and serializing on the chat's main session.
      message = { ...message, sourceThreadId: message.threadId, threadId: undefined };
    }
    // Serialize per session (channel + chat, or thread within a chat), not per
    // chat — so different threads in one group, and different channels, run
    // concurrently instead of blocking each other, while messages within one
    // thread stay ordered.
    // Keyed by the chat/thread itself rather than by session id: a message can
    // arrive before the session exists, and the queue only needs a stable
    // string to serialize on.
    const queueKey = `${message.channel}\u0000${message.chatId}\u0000${
      message.threadId ?? ""
    }`;
    await this.queue.enqueue(queueKey, async () => {
      logger.debug("dequeued, processing", { messageId: message.messageId });
      try {
        // A linked chat's messages all go to the session it is linked to, as
        // text: no command runs there — not even an owner's — since the
        // session they would act on is not this chat's.
        if (!this.sessionManager.linkOf(message.channel, message.chatId)) {
          // Ensure session is loaded into memory for both commands and messages
          this.sessionManager.ensureSession(message);

          // Try command first
          const cmdResult = await handleCommand(
            channel,
            message,
            this.sessionManager
          );
          if (cmdResult.handled) {
            syncReplied = true;
            return;
          }
        }

        // Route to session via UDS
        await this.sessionManager.dispatch(message);
      } catch (err) {
        logger.error("error handling message", { err, chatId: message.chatId });
        try {
          // For the owner only: in a public group it is noise, and the log has it.
          if (this.ownerNoticesIn(message.channel, message.chatId, message.threadId)) {
            await channel.sendReply(
              message.chatId,
              `❌ Internal error: ${(err as Error).message}`
            );
          }
          // Answered or not, nothing more is coming for this message.
          syncReplied = true;
        } catch {
          logger.error("failed to send error reply");
        }
      }
    });
    return { syncReplied };
  }

  private sessionThreadId(channel: string, threadId?: string): string | undefined {
    if ((channel === "lark" || channel === "slack") && this.config.channels[channel]?.threadSessions !== true) {
      return undefined;
    }
    return threadId;
  }

  ownerNoticesIn(channel: string, chatId: string, threadId?: string): boolean {
    return this.sessionManager.ownerNoticesIn(channel, chatId, this.sessionThreadId(channel, threadId));
  }

  resolveSessionKey(channel: string, chatId: string, threadId?: string): string {
    // "" when the chat has no session yet — this only feeds log context.
    return this.sessionManager.sessionKeyFor(channel, chatId, this.sessionThreadId(channel, threadId)) ?? "";
  }

  sessionExists(channel: string, chatId: string, threadId?: string): boolean {
    // A linked chat's threads have no records of their own, so every message
    // in one would look like the start of a new thread and be seeded with the
    // whole thread again. The session handling it reads a thread's history
    // when it needs to, as it does the chat's.
    if (this.sessionManager.linkOf(channel, chatId)) return true;
    return this.sessionManager.sessionExists(channel, chatId, this.sessionThreadId(channel, threadId));
  }

  getAllows(channel: string, chatId: string): string[] {
    return this.sessionManager.getAllows(channel, chatId);
  }

  getMentionRequired(channel: string, chatId: string): boolean {
    return this.sessionManager.getMentionRequired(channel, chatId);
  }

  setMentionRequired(channel: string, chatId: string, value: boolean): void {
    this.sessionManager.setMentionRequired(channel, chatId, value);
  }

  destroyChatSessions(channel: string, chatId: string): string[] {
    return this.sessionManager.destroyChatSessions(channel, chatId);
  }

  trackPendingReaction(
    channel: string,
    chatId: string,
    messageId: string,
    reactionId: string,
    threadId?: string
  ): void {
    // The session that will answer: a linked chat's ack is cleared by the
    // reply of the session it is linked to.
    const key = this.sessionManager.deliveryKey(channel, chatId, this.sessionThreadId(channel, threadId));
    if (!key) return;
    this.sessionManager.trackPendingReaction(key, messageId, reactionId, chatId);
  }

  async shutdown(): Promise<void> {
    await this.sessionManager.shutdown();
  }
}
