import { describe, it, expect, vi } from "vitest";
import type { ReplyMessage } from "../src/daemon/uds-server.js";

/**
 * A reply the tool call waits on: the daemon answers with whether the message
 * went out and, when it did, its id. A failure is only ever "send error" —
 * the channel's own error stays in the log.
 */

const { CorkDaemon } = await import("../src/daemon/daemon.js");

type Answer = { type: string; requestId: string; ok: boolean; text: string; messageId?: string };

function daemonWith(opts: {
  session?: boolean;
  send?: () => Promise<{ messageId: string }>;
}) {
  const answers: Answer[] = [];
  const daemon = Object.create(CorkDaemon.prototype) as any;
  daemon.router = {
    sessionManager: {
      getSessionByKey: () =>
        opts.session === false ? undefined : { key: "s1", meta: { chatId: "oc_1", channel: "lark" } },
      takePendingReactions: () => [],
      noteReply: () => {},
    },
  };
  daemon.findChannel = () => ({
    name: "lark",
    sendReply: opts.send ?? (async () => ({ messageId: "om_sent" })),
  });
  daemon.clearAcks = () => {};
  daemon.udsServer = { sendToChannel: (_k: string, m: Answer) => answers.push(m) };
  return { daemon, answers };
}

const reply = (extra: Partial<ReplyMessage>): ReplyMessage => ({
  type: "reply",
  corkSessionKey: "s1",
  content: "hello",
  requestId: "r1",
  ...extra,
});

describe("a reply that waits for its outcome", () => {
  it("answers with the id of the message that went out", async () => {
    const { daemon, answers } = daemonWith({});
    daemon.handleReply(reply({}));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toEqual({
      type: "command-result",
      requestId: "r1",
      ok: true,
      text: "sent",
      messageId: "om_sent",
    });
  });

  it("says only 'send error' when the channel fails, whatever it said", async () => {
    const { daemon, answers } = daemonWith({
      send: async () => {
        throw new Error("Lark 400: code 230002 log_id 2026…");
      },
    });
    daemon.handleReply(reply({}));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toMatchObject({ ok: false, text: "send error" });
    expect(JSON.stringify(answers[0])).not.toMatch(/230002|400/);
  });

  it("treats a send that produced no message as a failure", async () => {
    const { daemon, answers } = daemonWith({ send: async () => ({ messageId: "" }) });
    daemon.handleReply(reply({ content: "", files: ["/nope"] }));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(answers[0]).toMatchObject({ ok: false, text: "send error" });
  });

  it("answers an empty reply — chosen silence — as done, with no id", () => {
    const { daemon, answers } = daemonWith({});
    daemon.handleReply(reply({ content: "" }));
    expect(answers).toEqual([{ type: "command-result", requestId: "r1", ok: true, text: "sent" }]);
  });

  it("answers a reply for a session it does not know as a failure", () => {
    const { daemon, answers } = daemonWith({ session: false });
    daemon.handleReply(reply({}));
    expect(answers[0]).toMatchObject({ ok: false, text: "send error" });
  });

  it("answers nothing when nobody is waiting", async () => {
    const { daemon, answers } = daemonWith({});
    daemon.handleReply(reply({ requestId: undefined }));
    await new Promise((r) => setTimeout(r, 10));
    expect(answers).toEqual([]);
  });
});
