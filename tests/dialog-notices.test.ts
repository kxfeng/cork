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
