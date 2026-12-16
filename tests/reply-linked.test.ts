import { describe, it, expect, vi } from "vitest";
import { CorkDaemon } from "../src/daemon/daemon.js";
import type { ReplyMessage } from "../src/daemon/uds-server.js";
import type { SendReplyOptions } from "../src/channels/types.js";

/**
 * Replying into a chat linked to the session.
 *
 * The model names the chat with `chatId`; without it the reply goes to the
 * session's own chat. Only that chat and chats linked to the session are
 * accepted. A quote decides by itself where a reply lands, so it must be in
 * the chat named — a mismatch is refused, not sent to either.
 */

interface Sent {
  chatId: string;
  opts?: SendReplyOptions;
}

function daemonWith(opts: {
  platform?: "lark" | "slack";
  dedicatedThreadRoot?: string;
  linked?: string[];
  inbound?: Record<string, string>;
  inboundRoots?: Record<string, string>;
  lookup?: Record<string, string>;
}) {
  const sent: Sent[] = [];
  const results: Array<{ ok: boolean }> = [];
  const lookups: string[] = [];
  const daemon = Object.create(CorkDaemon.prototype) as any;
  const channel = {
    name: opts.platform ?? "lark",
    sendReply: async (chatId: string, _text: string, o?: SendReplyOptions) => {
      sent.push({ chatId, opts: o });
      return { messageId: "om_sent" };
    },
    messageChatId: async (id: string) => {
      lookups.push(id);
      return opts.lookup?.[id];
    },
  };
  daemon.router = {
    sessionManager: {
      getSessionByKey: () => ({ key: "s1", meta: {
        chatId: "oc_own", channel: channel.name,
        ...(opts.dedicatedThreadRoot ? { threadId: "dedicated", threadRootId: opts.dedicatedThreadRoot } : {}),
      } }),
      takePendingReactions: () => [],
      noteReply: () => {},
      mayReplyTo: (_k: string, chatId: string) =>
        chatId === "oc_own" || (opts.linked ?? []).includes(chatId),
      inboundChat: (_k: string, id: string) => opts.inbound?.[id],
      inboundThreadRoot: (_k: string, chatId: string, id: string) =>
        opts.inbound?.[id] === chatId ? opts.inboundRoots?.[id] : undefined,
    },
  };
  daemon.udsServer = { sendToChannel: (_k: string, m: { ok: boolean }) => results.push(m) };
  daemon.findChannel = () => channel;
  daemon.clearAcks = () => {};
  return { daemon, sent, results, lookups };
}

async function reply(d: ReturnType<typeof daemonWith>, extra: Partial<ReplyMessage>) {
  await d.daemon.handleReply({
    type: "reply",
    corkSessionKey: "s1",
    content: "hi",
    requestId: "r",
    ...extra,
  });
  await vi.waitFor(() => expect(d.results).toHaveLength(1));
  return d.results[0].ok;
}

describe("model replies to threads", () => {
  it("uses the quoted Slack message's root, not another thread or the reply's timestamp", async () => {
    const d = daemonWith({
      platform: "slack", inbound: { child: "oc_own", otherChild: "oc_own" },
      inboundRoots: { child: "root", otherChild: "otherRoot" },
    });
    expect(await reply(d, { replyToMessageId: "child" })).toBe(true);
    expect(d.sent[0].opts).toMatchObject({ replyToMessageId: "root", replyInThread: true });
    expect(d.lookups).toEqual([]);
  });

  it.each([undefined, "old", "topLevel"])("does not open a Slack thread for quote %s", async (quote) => {
    const d = daemonWith({ platform: "slack", inbound: { topLevel: "oc_own", child: "oc_own" },
      inboundRoots: { child: "root" } });
    expect(await reply(d, { replyToMessageId: quote })).toBe(true);
    expect(d.sent[0].opts?.replyInThread).toBe(quote ? false : undefined);
    expect(d.sent[0].opts?.replyToMessageId).toBe(quote);
  });

  it("lets Lark's native reply route a quoted child", async () => {
    const d = daemonWith({ inbound: { child: "oc_own" }, inboundRoots: { child: "root" } });
    expect(await reply(d, { replyToMessageId: "child" })).toBe(true);
    expect(d.sent[0].opts).toMatchObject({ replyToMessageId: "child", replyInThread: false });
  });

  it("still sends a bare reply from a dedicated thread to that thread", async () => {
    const d = daemonWith({ platform: "slack", dedicatedThreadRoot: "root" });
    expect(await reply(d, {})).toBe(true);
    expect(d.sent[0].opts).toMatchObject({ replyToMessageId: "root", replyInThread: true });
  });
});

describe("reply to a linked chat", () => {
  it("goes to the session's own chat when no chat is named", async () => {
    const d = daemonWith({});
    expect(await reply(d, {})).toBe(true);
    expect(d.sent[0].chatId).toBe("oc_own");
  });

  it("goes to a linked chat when named", async () => {
    const d = daemonWith({ linked: ["oc_g"] });
    expect(await reply(d, { chatId: "oc_g" })).toBe(true);
    expect(d.sent[0].chatId).toBe("oc_g");
  });

  it("refuses a chat that is not linked to the session", async () => {
    const d = daemonWith({});
    expect(await reply(d, { chatId: "oc_elsewhere" })).toBe(false);
    expect(d.sent).toEqual([]);
  });

  it("quotes a message delivered from that chat", async () => {
    const d = daemonWith({ linked: ["oc_g"], inbound: { om_1: "oc_g" } });
    expect(await reply(d, { chatId: "oc_g", replyToMessageId: "om_1" })).toBe(true);
    expect(d.sent[0].opts?.replyToMessageId).toBe("om_1");
    expect(d.lookups).toEqual([]);
  });

  it("refuses a quote from another chat than the one named", async () => {
    const d = daemonWith({ linked: ["oc_g"], inbound: { om_1: "oc_g" } });
    // Quoting a linked chat's message without naming it: it would land there.
    expect(await reply(d, { replyToMessageId: "om_1" })).toBe(false);
    expect(d.sent).toEqual([]);
  });

  it("looks up a quote it does not remember, for another chat", async () => {
    const ok = daemonWith({ linked: ["oc_g"], lookup: { om_old: "oc_g" } });
    expect(await reply(ok, { chatId: "oc_g", replyToMessageId: "om_old" })).toBe(true);
    const unknown = daemonWith({ linked: ["oc_g"] });
    expect(await reply(unknown, { chatId: "oc_g", replyToMessageId: "om_x" })).toBe(false);
  });

  it("lets an unremembered quote through in its own chat without a lookup", async () => {
    const d = daemonWith({});
    expect(await reply(d, { replyToMessageId: "om_from_history" })).toBe(true);
    expect(d.lookups).toEqual([]);
  });
});
