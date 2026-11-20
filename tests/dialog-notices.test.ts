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

  it("watches for dialogs by default", async () => {
    expect((await startedWith({})).dialogHooks).toBeDefined();
  });

  it("does not watch for dialogs when set to false", async () => {
    const w = await startedWith({ dialogNotices: false });
    expect(w).toBeDefined();
    expect(w.dialogHooks).toBeUndefined();
  });
});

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
