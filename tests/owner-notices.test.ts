import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WS = "/tmp/cork-dialog-notices-ws";
let dir: string;

async function makeManager() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const { fakeManager } = await import("./helpers/fake-agent.js");
  const { mgr: m, backend } = fakeManager({
    defaultWorkspace: WS,
    claude: { permissionMode: "default", extraArgs: [] },
  } as never);
  const mgr = m as any;
  // Never read PATH from a login shell.
  vi.spyOn(mgr, "panePath").mockReturnValue(process.env.PATH ?? "");
  return { mgr, backend };
}

function savedMeta(key: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(dir, "sessions", key, "session.json"), "utf-8"));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-dialog-notices-"));
  process.env.CORK_DIR = dir;
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("ownerNotices in session.json", () => {
  // A chat shared with other bots is not the place for the agent's requests,
  // so `ownerNotices: false` keeps them (and every other owner notice) out.
  async function startedWith(extra: Record<string, unknown>) {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_d" });
    const key = mgr.sessionKeyFor("lark", "oc_d");
    mgr.stopSessionByKey?.(key);
    const file = path.join(dir, "sessions", key, "session.json");
    fs.writeFileSync(file, JSON.stringify({ ...savedMeta(key), ...extra }));
    const { mgr: fresh } = await makeManager();
    fresh.startSessionByKey(key, { byUser: true });
    const session = fresh.sessions.get(key);
    return { wanted: () => fresh.announcesToOwner(session.meta) as boolean };
  }

  // Only a chat that asked for them sees the agent's requests: one the bot was
  // merely added to may be a large public group.
  it("does not want requests when the record says nothing", async () => {
    const w = await startedWith({ ownerNotices: undefined });
    expect(w.wanted()).toBe(false);
  });

  it("wants requests when set to true", async () => {
    expect((await startedWith({ ownerNotices: true })).wanted()).toBe(true);
  });

  it("does not want requests when set to false", async () => {
    const w = await startedWith({ ownerNotices: false });
    expect(w.wanted()).toBe(false);
  });

  // `cork session create --ownerNotices` on an agent already running: the
  // setting is read live, so the next request sees the change.
  it("follows a change made while the agent runs", async () => {
    const { mgr, backend } = await makeManager();
    const { settle } = await import("./helpers/fake-agent.js");
    mgr.prepareSession({ channel: "lark", chatId: "oc_live" });
    const key = mgr.sessionKeyFor("lark", "oc_live");
    await settle();
    const session = mgr.sessions.get(key);
    const agent = backend.sessionFor(key);
    expect(session.state).toBe("connected");
    expect(mgr.announcesToOwner(session.meta)).toBe(false);
    mgr.prepareSession({ channel: "lark", chatId: "oc_live", ownerNotices: true });
    expect(mgr.sessions.get(key)).toBe(session);
    expect(session.agent).toBe(agent); // same agent, not restarted
    expect(backend.starts).toHaveLength(1);
    expect(mgr.announcesToOwner(session.meta)).toBe(true);
    mgr.prepareSession({ channel: "lark", chatId: "oc_live", ownerNotices: false });
    expect(mgr.announcesToOwner(session.meta)).toBe(false);
  });

  it("writes false into a chat's record made from a message", async () => {
    const { mgr } = await makeManager();
    const s = mgr.ensureSession({ channel: "lark", chatId: "oc_m", chatType: "group", messageId: "om", senderId: "ou", text: "hi" });
    expect(savedMetaOrMem(mgr, s.key).ownerNotices).toBe(false);
  });

  it("lets a thread follow its chat", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_t", ownerNotices: true });
    const chatKey = mgr.sessionKeyFor("lark", "oc_t");
    mgr.stopSessionByKey(chatKey);
    const thread = mgr.ensureSession({ channel: "lark", chatId: "oc_t", threadId: "omt_1", chatType: "group", messageId: "om", senderId: "ou", text: "hi" });
    expect(thread.meta.ownerNotices).toBeUndefined();
    expect(mgr.announcesToOwner(thread.meta)).toBe(true);
    mgr.sessions.get(chatKey).meta.ownerNotices = false;
    expect(mgr.announcesToOwner(thread.meta)).toBe(false);
  });

  it("never tells a linked chat", async () => {
    const { mgr } = await makeManager();
    expect(mgr.announcesToOwner({ channel: "lark", chatId: "oc_l", ownerNotices: true, linkTo: "x" })).toBe(false);
  });
});

function savedMetaOrMem(mgr: any, key: string): Record<string, unknown> {
  return mgr.sessions.get(key)?.meta ?? savedMeta(key);
}

describe("cork session create, as the daemon takes it", () => {
  it("writes ownerNotices into a session it prepares", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_p", ownerNotices: false, chatName: "Review" });
    const key = mgr.sessionKeyFor("lark", "oc_p");
    expect(savedMeta(key)).toMatchObject({ ownerNotices: false, chatName: "Review", mentionRequired: true });
  });

  it("uses a given name instead of looking the chat up", async () => {
    const { CorkDaemon } = await import("../src/daemon/daemon.js");
    const daemon = Object.create(CorkDaemon.prototype) as any;
    const prepared: any[] = [];
    daemon.router = { sessionManager: { prepareSession: (o: unknown) => prepared.push(o) } };
    daemon.fetchChatName = vi.fn(async () => "Looked Up");

    daemon.handleCreateSession({ channel: "lark", chatId: "oc_n", chatName: "Given", ownerNotices: false });
    await vi.waitFor(() => expect(prepared).toHaveLength(1));
    expect(daemon.fetchChatName).not.toHaveBeenCalled();
    expect(prepared[0]).toMatchObject({ chatName: "Given", ownerNotices: false, mentionRequired: undefined });

    daemon.handleCreateSession({ channel: "lark", chatId: "oc_m" });
    await vi.waitFor(() => expect(prepared).toHaveLength(2));
    expect(daemon.fetchChatName).toHaveBeenCalledTimes(1);
    expect(prepared[1]).toMatchObject({ chatName: "Looked Up" });
  });
});

describe("ownerNotices beyond dialogs", () => {
  it("reads the old name dialogNotices", async () => {
    const key = "00000000-0000-4000-8000-000000000001";
    fs.mkdirSync(path.join(dir, "sessions", key), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "sessions", key, "session.json"),
      JSON.stringify({ sessionId: "s", chatId: "oc_old", chatType: "group", dialogNotices: true })
    );
    vi.resetModules();
    const { loadSession } = await import("../src/session/store.js");
    const meta = loadSession(key) as any;
    expect(meta.ownerNotices).toBe(true);
    expect(meta.dialogNotices).toBeUndefined();
  });

  it("answers by chat id: off for a linked chat or one with no record", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_on", ownerNotices: true });
    mgr.stopSessionByKey(mgr.sessionKeyFor("lark", "oc_on"));
    expect(mgr.ownerNoticesIn("lark", "oc_on")).toBe(true);
    expect(mgr.ownerNoticesIn("lark", "oc_on", "omt_new")).toBe(true);
    expect(mgr.ownerNoticesIn("lark", "oc_none")).toBe(false);
    mgr.sessions.get(mgr.sessionKeyFor("lark", "oc_on")).meta.linkTo = "other";
    expect(mgr.ownerNoticesIn("lark", "oc_on")).toBe(false);
  });

  it("keeps errors and autopilot notices out of a chat without it", async () => {
    const { CorkDaemon } = await import("../src/daemon/daemon.js");
    const sent: string[] = [];
    const takePendingReactions = vi.fn().mockReturnValue([]);
    const daemon = Object.create(CorkDaemon.prototype) as any;
    let on = false;
    daemon.router = {
      sessionManager: {
        getSessionByKey: () => ({ key: "k", meta: { chatId: "oc_x", channel: "lark" } }),
        announcesToOwner: () => on,
        takePendingReactions,
      },
    };
    daemon.findChannel = () => ({ sendReply: async (_c: string, t: string) => { sent.push(t); return {}; } });
    daemon.threadReplyOpts = () => ({});
    daemon.handleSessionError("k", "boom");
    expect(sent).toEqual([]);
    expect(takePendingReactions).toHaveBeenCalledOnce();
    on = true;
    daemon.handleSessionError("k", "boom");
    await vi.waitFor(() => expect(sent).toEqual(["⚠️ boom"]));
  });
});
