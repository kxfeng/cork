import { describe, it, expect, afterEach, vi } from "vitest";

/**
 * `/reset [agent] [workspace]` starts a chat over in a new conversation, on
 * another agent or in another workspace if named, keeping the chat's settings.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-reset-${process.pid}`;
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakeManager, settle, type FakeSession } from "./helpers/fake-agent.js";
import { saveAutopilot } from "../src/session/autopilot.js";
import { loadSession, saveSession } from "../src/session/store.js";
import { handleCommand } from "../src/dispatcher/commands.js";

async function running() {
  const { mgr, backend } = fakeManager();
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  mgr.prepareSession({ channel: "lark", chatId: "oc_1" });
  await settle();
  const key = mgr.sessionKeyFor("lark", "oc_1")!;
  return { mgr, backend, key, agent: backend.sessionFor(key) as FakeSession };
}

async function command(mgr: Parameters<typeof handleCommand>[2], text: string) {
  const replies: string[] = [];
  const channel = { sendReply: async (_c: string, t: string) => void replies.push(t) } as never;
  await handleCommand(
    channel,
    { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om", senderId: "ou", text, fromOwner: true } as never,
    mgr
  );
  return replies;
}

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("web agent switch", () => {
  it("keeps the chat and starts another agent without importing prior context", async () => {
    const { mgr, key, agent, backend } = await running();
    const old = loadSession(key)!;
    expect(await mgr.switchAgent(key, "codex")).toBeUndefined();
    await settle();
    expect(agent.closed).toBe(true);
    expect(loadSession(key)).toMatchObject({
      agent: "codex", workspace: old.workspace, chatId: old.chatId,
    });
    expect(loadSession(key)!.sessionId).not.toBe(old.sessionId);
    expect(backend.sessionFor(key)?.sent).toEqual([]);
    expect(await mgr.switchAgent(key, "codex")).toMatch(/already/);
    expect(await mgr.switchAgent(key, "claude")).toBeUndefined();
    await settle();
    expect(loadSession(key)?.agent).toBe("claude");
  });

  it("switches a web-only session without adding chat tools", async () => {
    const { mgr, backend } = fakeManager();
    const { key } = mgr.createLocalSession({ name: "Local" });
    await settle();
    expect(await mgr.switchAgent(key, "codex")).toBeUndefined();
    await settle();
    const start = backend.starts.at(-1)!;
    expect(start.mcp).toBeUndefined();
    expect(start.instructions).toBeUndefined();
    expect(loadSession(key)).toMatchObject({ agent: "codex", chatName: "Local", keepAlive: true });
  });

  it("leaves running work and autopilot alone", async () => {
    const { mgr, key, agent } = await running();
    const busy = vi.spyOn(agent, "busy").mockReturnValue(true);
    expect(await mgr.switchAgent(key, "codex")).toMatch(/current turn/);
    busy.mockRestore();
    saveAutopilot(key, { state: "running" } as never);
    expect(await mgr.switchAgent(key, "codex")).toMatch(/autopilot/);
    expect(agent.closed).toBe(false);
  });
});

describe("/reset", () => {
  it("stops the agent and gives the chat a new conversation, keeping its settings", async () => {
    const { mgr, key, agent } = await running();
    const meta = loadSession(key)!;
    saveSession(key, { ...meta, allows: ["ou_guest"], mentionRequired: false });
    const before = loadSession(key)!;
    const replies = await command(mgr, "/reset");
    expect(agent.closed).toBe(true);
    const after = loadSession(key)!;
    expect(after.sessionId).not.toBe(before.sessionId);
    expect(after.claudeSessionStarted).toBe(false);
    expect(after.agent ?? "claude").toBe(before.agent ?? "claude");
    expect(after.workspace).toBe(before.workspace);
    expect(replies[0]).toMatch(/Started over/);
    expect(replies[0]).toContain(after.sessionId);
  });

  it("switches the agent and the workspace when named, making the folder", async () => {
    const { mgr, key } = await running();
    const ws = path.join(os.tmpdir(), `cork-reset-ws-${process.pid}`, "proj");
    await command(mgr, `/reset codex ${ws}`);
    const after = loadSession(key)!;
    expect(after.agent).toBe("codex");
    expect(after.workspace).toBe(ws);
    expect(fs.existsSync(ws)).toBe(true);
    fs.rmSync(path.dirname(ws), { recursive: true, force: true });
  });

  it("refuses '..', a word that is neither an agent nor a path, and a running autopilot", async () => {
    const { mgr, key } = await running();
    const id = loadSession(key)!.sessionId;
    expect((await command(mgr, "/reset /tmp/../etc"))[0]).toMatch(/'\.\.'/);
    expect((await command(mgr, "/reset gemini"))[0]).toMatch(/Usage/);
    saveAutopilot(key, { state: "running" } as never);
    expect((await command(mgr, "/reset"))[0]).toMatch(/Autopilot/);
    expect(loadSession(key)!.sessionId).toBe(id);
  });
});
