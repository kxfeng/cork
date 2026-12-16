import { describe, it, expect, afterEach, vi } from "vitest";

/**
 * `/exit` ends a session's agent and keeps its record; `/compact` asks the
 * agent to summarise now and reports when it says it has.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-exit-compact-${process.pid}`;
});

import fs from "node:fs";
import { fakeManager, settle, type FakeSession } from "./helpers/fake-agent.js";
import { saveAutopilot } from "../src/session/autopilot.js";
import { loadSession } from "../src/session/store.js";
import { handleCommand } from "../src/dispatcher/commands.js";

async function running() {
  const { mgr, backend } = fakeManager();
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  mgr.prepareSession({ channel: "lark", chatId: "oc_1" });
  await settle();
  const key = mgr.sessionKeyFor("lark", "oc_1")!;
  return { mgr, backend, key, agent: backend.sessionFor(key) as FakeSession };
}

/** Run a command in oc_1 and collect cork's replies. */
async function command(mgr: Parameters<typeof handleCommand>[2], text: string) {
  const replies: string[] = [];
  const channel = { sendReply: async (_c: string, t: string) => void replies.push(t) } as never;
  await handleCommand(
    channel,
    { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om", senderId: "ou", text } as never,
    mgr
  );
  return replies;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("exitSession", () => {
  it("closes the agent and keeps the record, so the next message resumes", async () => {
    const { mgr, key, agent } = await running();
    expect(await mgr.exitSession(key)).toBe("exited");
    expect(agent.closed).toBe(true);
    expect(mgr.agentOf(key)).toBeUndefined();
    expect(loadSession(key)?.sessionId).toBe(agent.id);
  });

  it("does not start a stopped session just to stop it", async () => {
    const { mgr, backend, key } = await running();
    await mgr.exitSession(key);
    expect(await mgr.exitSession(key)).toBe("not-running");
    expect(backend.starts).toHaveLength(1);
  });

  it("says not-running for a key it has no session for", async () => {
    const { mgr } = fakeManager();
    expect(await mgr.exitSession("nope")).toBe("not-running");
  });

  it("refuses while an autopilot run would bring the session straight back", async () => {
    const { mgr, key, agent } = await running();
    saveAutopilot(key, { state: "running" } as never);
    expect(await mgr.exitSession(key)).toBe("autopilot");
    expect(agent.closed).toBe(false);
  });
});

describe("compactSession and waitForCompact", () => {
  it("asks the agent to compact", async () => {
    const { mgr, key, agent } = await running();
    expect(await mgr.compactSession(key)).toEqual({ ok: true });
    expect(agent.compacts).toBe(1);
  });

  it("says why when the agent refuses", async () => {
    const { mgr, key, agent } = await running();
    vi.spyOn(agent, "compact").mockRejectedValue(new Error("nothing to compact"));
    expect(await mgr.compactSession(key)).toEqual({ ok: false, reason: "nothing to compact" });
  });

  it("refuses a session that is not running", async () => {
    const { mgr } = fakeManager();
    expect(await mgr.compactSession("nope")).toEqual({ ok: false, reason: "the session is not running" });
    expect(await mgr.waitForCompact("nope")).toBeNull();
  });

  it("resolves with the sizes and how long it took when the agent reports it", async () => {
    const { mgr, key, agent } = await running();
    vi.useFakeTimers({ now: 1_000_000 });
    const done = mgr.waitForCompact(key);
    vi.setSystemTime(1_042_000);
    agent.emit("compacted", { preTokens: 150_000, postTokens: 20_000 });
    expect(await done).toEqual({ preTokens: 150_000, postTokens: 20_000, durationMs: 42_000 });
  });

  it("resolves null when the agent exits first", async () => {
    const { mgr, key, agent } = await running();
    const done = mgr.waitForCompact(key);
    agent.die();
    expect(await done).toBeNull();
  });

  it("resolves null when nothing comes back in time", async () => {
    const { mgr, key } = await running();
    vi.useFakeTimers();
    const done = mgr.waitForCompact(key, 5_000);
    vi.advanceTimersByTime(5_000);
    expect(await done).toBeNull();
  });

  it("stops listening once it has an answer", async () => {
    const { mgr, key, agent } = await running();
    const done = mgr.waitForCompact(key);
    agent.emit("compacted", {});
    await done;
    expect(agent.listenerCount("exited")).toBe(1); // only the manager's own
  });
});

describe("/exit", () => {
  it("says the next message resumes", async () => {
    const { mgr } = await running();
    expect(await command(mgr, "/exit")).toEqual(["👋 Exited — the next message resumes this conversation."]);
  });

  it("says nothing is running when nothing is", async () => {
    const { mgr, key } = await running();
    await mgr.exitSession(key);
    expect(await command(mgr, "/exit")).toEqual([
      "ℹ️ Nothing is running here — the next message starts it again.",
    ]);
  });

  it("points at /ap stop while autopilot runs", async () => {
    const { mgr, key } = await running();
    saveAutopilot(key, { state: "running" } as never);
    const [reply] = await command(mgr, "/exit");
    expect(reply).toContain("/ap stop");
  });

  it("asks for a message first in a chat with no session", async () => {
    const { mgr } = fakeManager();
    expect(await command(mgr, "/exit")).toEqual(["ℹ️ No session here yet — say something first."]);
  });
});

describe("/compact", () => {
  it("says it started, then reports the result when the agent does", async () => {
    const { mgr, agent } = await running();
    const replies = await command(mgr, "/compact");
    expect(replies).toEqual(["📦 Compacting…"]);
    expect(agent.compacts).toBe(1);
    agent.emit("compacted", { preTokens: 150_000, postTokens: 20_000 });
    await settle();
    expect(replies[1]).toMatch(/^📦 Compacted — .+ → .+ tokens in \d+s$/);
  });

  it("is not a compact with instructions any more", async () => {
    // `/compact <text>` falls through to the agent as an ordinary message.
    const { mgr, agent } = await running();
    expect(await command(mgr, "/compact keep the TCC findings")).toEqual([]);
    expect(agent.compacts).toBe(0);
  });

  it("says why when the session is not running", async () => {
    const { mgr, key } = await running();
    await mgr.exitSession(key);
    expect(await command(mgr, "/compact")).toEqual(["⚠️ Not compacted — the session is not running"]);
  });
});
