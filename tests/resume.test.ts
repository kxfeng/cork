import { describe, it, expect, afterEach, vi } from "vitest";

/**
 * Resume or start fresh. The agent says whether a conversation can be picked
 * up (AgentBackend.canResume); a session whose conversation the agent has
 * deleted (Claude reaps transcripts idle past cleanupPeriodDays) must not try
 * to resume into a gone id. It starts a new conversation instead, and the
 * chat is told when it had spoken in the old one.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-resume-${process.pid}`;
});

import fs from "node:fs";
import { fakeManager, settle } from "./helpers/fake-agent.js";
import { loadSession, saveSession, type SessionMeta } from "../src/session/store.js";
import { ConversationInUseError } from "../src/agent/types.js";

function meta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: "old-session-id",
    channel: "lark",
    chatId: "c1",
    chatType: "p2p",
    chatName: "Test",
    workspace: "/tmp",
    createdAt: "2026-01-01T00:00:00Z",
    lastActiveAt: "2026-01-01T00:00:00Z",
    lastMessagePreview: "",
    claudeSessionStarted: true,
    mentionRequired: false,
    ...over,
  };
}

function manager() {
  const fm = fakeManager();
  vi.spyOn(fm.mgr, "panePath").mockReturnValue("/usr/bin");
  const errors: string[] = [];
  fm.mgr.on("error", (_key: string, msg: string) => errors.push(msg));
  return { ...fm, errors };
}

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("resolveResume", () => {
  it("resumes when the agent can pick the conversation up", () => {
    const { mgr, errors } = manager();
    const m = meta();
    expect(mgr.resolveResume("k", m, () => true)).toBe(true);
    expect(m.sessionId).toBe("old-session-id");
    expect(errors).toEqual([]);
  });

  it("asks the agent with the id, the workspace and whether anyone ever spoke", () => {
    const { mgr } = manager();
    const canResume = vi.fn(() => false);
    mgr.resolveResume("k", meta({ claudeSessionStarted: false }), canResume);
    expect(canResume).toHaveBeenCalledWith("old-session-id", "/tmp", false);
  });

  it("starts fresh, silently, when no message was ever delivered", () => {
    // A chat warmed on creation and stopped idle before anyone spoke in it.
    const { mgr, errors } = manager();
    const m = meta({ claudeSessionStarted: false });
    expect(mgr.resolveResume("k", m, () => false)).toBe(false);
    expect(m.sessionId).toBe("old-session-id");
    expect(errors).toEqual([]);
  });

  it("starts fresh, and tells the chat, when a conversation that was used is gone", () => {
    const { mgr, errors } = manager();
    expect(mgr.resolveResume("k", meta(), () => false)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("was cleaned up");
  });

  it("says nothing for a local session: there is no chat to tell", () => {
    const { mgr, errors } = manager();
    expect(mgr.resolveResume("k", meta({ channel: "local" }), () => false)).toBe(false);
    expect(errors).toEqual([]);
  });
});

describe("starting an agent", () => {
  it("resumes the recorded conversation", async () => {
    const { mgr, backend } = manager();
    saveSession("k", meta());
    mgr.startSessionByKey("k");
    await settle();
    expect(backend.starts).toHaveLength(1);
    expect(backend.starts[0]).toMatchObject({ resume: "old-session-id" });
    expect(backend.starts[0].newId).toBeUndefined();
    expect(mgr.agentOf("k")).toBeDefined();
  });

  it("starts a conversation under the recorded id when it cannot resume", async () => {
    const { mgr, backend } = manager();
    backend.resumable = false;
    saveSession("k", meta({ claudeSessionStarted: false }));
    mgr.startSessionByKey("k");
    await settle();
    expect(backend.starts[0]).toMatchObject({ newId: "old-session-id" });
    expect(backend.starts[0].resume).toBeUndefined();
  });

  it("falls back to a new conversation when the resume itself fails, and says so", async () => {
    const { mgr, backend, errors } = manager();
    backend.failNext = new Error("No conversation found with session ID");
    saveSession("k", meta());
    mgr.startSessionByKey("k");
    await settle();

    expect(backend.starts).toHaveLength(2);
    expect(backend.starts[0].resume).toBe("old-session-id");
    const fresh = backend.starts[1];
    expect(fresh.resume).toBeUndefined();
    expect(fresh.newId).toBeTruthy();
    expect(fresh.newId).not.toBe("old-session-id");
    expect(mgr.agentOf("k")).toBeDefined();
    // The record follows the new conversation.
    expect(loadSession("k")?.sessionId).toBe(fresh.newId);
    expect(errors).toEqual(["The previous conversation could not be resumed — continuing in a new one."]);
  });

  it("keeps the conversation, and does not start, when another app holds it", async () => {
    const { mgr, backend, errors } = manager();
    backend.failNext = new ConversationInUseError("open in another app");
    saveSession("k", meta());
    mgr.startSessionByKey("k");
    await settle();

    expect(backend.starts).toHaveLength(1);
    expect(mgr.agentOf("k")).toBeUndefined();
    expect(loadSession("k")?.sessionId).toBe("old-session-id");
    expect(errors).toEqual(["Failed to start Claude: open in another app"]);

    // The next try resumes the same conversation.
    mgr.startSessionByKey("k");
    await settle();
    expect(backend.starts[1]).toMatchObject({ resume: "old-session-id" });
    expect(mgr.agentOf("k")).toBeDefined();
  });

  it("falls back without a notice for a local session", async () => {
    const { mgr, backend, errors } = manager();
    backend.failNext = new Error("gone");
    saveSession("k", meta({ channel: "local" }));
    mgr.startSessionByKey("k");
    await settle();
    expect(backend.starts).toHaveLength(2);
    expect(mgr.agentOf("k")).toBeDefined();
    expect(errors).toEqual([]);
  });

  it("gives up, and says why, when a fresh start fails", async () => {
    const { mgr, backend, errors } = manager();
    backend.failNext = new Error("claude was not found on PATH");
    saveSession("k", meta({ claudeSessionStarted: false }));
    backend.resumable = false;
    mgr.startSessionByKey("k");
    await settle();
    expect(backend.starts).toHaveLength(1);
    expect(mgr.agentOf("k")).toBeUndefined();
    expect(errors).toEqual(["Failed to start Claude: claude was not found on PATH"]);
  });
});

describe("claudeSessionStarted", () => {
  it("is set by the first delivered message, not by the agent coming up", async () => {
    const { mgr } = manager();
    saveSession("k", meta({ claudeSessionStarted: false }));
    mgr.startSessionByKey("k");
    await settle();
    expect(loadSession("k")?.claudeSessionStarted).toBe(false);

    await mgr.dispatch({
      channel: "lark",
      chatId: "c1",
      chatType: "p2p",
      messageId: "om_1",
      senderId: "ou_1",
      text: "hi",
    } as never);
    await settle();
    expect(loadSession("k")?.claudeSessionStarted).toBe(true);
  });
});
