import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A session's display name (Remote Control's title for Claude). cork gives it
 * once, when the conversation is new, and only a real name: never a chat id
 * left by a failed lookup, never the directory a local session fell back to.
 */
let dir: string;

async function load() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const m = await import("../src/session/manager.js");
  const { LOCAL_CHANNEL } = await import("../src/session/store.js");
  const mgr = new m.SessionManager({
    defaultWorkspace: "/tmp/cork-claude-name-ws",
    claude: { permissionMode: "default" },
    channels: {},
  } as never);
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  return { mgr, claudeName: m.claudeName, LOCAL_CHANNEL };
}

const lark = (chatName: string) =>
  ({ sessionId: "s", channel: "lark", chatId: "oc_1", chatName, workspace: "/w/proj" }) as never;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-claude-name-"));
  process.env.CORK_DIR = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the session's name", () => {
  it("names a new session after its chat, as is", async () => {
    const { mgr } = await load();
    const opts = mgr.startOptions("k", lark("Kai's 群"), false);
    expect(opts.name).toBe("Kai's 群");
    expect(opts.newId).toBe("s");
    expect(opts.resume).toBeUndefined();
  });

  it("still names a resumed session, for Remote Control; backends set a conversation's own title only when new", async () => {
    const { mgr } = await load();
    const opts = mgr.startOptions("k", lark("Team"), true);
    expect(opts.name).toBe("Team");
    expect(opts.resume).toBe("s");
  });

  it("gives no name when the chat's name was never found", async () => {
    const { mgr, claudeName } = await load();
    expect(claudeName(lark("oc_1"))).toBeUndefined();
    expect(claudeName(lark(""))).toBeUndefined();
    expect(mgr.startOptions("k", lark("oc_1"), false).name).toBeUndefined();
  });

  it("names a local session only when someone named it", async () => {
    const { claudeName, LOCAL_CHANNEL } = await load();
    const local = { channel: LOCAL_CHANNEL, chatId: "ab12cd34", workspace: "/w/proj" };
    expect(claudeName({ ...local, chatName: "proj" } as never)).toBeUndefined();
    expect(claudeName({ ...local, chatName: "Refactor", named: true } as never)).toBe("Refactor");
  });
});

describe("chat and local sessions", () => {
  it("has no chat: no cork tools, no chat instructions, and no prompts", async () => {
    const { mgr, LOCAL_CHANNEL } = await load();
    const meta = { sessionId: "s", channel: LOCAL_CHANNEL, chatId: "ab12cd34", chatName: "proj", workspace: "/w/proj" } as never;
    const opts = mgr.startOptions("k", meta, false);
    expect(opts.mcp).toBeUndefined();
    expect(opts.instructions).toBeUndefined();
    expect(opts.addDirs).toBeUndefined();
    expect(opts.permissionMode).toBe("bypassPermissions");
  });

  it("a chat session gets the cork MCP server, its instructions and its directories", async () => {
    const { mgr } = await load();
    const opts = mgr.startOptions("k", lark("Team"), false);
    expect(opts.mcp?.env).toMatchObject({ CORK_SESSION_KEY: "k", CORK_CHANNEL_NAME: "lark" });
    expect(opts.instructions).toBeTruthy();
    expect(opts.addDirs?.some((d) => d.endsWith(path.join("sessions", "k")))).toBe(true);
    expect(opts.permissionMode).toBe("default");
    expect(opts.workspace).toBe("/w/proj");
  });

  it("a chat session bypasses permissions only when the config says so", async () => {
    vi.resetModules();
    const m = await import("../src/session/manager.js");
    const mgr = new m.SessionManager({ defaultWorkspace: "/tmp", claude: { permissionMode: "bypassPermissions" }, channels: {} } as never);
    vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
    expect(mgr.startOptions("k", lark("Team"), false).permissionMode).toBe("bypassPermissions");
  });
});
