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
  function deps(onEnqueue: (cmd: string, args: Record<string, unknown>) => void) {
    return {
      records: listSessions,
      enqueue: (cmd: string, args: Record<string, unknown>) => {
        onEnqueue(cmd, args);
        return "id";
      },
      sleep: async () => {},
      timeoutMs: 50,
    };
  }

  it("refuses with the reason, before asking the daemon", async () => {
    const asked: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await linkCommand(
      { channel: "lark", chat: "oc_g", to: "nope" },
      deps((cmd) => asked.push(cmd))
    );
    expect(code).toBe(1);
    expect(asked).toEqual([]);
    expect(err.mock.calls[0][0]).toContain("no session nope");
  });

  it("succeeds once the record shows the link", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await linkCommand(
      { channel: "lark", chat: "oc_g", to: "main" },
      // Stands in for the daemon applying it.
      deps(() => saveSession("g", { ...loadSession("g")!, linkTo: "main" }))
    );
    expect(code).toBe(0);
    expect(log.mock.calls[0][0]).toContain("linked oc_g → main");
  });

  it("fails when the daemon never applies it", async () => {
    saveSession("main", meta("oc_main"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await linkCommand(
      { channel: "lark", chat: "oc_g", to: "main" },
      deps(() => {})
    );
    expect(code).toBe(1);
  });

  it("unlink waits for the link to be gone", async () => {
    saveSession("main", meta("oc_main"));
    saveSession("g", meta("oc_g", { linkTo: "main" }));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await unlinkCommand(
      { channel: "lark", chat: "oc_g" },
      deps(() => {
        const m = loadSession("g")!;
        delete m.linkTo;
        saveSession("g", m);
      })
    );
    expect(code).toBe(0);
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
    const line = text.split("\n").find((l) => l.startsWith("Linked chats"))!;
    expect(line).toContain("Linked chats (10)");
    expect(line).toContain("Group 7");
    expect(line).not.toContain("Group 8");
    expect(line).toContain("… and 2 more");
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
