import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WS = "/tmp/cork-dialog-notices-ws";
let dir: string;

async function makeManager() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const { SessionManager } = await import("../src/session/manager.js");
  const mgr = new SessionManager({
    defaultWorkspace: WS,
    claude: { permissionMode: "default", extraArgs: [] },
    channels: {},
  } as never) as any;
  vi.spyOn(mgr, "spawnPane").mockImplementation(() => {});
  return { mgr };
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

describe("dialogNotices in session.json", () => {
  // A chat shared with other bots is not the place for claude's prompts, so
  // `dialogNotices: false` leaves the watcher with nothing to watch dialogs by.
  async function startedWith(extra: Record<string, unknown>) {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_d" });
    const key = mgr.sessionKeyFor("lark", "oc_d");
    mgr.stopSessionByKey?.(key);
    const file = path.join(dir, "sessions", key, "session.json");
    fs.writeFileSync(file, JSON.stringify({ ...savedMeta(key), ...extra }));
    const { mgr: fresh } = await makeManager();
    fresh.startSessionByKey(key, { byUser: true });
    const w = fresh.sessions.get(key)?.transcriptWatcher;
    w?.stop?.();
    const t = fresh.sessions.get(key)?.startingTimer;
    if (t) clearTimeout(t);
    return w;
  }

  // Only a chat that asked for them sees claude's dialogs: one the bot was
  // merely added to may be a large public group.
  it("does not watch for dialogs when the record says nothing", async () => {
    const w = await startedWith({ dialogNotices: undefined });
    expect(w).toBeDefined();
    expect(w.dialogHooks).toBeUndefined();
  });

  it("watches for dialogs when set to true", async () => {
    expect((await startedWith({ dialogNotices: true })).dialogHooks).toBeDefined();
  });

  it("does not watch for dialogs when set to false", async () => {
    const w = await startedWith({ dialogNotices: false });
    expect(w).toBeDefined();
    expect(w.dialogHooks).toBeUndefined();
  });

  it("writes false into a chat's record made from a message", async () => {
    const { mgr } = await makeManager();
    const s = mgr.ensureSession({ channel: "lark", chatId: "oc_m", chatType: "group", messageId: "om", senderId: "ou", text: "hi" });
    expect(savedMetaOrMem(mgr, s.key).dialogNotices).toBe(false);
  });

  it("lets a thread follow its chat", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_t", dialogNotices: true });
    const chatKey = mgr.sessionKeyFor("lark", "oc_t");
    mgr.stopSessionByKey(chatKey);
    const thread = mgr.ensureSession({ channel: "lark", chatId: "oc_t", threadId: "omt_1", chatType: "group", messageId: "om", senderId: "ou", text: "hi" });
    expect(thread.meta.dialogNotices).toBeUndefined();
    expect(mgr.announcesDialogs(thread.meta)).toBe(true);
    mgr.sessions.get(chatKey).meta.dialogNotices = false;
    expect(mgr.announcesDialogs(thread.meta)).toBe(false);
  });

  it("never tells a linked chat", async () => {
    const { mgr } = await makeManager();
    expect(mgr.announcesDialogs({ channel: "lark", chatId: "oc_l", dialogNotices: true, linkTo: "x" })).toBe(false);
  });

  it("carries the setting across /new", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_n2", dialogNotices: true });
    const key = mgr.sessionKeyFor("lark", "oc_n2");
    mgr.stopSessionByKey(key);
    const meta = mgr.createNewSession("lark", "oc_n2");
    expect(meta.dialogNotices).toBe(true);
  });
});

function savedMetaOrMem(mgr: any, key: string): Record<string, unknown> {
  return mgr.sessions.get(key)?.meta ?? savedMeta(key);
}

describe("cork session create, as the daemon takes it", () => {
  it("writes dialogNotices into a session it prepares", async () => {
    const { mgr } = await makeManager();
    mgr.prepareSession({ channel: "lark", chatId: "oc_p", dialogNotices: false, chatName: "Review" });
    const key = mgr.sessionKeyFor("lark", "oc_p");
    expect(savedMeta(key)).toMatchObject({ dialogNotices: false, chatName: "Review", mentionRequired: true });
    mgr.sessions.get(key)?.transcriptWatcher?.stop?.();
    const t = mgr.sessions.get(key)?.startingTimer;
    if (t) clearTimeout(t);
  });

  it("uses a given name instead of looking the chat up", async () => {
    const { CorkDaemon } = await import("../src/daemon/daemon.js");
    const daemon = Object.create(CorkDaemon.prototype) as any;
    const prepared: any[] = [];
    daemon.router = { sessionManager: { prepareSession: (o: unknown) => prepared.push(o) } };
    daemon.fetchChatName = vi.fn(async () => "Looked Up");

    daemon.handleCreateSession({ channel: "lark", chatId: "oc_n", chatName: "Given", dialogNotices: false });
    await vi.waitFor(() => expect(prepared).toHaveLength(1));
    expect(daemon.fetchChatName).not.toHaveBeenCalled();
    expect(prepared[0]).toMatchObject({ chatName: "Given", dialogNotices: false, mentionRequired: undefined });

    daemon.handleCreateSession({ channel: "lark", chatId: "oc_m" });
    await vi.waitFor(() => expect(prepared).toHaveLength(2));
    expect(daemon.fetchChatName).toHaveBeenCalledTimes(1);
    expect(prepared[1]).toMatchObject({ chatName: "Looked Up" });
  });
});
