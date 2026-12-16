import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A restart stops every agent. Sessions that were in the middle of something
 * are brought back and asked whether they have work to pick up: the ones the
 * daemon found busy as it shut down, and any whose last user/assistant row is
 * under a minute old when the daemon comes up.
 */

let dir: string;
let home: string;
let ws: string;
const realHome = process.env.HOME;

function session(
  key: string,
  opts: { writtenAgo: number; channel?: string; autopilot?: boolean }
): void {
  const sid = `sid-${key}`;
  fs.mkdirSync(path.join(dir, "sessions", key), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "sessions", key, "session.json"),
    JSON.stringify({
      sessionId: sid,
      channel: opts.channel ?? "lark",
      chatId: `oc_${key}`,
      chatType: "group",
      chatName: key,
      workspace: ws,
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      lastMessagePreview: "",
      claudeSessionStarted: true,
    })
  );
  if (opts.autopilot) {
    fs.writeFileSync(
      path.join(dir, "sessions", key, "AUTOPILOT.json"),
      JSON.stringify({ state: "running" })
    );
  }
  const slug = fs.realpathSync(ws).replace(/[^a-zA-Z0-9]/g, "-");
  const tdir = path.join(home, ".claude", "projects", slug);
  fs.mkdirSync(tdir, { recursive: true });
  const t = path.join(tdir, `${sid}.jsonl`);
  // The conversation's last row, then what claude writes on its way out when a
  // restart kills it: rows with no timestamp, which freshen the file itself.
  const spoke = new Date(Date.now() - opts.writtenAgo).toISOString();
  fs.writeFileSync(
    t,
    [
      { type: "user", timestamp: spoke, message: { role: "user", content: "hi" } },
      { type: "assistant", timestamp: spoke, message: { role: "assistant", content: [] } },
      { type: "system", timestamp: new Date().toISOString(), subtype: "turn_duration" },
      { type: "last-prompt" },
      { type: "cost-state" },
      { type: "bridge-session" },
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n"
  );
}

async function load() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  return import("../src/session/manager.js");
}

async function manager() {
  const mod = await load();
  const { fakeManager } = await import("./helpers/fake-agent.js");
  const { mgr: m, backend } = fakeManager({
    defaultWorkspace: ws,
    claude: { permissionMode: "default", extraArgs: [] },
  } as never);
  const mgr = m as any;
  // Never read PATH from a login shell.
  vi.spyOn(mgr, "panePath").mockReturnValue(process.env.PATH ?? "");
  const sent: Array<{ key: string; chatId: string; text: string; senderId: string; origin: string }> = [];
  vi.spyOn(mgr, "ensureConnected").mockResolvedValue(true);
  vi.spyOn(mgr, "dispatchSystemMessage").mockImplementation(
    (key: unknown, chatId: unknown, text: unknown, senderId: unknown, origin: unknown) => {
      sent.push({ key, chatId, text, senderId, origin } as never);
      return true;
    }
  );
  return { mod, mgr, sent, backend };
}

const wakeFile = () => path.join(dir, "wake-on-start.json");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-wake-"));
  home = path.join(dir, "home");
  ws = path.join(dir, "ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  process.env.CORK_DIR = dir;
  process.env.HOME = home;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  process.env.HOME = realHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("stopping the daemon", () => {
  it("records the chat sessions whose agent is mid-turn or waiting on a person", async () => {
    const H = 3_600_000;
    for (const k of ["turn", "dialog", "quiet"]) session(k, { writtenAgo: H });
    session("local", { writtenAgo: H, channel: "local" });
    const { mgr, backend } = await manager();
    const { settle } = await import("./helpers/fake-agent.js");
    for (const k of ["turn", "dialog", "quiet", "local"]) expect(mgr.startSessionByKey(k)).toBe(true);
    await settle();
    await backend.sessionFor("turn")!.send("working");
    backend.sessionFor("dialog")!.ask({ id: "q1", title: "Allow?", detail: "", questions: [] });
    await backend.sessionFor("local")!.send("working");
    // "unknown" has a record but no agent in this process: nothing to say it was busy.
    session("unknown", { writtenAgo: H });

    await mgr.shutdown();

    const rec = JSON.parse(fs.readFileSync(wakeFile(), "utf-8"));
    expect(rec.keys.sort()).toEqual(["dialog", "turn"]);
    expect(Date.now() - rec.at).toBeLessThan(5000);
  });

  it("stamps the record with the time it is given", async () => {
    const { recordBusy } = await load();
    recordBusy(["a"], 1000);
    expect(JSON.parse(fs.readFileSync(wakeFile(), "utf-8"))).toEqual({ at: 1000, keys: ["a"] });
  });
});

describe("waking after a start", () => {
  it("finds a stopped Codex session's log through the agent, for the web view", async () => {
    const { FakeBackend, fakeManager } = await import("./helpers/fake-agent.js");
    session("cx", { writtenAgo: 40 * 60_000 });
    const f = path.join(dir, "sessions", "cx", "session.json");
    const meta = { ...JSON.parse(fs.readFileSync(f, "utf-8")), agent: "codex" };
    const codex = new FakeBackend("codex");
    codex.infos.set("sid-cx", { transcript: "/codex/rollout-sid-cx.jsonl" });
    const { mgr } = fakeManager({ defaultWorkspace: ws } as never, new FakeBackend("claude"), codex);
    expect(await mgr.transcriptOf("cx", meta)).toBe("/codex/rollout-sid-cx.jsonl");
  });

  it("asks the agent itself when a conversation last moved: Codex's thread/read for a Codex session", async () => {
    const { FakeBackend } = await import("./helpers/fake-agent.js");
    for (const k of ["cx-fresh", "cx-stale"]) {
      session(k, { writtenAgo: 40 * 60_000 });
      const f = path.join(dir, "sessions", k, "session.json");
      fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf-8")), agent: "codex" }));
    }
    const mod = await load();
    const { fakeManager } = await import("./helpers/fake-agent.js");
    const codex = new FakeBackend("codex");
    codex.infos.set("sid-cx-fresh", { lastActivityAt: Date.now() - 20_000 });
    codex.infos.set("sid-cx-stale", { lastActivityAt: Date.now() - 5 * 60_000 });
    const { mgr: m } = fakeManager({ defaultWorkspace: ws } as never, new FakeBackend("claude"), codex);
    const mgr = m as any;
    vi.spyOn(mgr, "ensureConnected").mockResolvedValue(false);
    expect(await mgr.wakeInterrupted()).toEqual(["cx-fresh"]);
    expect(mod.RESTART_RECENT_WRITE_MS).toBe(60_000);
  });

  it("wakes what the last daemon recorded and what was written in the last minute", async () => {
    session("job", { writtenAgo: 40 * 60_000 });
    session("fresh", { writtenAgo: 20_000 });
    session("stale", { writtenAgo: 5 * 60_000 });
    const { mod, mgr, sent } = await manager();
    mod.recordBusy(["job"]);
    expect((await mgr.wakeInterrupted()).sort()).toEqual(["fresh", "job"]);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => s.senderId)).toEqual(["cork:restart", "cork:restart"]);
    // The message id is built from this, so it says where the message came from.
    expect(sent.map((s) => s.origin)).toEqual(["cork-restart", "cork-restart"]);
    expect(sent[0].text).toBe(mod.RESTART_WAKE_TEXT);
    expect(sent.find((s) => s.key === "job")?.chatId).toBe("oc_job");
    expect(fs.existsSync(wakeFile())).toBe(false);
  });

  it("asks for an empty reply when there is nothing to carry on with", async () => {
    const { RESTART_WAKE_TEXT } = await load();
    expect(RESTART_WAKE_TEXT).toMatch(/reply tool with empty text/);
  });

  it("ignores a record too old to be this restart's, and uses one only once", async () => {
    session("job", { writtenAgo: 40 * 60_000 });
    const { mod, mgr } = await manager();
    mod.recordBusy(["job"], Date.now() - 3 * 60_000);
    expect((await mgr.wakeInterrupted())).toEqual([]);
    mod.recordBusy(["job"]);
    expect((await mgr.wakeInterrupted())).toEqual(["job"]);
    expect((await mgr.wakeInterrupted())).toEqual([]);
  });

  it("leaves autopilot runs and local sessions alone", async () => {
    session("ap", { writtenAgo: 10_000, autopilot: true });
    session("local", { writtenAgo: 10_000, channel: "local" });
    const { mgr, sent } = await manager();
    expect((await mgr.wakeInterrupted())).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("sends nothing to a session that did not come up", async () => {
    session("fresh", { writtenAgo: 10_000 });
    const { mgr, sent } = await manager();
    mgr.ensureConnected.mockResolvedValue(false);
    expect((await mgr.wakeInterrupted())).toEqual(["fresh"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual([]);
  });

  it("does not wake an idle session whose file only its own exit freshened", async () => {
    // Every transcript in these tests ends in exit rows written just now; a
    // session that last spoke minutes ago must still count as quiet.
    session("idle", { writtenAgo: 9 * 60_000 });
    const { mod, mgr } = await manager();
    const t = fs.readdirSync(path.join(home, ".claude", "projects"))[0];
    const file = path.join(home, ".claude", "projects", t, "sid-idle.jsonl");
    expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(5000);
    expect(mod.lastConversationAt(ws, "sid-idle")).toBeLessThan(Date.now() - 8 * 60_000);
    expect((await mgr.wakeInterrupted())).toEqual([]);
  });
});
