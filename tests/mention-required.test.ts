import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DEFAULT_CONFIG, type CorkConfig } from "../src/config/schema.js";

const testDir = path.join(os.tmpdir(), `cork-test-mention-${process.pid}`);

vi.mock("../src/config/paths.js", () => ({
  paths: { sessionsDir: testDir },
}));

const { saveSession, newSessionId, findSessionId } = await import(
  "../src/session/store.js"
);
const { SessionManager } = await import("../src/session/manager.js");

function createSessionFile(chatId: string, mentionRequired: boolean): void {
  // The id is opaque; the chat this record serves is stated in the meta, which
  // is what the manager looks it up by.
  saveSession(newSessionId(), {
    sessionId: "test-uuid",
    channel: "lark",
    chatId,
    chatType: "group",
    chatName: "Test Group",
    workspace: "/workspace",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    lastMessagePreview: "",
    claudeSessionStarted: false,
    mentionRequired,
  });
}

function newManager(channels: CorkConfig["channels"] = {}): InstanceType<typeof SessionManager> {
  return new SessionManager({ ...DEFAULT_CONFIG, channels, defaultWorkspace: testDir });
}

describe("SessionManager mention-required", () => {
  beforeEach(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
    vi.resetModules();
  });

  it("defaults to true when no session record exists", () => {
    expect(newManager().getMentionRequired("lark", "unknown_chat")).toBe(true);
  });

  it("uses each channel's default for the first message and persists it for the new chat", () => {
    const channels: CorkConfig["channels"] = {
      slack: { botToken: "test", appToken: "test", owners: [], defaultMentionRequired: false },
      lark: { appId: "test", appSecret: "test", domain: "lark", owners: [], ackEmoji: "", defaultMentionRequired: true },
    };
    const m = newManager(channels);
    expect(m.getMentionRequired("slack", "CNEW")).toBe(false);
    expect(m.getMentionRequired("lark", "LNEW")).toBe(true);
    expect(m.getMentionRequired("telegram", "TNEW")).toBe(true);

    m.ensureSession({
      channel: "slack", chatId: "CNEW", chatType: "group",
      messageId: "m1", senderId: "s1", text: "hello",
    });

    const restarted = newManager();
    expect(restarted.getMentionRequired("slack", "CNEW")).toBe(false);
    restarted.setMentionRequired("slack", "CNEW", true);
    expect(newManager(channels).getMentionRequired("slack", "CNEW")).toBe(true);
  });

  it("reads mentionRequired from the persisted SessionMeta", () => {
    createSessionFile("read_chat", false);
    expect(newManager().getMentionRequired("lark", "read_chat")).toBe(false);
  });

  it("setMentionRequired persists to the SessionMeta on disk", () => {
    createSessionFile("write_chat", true);
    const m = newManager();
    m.setMentionRequired("lark", "write_chat", false);

    const id = findSessionId("lark", "write_chat")!;
    const data = JSON.parse(
      fs.readFileSync(path.join(testDir, id, "session.json"), "utf-8")
    );
    expect(data.mentionRequired).toBe(false);
    expect(m.getMentionRequired("lark", "write_chat")).toBe(false);
  });

  it("setMentionRequired is a no-op when no session record exists", () => {
    const m = newManager();
    expect(() => m.setMentionRequired("lark", "ghost_chat", false)).not.toThrow();
    // Nothing to act on yet, so the read falls back to the default.
    expect(m.getMentionRequired("lark", "ghost_chat")).toBe(true);
  });

  it("updates the live in-memory meta so a later save cannot clobber it", () => {
    // Regression test for the cache/meta desync bug: setMentionRequired must
    // mutate the same SessionMeta object that dispatch re-persists, otherwise
    // the next saveSession reverts the value.
    createSessionFile("live_chat", true);
    const m = newManager();

    // Bring the session into memory (existing meta → no config needed).
    m.ensureSession({
      channel: "lark",
      chatId: "live_chat",
      chatType: "group",
      messageId: "m1",
      senderId: "s1",
      text: "hi",
    });

    m.setMentionRequired("lark", "live_chat", false);

    // The in-memory meta — the object the manager re-persists on every
    // dispatch — must reflect the change.
    expect(m.getSession("lark", "live_chat")!.meta.mentionRequired).toBe(false);

    // Re-persisting that meta (as dispatch does) keeps the value.
    const id = m.getSession("lark", "live_chat")!.key;
    saveSession(id, m.getSession("lark", "live_chat")!.meta);
    const data = JSON.parse(
      fs.readFileSync(path.join(testDir, id, "session.json"), "utf-8")
    );
    expect(data.mentionRequired).toBe(false);
  });
});
