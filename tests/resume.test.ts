import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * resolveResume decides `claude -r` vs a fresh start. The load-bearing case: a
 * session whose Claude transcript was auto-cleaned (idle past cleanupPeriodDays)
 * must NOT resume into a gone id — that hangs the pane until it times out on
 * every message. It must instead notify the user and start clean under the same
 * id. Tested here without spawning tmux.
 */
const WS = "/tmp/cork-resume-test-ws";

function meta(over: Record<string, unknown> = {}) {
  return {
    sessionId: "old-session-id",
    chatId: "c1",
    chatType: "p2p" as const,
    chatName: "Test",
    workspace: WS,
    createdAt: "2026-01-01T00:00:00Z",
    lastActiveAt: "2026-01-01T00:00:00Z",
    lastMessagePreview: "",
    claudeSessionStarted: true,
    mentionRequired: false,
    ...over,
  };
}

let dir: string;
let manager: { resolveResume(key: string, m: any): boolean } & {
  on(e: string, cb: (...a: any[]) => void): void;
};

async function makeManager() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const { SessionManager } = await import("../src/session/manager.js");
  return new SessionManager({
    defaultWorkspace: WS,
    claude: { permissionMode: "default", extraArgs: [] },
    channels: {},
  } as never) as never;
}

/** Make fs.existsSync answer the transcript probe, delegate everything else. */
function stubTranscript(exists: boolean) {
  const real = fs.existsSync.bind(fs);
  vi.spyOn(fs, "existsSync").mockImplementation((p: fs.PathLike) =>
    String(p).endsWith(".jsonl") ? exists : real(p)
  );
}

describe("resolveResume", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-resume-"));
    process.env.CORK_DIR = dir;
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CORK_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("starts fresh, silently, when no message was ever delivered", async () => {
    manager = await makeManager();
    stubTranscript(false);

    const errors: string[] = [];
    manager.on("error", (_key: string, msg: string) => errors.push(msg));

    // A chat warmed on creation and stopped idle before anyone spoke in it.
    const m = meta({ claudeSessionStarted: false });
    expect(manager.resolveResume("k", m)).toBe(false);
    expect(m.sessionId).toBe("old-session-id"); // untouched
    expect(errors).toEqual([]);
  });

  it("resumes a transcript even if no delivery was recorded", async () => {
    manager = await makeManager();
    stubTranscript(true);
    // `--session-id` on an id whose transcript exists fails as "already in use".
    expect(manager.resolveResume("k", meta({ claudeSessionStarted: false }))).toBe(true);
  });

  it("resumes when the transcript still exists", async () => {
    manager = await makeManager();
    stubTranscript(true);
    const m = meta();
    expect(manager.resolveResume("k", m)).toBe(true);
    expect(m.sessionId).toBe("old-session-id"); // kept
    expect(m.claudeSessionStarted).toBe(true);
  });

  it("starts fresh under the same id, and notifies, when the transcript is gone", async () => {
    manager = await makeManager();
    stubTranscript(false);

    const errors: string[] = [];
    manager.on("error", (_key: string, msg: string) => errors.push(msg));

    const m = meta();
    expect(manager.resolveResume("k", m)).toBe(false);
    // `--session-id` takes an id with no transcript; a new id would only make
    // every restart of a never-written-to session mint another one.
    expect(m.sessionId).toBe("old-session-id");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("was cleaned up");
  });

  it("says nothing for a local session: no chat to tell, and the file is usually just not written yet", async () => {
    manager = await makeManager();
    stubTranscript(false);

    const errors: string[] = [];
    manager.on("error", (_key: string, msg: string) => errors.push(msg));

    const m = meta({ channel: "local" });
    expect(manager.resolveResume("k", m)).toBe(false);
    expect(m.sessionId).toBe("old-session-id");
    expect(errors).toEqual([]);
  });
});

describe("claudeSessionStarted", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-resume-"));
    process.env.CORK_DIR = dir;
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  });

  afterEach(() => {
    delete process.env.CORK_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is set by the first delivered message, not by the pane coming up", async () => {
    const mgr = (await makeManager()) as any;
    const session = { key: "k", meta: meta({ claudeSessionStarted: false }), state: "connected" };
    fs.mkdirSync(path.join(dir, "sessions", "k"), { recursive: true });

    mgr.udsServer = { sendToChannel: () => false };
    mgr.sendToChannel(session, { content: "hi" });
    expect(session.meta.claudeSessionStarted).toBe(false);

    mgr.udsServer = { sendToChannel: () => true };
    mgr.sendToChannel(session, { content: "hi" });
    expect(session.meta.claudeSessionStarted).toBe(true);
  });
});
