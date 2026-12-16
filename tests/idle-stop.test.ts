import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * An agent is stopped only when nothing at all is happening in it. Each rule
 * below is one way something can be happening; any one keeps it up.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-idle-${process.pid}`;
});

import fs from "node:fs";
import { idleVerdict, idleLimitMs, LOCAL_IDLE_STOP_MS, type IdleFacts } from "../src/session/idle-stop.js";
import { fakeManager, settle, type FakeSession } from "./helpers/fake-agent.js";
import { saveAutopilot } from "../src/session/autopilot.js";
import { loadSession, saveSession, type SessionMeta } from "../src/session/store.js";

const H = 3_600_000;
const NOW = 100 * H;
const LIMIT = 4 * H;

const quiet: IdleFacts = {
  status: "idle",
  autopilot: false,
  lastInteractionAt: NOW - 5 * H,
};

describe("idleVerdict", () => {
  it("stops an agent that has been quiet past the limit", () => {
    expect(idleVerdict(quiet, NOW, LIMIT)).toEqual({ stop: true });
  });

  it.each(["busy", "waiting"])("keeps an agent that is %s", (status) => {
    expect(idleVerdict({ ...quiet, status }, NOW, LIMIT)).toEqual({ stop: false, why: `the agent is ${status}` });
  });

  it("keeps an agent with an autopilot run", () => {
    // The run's watcher would restart it at once.
    expect(idleVerdict({ ...quiet, autopilot: true }, NOW, LIMIT)).toEqual({ stop: false, why: "autopilot is running" });
  });

  it("keeps an agent with anything inside the limit", () => {
    expect(idleVerdict({ ...quiet, lastInteractionAt: NOW - 3 * H }, NOW, LIMIT)).toEqual({
      stop: false,
      why: "recent activity",
    });
  });
});

describe("idleLimitMs", () => {
  it("reads hours", () => {
    expect(idleLimitMs(4)).toBe(4 * H);
    expect(idleLimitMs(0.5)).toBe(H / 2);
  });

  it.each([0, -1, undefined, Number.NaN])("is off for %s", (h) => {
    expect(idleLimitMs(h as number | undefined)).toBeNull();
  });
});

// --- the sweep, over running fake agents -------------------------------------

const T0 = Date.parse("2026-06-01T00:00:00Z");

function manager() {
  const fm = fakeManager({ defaultWorkspace: "/tmp" } as never);
  vi.spyOn(fm.mgr, "panePath").mockReturnValue("/usr/bin");
  return fm;
}

/** Bring up a chat session's agent now, the way a warm-up does. */
async function chat(fm: ReturnType<typeof manager>, chatId: string) {
  fm.mgr.prepareSession({ channel: "lark", chatId });
  await settle();
  const key = fm.mgr.sessionKeyFor("lark", chatId)!;
  return { key, agent: fm.backend.sessionFor(key) as FakeSession };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("the sweep", () => {
  it("stops the quiet agent and only that one", async () => {
    const fm = manager();
    const quietOne = await chat(fm, "oc_quiet");
    const recent = await chat(fm, "oc_recent");
    const working = await chat(fm, "oc_working");
    const waiting = await chat(fm, "oc_waiting");

    vi.setSystemTime(T0 + 4 * H);
    recent.agent.finishTurn(); // a turn that ended an hour before the sweep
    await working.agent.send("still going"); // mid-turn
    waiting.agent.ask({
      id: "r1",
      title: "Allow?",
      detail: "",
      questions: [{ prompt: "Allow?", options: [{ label: "Yes" }], multiSelect: false, allowsText: false }],
    });

    expect(fm.mgr.stopIdleSessions(T0 + 5 * H, LIMIT)).toEqual([quietOne.key]);
    expect(quietOne.agent.closed).toBe(true);
    expect(recent.agent.closed).toBe(false);
    expect(working.agent.closed).toBe(false);
    expect(waiting.agent.closed).toBe(false);
  });

  it("counts from when the agent came up, not from an old record", async () => {
    // Resumed ten minutes ago over a conversation last touched yesterday: up
    // for ten minutes, not idle for a day.
    const fm = manager();
    saveSession("old", {
      sessionId: "s-old",
      channel: "lark",
      chatId: "oc_old",
      chatType: "group",
      chatName: "old",
      workspace: "/tmp",
      createdAt: new Date(T0 - 24 * H).toISOString(),
      lastActiveAt: new Date(T0 - 24 * H).toISOString(),
      lastMessagePreview: "",
      claudeSessionStarted: true,
      mentionRequired: true,
    });
    fm.mgr.startSessionByKey("old");
    await settle();
    expect(fm.mgr.stopIdleSessions(T0 + 10 * 60_000, LIMIT)).toEqual([]);
  });

  it("counts a message sent to the agent as activity", async () => {
    const fm = manager();
    const { key } = await chat(fm, "oc_talk");
    vi.setSystemTime(T0 + 3 * H);
    await fm.mgr.dispatch({ channel: "lark", chatId: "oc_talk", chatType: "group", messageId: "om", senderId: "ou", text: "hi" } as never);
    fm.mgr.noteReply(key); // replied, so the watcher has no reminder to send
    fm.backend.sessionFor(key)!.finishTurn();
    expect(fm.mgr.stopIdleSessions(T0 + 5 * H, LIMIT)).toEqual([]);
    expect(fm.mgr.stopIdleSessions(T0 + 7 * H + 1, LIMIT)).toEqual([key]);
  });

  it("keeps an agent with an autopilot run", async () => {
    const fm = manager();
    const { key } = await chat(fm, "oc_task");
    saveAutopilot(key, { state: "running" } as never);
    expect(fm.mgr.stopIdleSessions(T0 + 5 * H, LIMIT)).toEqual([]);
  });

  it("leaves sessions with no running agent alone", async () => {
    const fm = manager();
    const { key } = await chat(fm, "oc_gone");
    await fm.mgr.exitSession(key);
    const stop = vi.spyOn(fm.mgr, "stopSessionByKey");
    expect(fm.mgr.stopIdleSessions(T0 + 50 * H, LIMIT)).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  });

  it("gives a local session a week, not the chat limit", async () => {
    // Driven from the browser or over Remote Control, and nothing brings it
    // back once stopped. A day's silence is not forgotten; a week's is.
    const fm = manager();
    const { key } = fm.mgr.createLocalSession({ workspace: "/tmp" });
    await settle();
    expect(fm.mgr.stopIdleSessions(T0 + 24 * H, LIMIT)).toEqual([]);
    expect(fm.mgr.stopIdleSessions(T0 + LOCAL_IDLE_STOP_MS + 1, LIMIT)).toEqual([key]);
  });

  it("does not start at all when turned off", () => {
    const { mgr } = fakeManager({ claude: { idleStopHours: 0 } } as never);
    mgr.startIdleStop();
    expect((mgr as unknown as { idleTimer?: unknown }).idleTimer).toBeUndefined();
  });
});

// --- local sessions across daemon starts -------------------------------------

function localMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: `sid-${Math.random()}`,
    channel: "local",
    chatId: "ab12cd34",
    chatType: "p2p",
    chatName: "proj",
    workspace: "/tmp",
    createdAt: new Date(T0 - 2 * H).toISOString(),
    lastActiveAt: new Date(T0 - 2 * H).toISOString(),
    lastMessagePreview: "",
    claudeSessionStarted: true,
    mentionRequired: false,
    ...over,
  };
}

describe("bringing local sessions back on start", () => {
  it("starts the local sessions someone left running, and only those", async () => {
    const fm = manager();
    saveSession("kept", localMeta({ keepAlive: true }));
    saveSession("stopped", localMeta({ chatId: "cd34ef56" }));
    saveSession("chat", localMeta({ channel: "lark", chatId: "oc_chat", keepAlive: true }));
    expect(fm.mgr.restoreLocalSessions(T0)).toEqual(["kept"]);
    await settle();
    expect(fm.mgr.agentOf("kept")).toBeDefined();
  });

  it("does not start one that is already up", async () => {
    const fm = manager();
    saveSession("up", localMeta({ keepAlive: true }));
    fm.mgr.startSessionByKey("up");
    await settle();
    expect(fm.mgr.restoreLocalSessions(T0)).toEqual([]);
    expect(fm.backend.starts).toHaveLength(1);
  });

  it("leaves one untouched for a week, and stops marking it", () => {
    const fm = manager();
    saveSession("forgotten", localMeta({ keepAlive: true, lastActiveAt: new Date(T0 - 8 * 24 * H).toISOString() }));
    expect(fm.mgr.restoreLocalSessions(T0)).toEqual([]);
    expect(loadSession("forgotten")?.keepAlive).toBeUndefined();
  });
});

describe("marking a local session as meant to be up", () => {
  it("is set by a Start someone pressed, which also moves lastActiveAt, and cleared by a stop", () => {
    const fm = manager();
    saveSession("l", localMeta());
    const before = loadSession("l")!.lastActiveAt;

    fm.mgr.startSessionByKey("l"); // cork's own start
    expect(loadSession("l")!.keepAlive).toBeUndefined();
    expect(loadSession("l")!.lastActiveAt).toBe(before);

    fm.mgr.startSessionByKey("l", { byUser: true });
    expect(loadSession("l")!.keepAlive).toBe(true);
    expect(Date.parse(loadSession("l")!.lastActiveAt)).toBeGreaterThan(Date.parse(before));

    fm.mgr.stopSessionByKey("l");
    expect(loadSession("l")!.keepAlive).toBeUndefined();
  });
});
