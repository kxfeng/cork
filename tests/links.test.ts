import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * Chat links: one session answering several chats.
 *
 * A linked chat keeps a record of its own — its settings still apply to it —
 * but runs no Claude; its messages go to the session it is linked to, tagged
 * with the chat they came from, and that session may answer in it. One level
 * only, and never a direct message.
 */

const testDir = path.join(os.tmpdir(), `cork-test-links-${process.pid}`);

vi.mock("../src/config/paths.js", () => ({
  paths: { sessionsDir: testDir },
}));

const { saveSession, loadSession, listSessions, findSessionId } = await import(
  "../src/session/store.js"
);
const { SessionManager } = await import("../src/session/manager.js");
const { checkLink, checkUnlink } = await import("../src/session/links.js");
const { linkCommand, unlinkCommand } = await import("../src/commands/link.js");
import type { SessionMeta } from "../src/session/store.js";
import type { IncomingMessage } from "../src/channels/types.js";

function meta(chatId: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: `claude-${chatId}`,
    channel: "lark",
    chatId,
    chatType: "group",
    chatName: `name of ${chatId}`,
    workspace: "/tmp",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    lastMessagePreview: "",
    claudeSessionStarted: true,
    mentionRequired: true,
    ...extra,
  };
}

function message(chatId: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    channel: "lark",
    chatId,
    chatType: "group",
    messageId: `om_${chatId}_${Math.random().toString(36).slice(2, 8)}`,
    senderId: "ou_owner",
    text: "hello there",
    fromOwner: true,
    ...extra,
  } as IncomingMessage;
}

/** A manager with a fake socket that records what each session was sent, and
 * no real panes: starting a session only marks it started. */
function newManager() {
  const mgr = new SessionManager({ defaultWorkspace: "/tmp", claude: {}, channels: {} } as never);
  const sent: Array<{ key: string; meta: Record<string, string>; content: string }> = [];
  mgr.setUdsServer({
    on: () => {},
    sendToChannel: (key: string, msg: { meta: Record<string, string>; content: string }) => {
      sent.push({ key, meta: msg.meta, content: msg.content });
      return true;
    },
  } as never);
  const started: string[] = [];
  vi.spyOn(mgr as any, "startSession").mockImplementation((s: any) => {
    started.push(s.key);
    s.state = "starting";
  });
  vi.spyOn(mgr as any, "killTmux").mockImplementation(() => {});
  return { mgr, sent, started };
}

/** Put a record in memory as a connected session, as a running one would be. */
function connect(mgr: InstanceType<typeof SessionManager>, key: string): void {
  const m = loadSession(key)!;
  (mgr as any).sessions.set(key, {
    key,
    meta: m,
    state: "connected",
    messageQueue: [],
    channelRegistered: true,
    dialogDismissed: true,
    pendingReactions: [],
  });
}

beforeEach(() => fs.mkdirSync(testDir, { recursive: true }));
afterEach(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("checkLink", () => {
  const records = () => listSessions();

  it("accepts a chat with no record yet, linked to an existing session", () => {
    saveSession("main", meta("oc_main", { chatType: "p2p" }));
    expect(checkLink(records(), "lark", "oc_new", "main")).toEqual({ ok: true });
  });

  it("refuses a target that does not exist", () => {
    expect(checkLink(records(), "lark", "oc_new", "nope").ok).toBe(false);
  });

  it("refuses a target that is itself linked — one level only", () => {
    saveSession("main", meta("oc_main"));
    saveSession("mid", meta("oc_mid", { linkTo: "main" }));
    expect(checkLink(records(), "lark", "oc_new", "mid").ok).toBe(false);
  });

  it("refuses linking a chat that others are linked to", () => {
    saveSession("main", meta("oc_main"));
    saveSession("hub", meta("oc_hub"));
    saveSession("leaf", meta("oc_leaf", { linkTo: "hub" }));
    const res = checkLink(records(), "lark", "oc_hub", "main");
    expect(res.ok).toBe(false);
  });

  it("refuses a direct message", () => {
    saveSession("main", meta("oc_main"));
    saveSession("dm", meta("oc_dm", { chatType: "p2p" }));
    expect(checkLink(records(), "lark", "oc_dm", "main")).toEqual({
      ok: false,
      error: "a direct message cannot be linked",
    });
  });

  it("refuses another channel, and the chat's own session", () => {
    saveSession("tg", meta("123", { channel: "telegram" }));
    saveSession("own", meta("oc_own"));
    expect(checkLink(records(), "lark", "oc_x", "tg").ok).toBe(false);
    expect(checkLink(records(), "lark", "oc_own", "own").ok).toBe(false);
  });

  it("checkUnlink needs a linked chat", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    expect(checkUnlink(records(), "lark", "oc_g")).toEqual({ ok: true });
    expect(checkUnlink(records(), "lark", "oc_main").ok).toBe(false);
  });
});

describe("linking and delivery", () => {
  it("link records linkTo on the chat, stops its own Claude and starts the target", () => {
    saveSession("main", meta("oc_main"));
    saveSession("own", meta("oc_g"));
    const { mgr, started } = newManager();
    connect(mgr, "own");

    expect(mgr.link("lark", "oc_g", "main")).toEqual({ ok: true });

    expect(loadSession("own")!.linkTo).toBe("main");
    expect((mgr as any).killTmux).toHaveBeenCalledWith("own");
    expect(started).toEqual(["main"]);
    expect(mgr.linkOf("lark", "oc_g")).toBe("main");
  });

  it("link gives a chat with no record one, holding only its settings", () => {
    saveSession("main", meta("oc_main"));
    const { mgr } = newManager();
    expect(mgr.link("lark", "oc_fresh", "main").ok).toBe(true);
    const key = findSessionId("lark", "oc_fresh")!;
    expect(loadSession(key)!.linkTo).toBe("main");
    expect(loadSession(key)!.mentionRequired).toBe(true);
  });

  it("a linked chat's message reaches the target, tagged with its chat", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { chatName: "Review", linkTo: "main" }));
    const { mgr, sent, started } = newManager();
    connect(mgr, "main");

    const msg = message("oc_g", { text: "please look\nsecond line" });
    await mgr.dispatch(msg);

    expect(sent).toHaveLength(1);
    expect(sent[0].key).toBe("main");
    expect(sent[0].meta.chatId).toBe("oc_g");
    expect(sent[0].meta.chatName).toBe("Review");
    // Its own record keeps its activity, and never starts.
    expect(loadSession("g")!.lastMessagePreview).toBe("please look");
    expect(started).toEqual([]);
    expect(mgr.inboundChat("main", msg.messageId)).toBe("oc_g");
  });

  it("wakes a stopped target to deliver", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr, started } = newManager();
    await mgr.dispatch(message("oc_g"));
    expect(started).toEqual(["main"]);
    expect((mgr as any).sessions.get("main").messageQueue).toHaveLength(1);
  });

  it("a thread in a linked chat goes to the target too", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr, sent } = newManager();
    connect(mgr, "main");
    await mgr.dispatch(message("oc_g", { threadId: "omt_1" }));
    expect(sent[0].key).toBe("main");
    expect(findSessionId("lark", "oc_g", "omt_1")).toBeFalsy();
  });

  it("falls back to the chat's own session when the target is gone", async () => {
    saveSession("g", meta("oc_g", { linkTo: "deleted" }));
    const { mgr, started } = newManager();
    await mgr.dispatch(message("oc_g"));
    expect(loadSession("g")!.linkTo).toBeUndefined();
    expect(started).toEqual(["g"]);
  });

  it("a linked chat's own session cannot be started or prepared", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr, started } = newManager();
    expect(mgr.startSessionByKey("g")).toBe(false);
    mgr.prepareSession({ channel: "lark", chatId: "oc_g" });
    expect(started).toEqual([]);
  });

  it("unlink clears the link and starts the chat's own session again", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr, started } = newManager();
    expect(mgr.unlink("lark", "oc_g")).toEqual({ ok: true });
    expect(loadSession("g")!.linkTo).toBeUndefined();
    expect(started).toEqual(["g"]);
  });

  it("a session may send to its own chat and to chats linked to it, nothing else", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    saveSession("other", meta("oc_other"));
    const { mgr } = newManager();
    expect(mgr.mayReplyTo("main", "oc_main")).toBe(true);
    expect(mgr.mayReplyTo("main", "oc_g")).toBe(true);
    expect(mgr.mayReplyTo("main", "oc_other")).toBe(false);
    expect(mgr.mayReplyTo("other", "oc_g")).toBe(false);
  });

  it("the ack of a linked chat's message is held by the target session", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr } = newManager();
    connect(mgr, "main");
    expect(mgr.deliveryKey("lark", "oc_g")).toBe("main");
    mgr.trackPendingReaction("main", "om_1", "r1", "oc_g");
    expect(mgr.takePendingReactions("main")).toEqual([
      { messageId: "om_1", reactionId: "r1", chatId: "oc_g" },
    ]);
  });
});

describe("cork link / unlink", () => {
  /** Stands in for the daemon: `answer` is what it would write back. */
  function deps(answer: (cmd: string, args: Record<string, unknown>) => { ok: boolean; error?: string } | undefined) {
    const results = new Map<string, { ok: boolean; error?: string }>();
    const asked: string[] = [];
    return {
      asked,
      records: listSessions,
      enqueue: (cmd: string, args: Record<string, unknown>) => {
        asked.push(cmd);
        const res = answer(cmd, args);
        if (res) results.set(args.resultId as string, res);
        return "id";
      },
      result: (id: string) => results.get(id),
      sleep: async () => {},
      timeoutMs: 50,
    };
  }

  it("refuses with the reason, before asking the daemon", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps(() => ({ ok: true }));
    const code = await linkCommand({ channel: "lark", chat: "oc_g", to: "nope" }, d);
    expect(code).toBe(1);
    expect(d.asked).toEqual([]);
    expect(err.mock.calls[0][0]).toContain("no session nope");
  });

  it("succeeds when the daemon says so", async () => {
    saveSession("main", meta("oc_main"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await linkCommand({ channel: "lark", chat: "oc_g", to: "main" }, deps(() => ({ ok: true })));
    expect(code).toBe(0);
    expect(log.mock.calls[0][0]).toContain("linked oc_g → main");
  });

  it("passes on the daemon's reason when it refuses", async () => {
    saveSession("main", meta("oc_main"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await linkCommand(
      { channel: "lark", chat: "oc_dm", to: "main" },
      deps(() => ({ ok: false, error: "a direct message cannot be linked" }))
    );
    expect(code).toBe(1);
    expect(err.mock.calls[0][0]).toContain("a direct message cannot be linked");
  });

  it("fails when the daemon never answers", async () => {
    saveSession("main", meta("oc_main"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await linkCommand({ channel: "lark", chat: "oc_g", to: "main" }, deps(() => undefined));
    expect(code).toBe(1);
    expect(err.mock.calls[0][0]).toContain("did not answer");
  });

  it("unlink asks the daemon for a linked chat", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const d = deps(() => ({ ok: true }));
    expect(await unlinkCommand({ channel: "lark", chat: "oc_g" }, d)).toBe(0);
    expect(d.asked).toEqual(["unlink_chat"]);
  });
});

describe("review fixes", () => {
  it("a thread's session cannot be a target", () => {
    saveSession("thread", meta("oc_x", { threadId: "omt_1" }));
    const res = checkLink(listSessions(), "lark", "oc_a", "thread");
    expect(res.ok).toBe(false);
  });

  it("a direct message the daemon learns of from the channel is refused", () => {
    saveSession("main", meta("oc_main"));
    const { mgr } = newManager();
    expect(mgr.link("lark", "oc_dm", "main", "p2p")).toEqual({
      ok: false,
      error: "a direct message cannot be linked",
    });
    expect(findSessionId("lark", "oc_dm")).toBeFalsy();
  });

  it("a reply into one chat takes only that chat's acks", () => {
    saveSession("main", meta("oc_main"));
    const { mgr } = newManager();
    connect(mgr, "main");
    mgr.trackPendingReaction("main", "om_own", "r0");
    mgr.trackPendingReaction("main", "om_a", "r1", "oc_a");
    mgr.trackPendingReaction("main", "om_b", "r2", "oc_b");

    expect(mgr.takePendingReactions("main", "oc_a").map((p) => p.messageId)).toEqual(["om_a"]);
    expect(mgr.takePendingReactions("main", "oc_main").map((p) => p.messageId)).toEqual(["om_own"]);
    // Silence goes to no chat, and settles whatever is left.
    expect(mgr.takePendingReactions("main").map((p) => p.messageId)).toEqual(["om_b"]);
  });

  it("linking stops the chat's thread sessions too", () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g"));
    saveSession("gt", meta("oc_g", { threadId: "omt_1" }));
    const { mgr } = newManager();
    mgr.link("lark", "oc_g", "main");
    expect((mgr as any).killTmux).toHaveBeenCalledWith("gt");
  });
});

describe("commands in a linked chat", () => {
  it("are not run — even an owner's goes to the target as text", async () => {
    const { MessageRouter } = await import("../src/dispatcher/router.js");
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const router = new MessageRouter({ defaultWorkspace: "/tmp", claude: {}, channels: {} } as never);
    const mgr = router.sessionManager;
    const sent: string[] = [];
    mgr.setUdsServer({
      on: () => {},
      sendToChannel: (_k: string, m: { content: string }) => (sent.push(m.content), true),
    } as never);
    connect(mgr, "main");
    const replies: string[] = [];
    const channel = { name: "lark", sendReply: async (_c: string, t: string) => (replies.push(t), { messageId: "x" }) };

    const res = await router.handleMessage(channel as never, message("oc_g", { text: "/status" }));

    expect(res.syncReplied).toBe(false);
    expect(replies).toEqual([]);
    expect(sent).toEqual(["/status"]);
    // A linked chat's threads are never seeded as new: there is no record per thread.
    expect(router.sessionExists("lark", "oc_g", "omt_1")).toBe(true);
  });
});

describe("thread session routing", () => {
  it.each([
    { channel: "slack", threadSessions: undefined, separate: false },
    { channel: "lark", threadSessions: undefined, separate: false },
    { channel: "slack", threadSessions: true, separate: true },
    { channel: "lark", threadSessions: true, separate: true },
    { channel: "telegram", threadSessions: undefined, separate: true },
  ])("routes $channel threads with threadSessions=$threadSessions", async ({ channel, threadSessions, separate }) => {
    const { MessageRouter } = await import("../src/dispatcher/router.js");
    const chatId = "group";
    const threadId = "123.000000";
    const threadRootId = "group:123.000000";
    saveSession("main", meta(chatId, { channel }));
    const router = new MessageRouter({
      defaultWorkspace: "/tmp", claude: {}, channels: { [channel]: { threadSessions } },
    } as never);
    const mgr = router.sessionManager;
    vi.spyOn(mgr as any, "startSession").mockImplementation((s: any) => { s.state = "starting"; });
    const incoming = message(chatId, { channel, threadId, threadRootId });

    await router.handleMessage({ name: channel } as never, incoming);
    const key = router.resolveSessionKey(channel, chatId, threadId);
    expect(key === "main").toBe(!separate);
    expect(listSessions()).toHaveLength(separate ? 2 : 1);
    expect(mgr.getSessionByKey(key)?.messageQueue[0]?.meta.threadId).toBe(threadId);
    expect(loadSession(key)?.threadRootId).toBe(separate ? threadRootId : undefined);
    expect(mgr.inboundThreadRoot(key, chatId, incoming.messageId)).toBe(threadRootId);
    expect(mgr.inboundThreadRoot(key, "other", incoming.messageId)).toBeUndefined();

    router.trackPendingReaction(channel, chatId, incoming.messageId, "eyes", threadId);
    expect(mgr.takePendingReactions(key)).toEqual([{ messageId: incoming.messageId, reactionId: "eyes" }]);
  });
});

describe("cork session create on a linked chat", () => {
  it("is refused, pointing at cork unlink", async () => {
    const { sessionCreate } = await import("../src/commands/session.js");
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    expect(() => sessionCreate({ channel: "lark", chat: "oc_g" })).toThrow(/cork unlink/);
  });
});

describe("linked chats in /status", () => {
  it("names up to eight, then counts the rest", async () => {
    const { formatStatusMarkdown, linkedChats } = await import("../src/session/status.js");
    saveSession("main", meta("oc_main"));
    for (let i = 0; i < 10; i++) {
      saveSession(`g${i}`, meta(`oc_g${i}`, { chatName: `Group ${i}`, linkTo: "main" }));
    }
    const linked = linkedChats("main");
    expect(linked).toHaveLength(10);
    const text = formatStatusMarkdown({
      key: "main",
      chatName: "x",
      channel: "lark",
      chatType: "p2p",
      isThread: false,
      mentionRequired: true,
      workspace: "/tmp",
      sessionId: "s",
      claudeContext: "-",
      terminal: "t",
      linked,
    });
    const lines = text.split("\n");
    const at = lines.indexOf("Linked chats (10):");
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1)).toEqual([
      ...Array.from({ length: 8 }, (_, i) => `- Group ${i}`),
      "- … and 2 more",
    ]);
    expect(text).not.toContain("oc_g");
  });

  it("puts a single chat on one line, by its title and never its id", async () => {
    const { formatStatusMarkdown, linkedChats } = await import("../src/session/status.js");
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { chatName: "oc_g", linkTo: "main" }));
    const text = formatStatusMarkdown({
      key: "main", chatName: "x", channel: "lark", chatType: "p2p", isThread: false,
      mentionRequired: true, workspace: "/tmp", sessionId: "s", claudeContext: "-",
      terminal: "t", linked: linkedChats("main"),
    });
    expect(text.split("\n").at(-1)).toBe("Linked chat: (unnamed chat)");
  });

  it("says nothing when no chat is linked", async () => {
    const { formatStatusMarkdown } = await import("../src/session/status.js");
    const text = formatStatusMarkdown({
      key: "k", chatName: "x", channel: "lark", chatType: "group", isThread: false,
      mentionRequired: true, workspace: "/tmp", sessionId: "s", claudeContext: "-",
      terminal: "t", linked: [],
    });
    expect(text).not.toContain("Linked");
  });
});

describe("threadId on the channel tag", () => {
  it("is set on a message in a thread, and only there", async () => {
    const { channelMeta } = await import("../src/session/manager.js");
    expect(channelMeta(message("oc_g", { threadId: "omt_1" })).threadId).toBe("omt_1");
    expect(channelMeta(message("oc_g")).threadId).toBeUndefined();
  });

  it("reaches the target with a linked chat's thread message", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    const { mgr, sent } = newManager();
    connect(mgr, "main");
    await mgr.dispatch(message("oc_g", { threadId: "omt_9" }));
    expect(sent[0].meta.threadId).toBe("omt_9");
  });
});
