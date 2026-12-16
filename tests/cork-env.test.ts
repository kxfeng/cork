import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * ~/.cork/env is cork's way of handing a variable to every agent it starts —
 * the service manager (launchd/systemd) does not read the user's shell rc
 * files, so an export there never reaches a session. It goes into the
 * environment the agent process is started with (StartOptions.env).
 */

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-env-"));
  process.env.CORK_DIR = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeEnvFile(content: string): void {
  fs.writeFileSync(path.join(dir, "env"), content);
}

/** The environment an agent for a chat session would be started with. */
async function agentEnv(): Promise<Record<string, string>> {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const { SessionManager } = await import("../src/session/manager.js");
  const mgr = new SessionManager({ defaultWorkspace: "/tmp", claude: {}, channels: {} } as never);
  vi.spyOn(mgr, "panePath").mockReturnValue("/opt/bin:/usr/bin");
  const meta = { sessionId: "s", channel: "lark", chatId: "oc_1", chatName: "G", workspace: "/tmp" } as never;
  return mgr.startOptions("key-1", meta, false).env!;
}

describe("~/.cork/env", () => {
  it("reaches the agent's environment", async () => {
    writeEnvFile("HTTPS_PROXY=http://proxy.example:8080\n");
    expect((await agentEnv()).HTTPS_PROXY).toBe("http://proxy.example:8080");
  });

  it("wins over the daemon's own environment and the locale fallback", async () => {
    // A user who sets LANG in the file means it.
    writeEnvFile("LANG=ja_JP.UTF-8\nHOME=/elsewhere\n");
    const env = await agentEnv();
    expect(env.LANG).toBe("ja_JP.UTF-8");
    expect(env.HOME).toBe("/elsewhere");
  });

  it("still sets a locale when the file does not exist", async () => {
    const env = await agentEnv();
    expect(env.LANG).toBeTruthy();
    expect(env.LC_CTYPE).toBe(env.LANG);
  });

  it("does not leak into the cork MCP server's environment", async () => {
    // The MCP server gets only what it needs to reach the daemon.
    writeEnvFile("HTTPS_PROXY=http://user:secret@proxy.example:8080\n");
    vi.resetModules();
    const { SessionManager } = await import("../src/session/manager.js");
    const mgr = new SessionManager({ defaultWorkspace: "/tmp", claude: {}, channels: {} } as never);
    vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
    const meta = { sessionId: "s", channel: "lark", chatId: "oc_1", chatName: "G", workspace: "/tmp" } as never;
    expect(JSON.stringify(mgr.startOptions("k", meta, false).mcp)).not.toContain("secret");
  });
});

describe("the agent's environment", () => {
  it("starts the agent with the PATH read for the session", async () => {
    expect((await agentEnv()).PATH).toBe("/opt/bin:/usr/bin");
  });

  it("carries the session key", async () => {
    expect((await agentEnv()).CORK_SESSION_KEY).toBe("key-1");
  });

  it("drops the markers of a daemon started from inside Claude Code or tmux", async () => {
    process.env.CLAUDECODE = "1";
    process.env.TMUX = "/tmp/tmux-1/default,1,0";
    process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
    try {
      const env = await agentEnv();
      expect(env.CLAUDECODE).toBeUndefined();
      expect(env.TMUX).toBeUndefined();
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    } finally {
      delete process.env.CLAUDECODE;
      delete process.env.TMUX;
      delete process.env.CLAUDE_CODE_ENTRYPOINT;
    }
  });
});
