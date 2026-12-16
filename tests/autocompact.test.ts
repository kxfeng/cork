import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Every agent cork starts is told to compact early, so a long-running session
 * has room to write down what it is doing before the summary happens.
 *
 * This goes in as CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: an integer percentage
 * evaluated against whatever context window is in effect, so a session that
 * switches model recomputes its own threshold.
 *
 * Claude Code accepts the variable only in (0, 100]. Passing a value outside
 * that does nothing — silently — so cork drops it instead.
 */

let dir: string;

async function envFor(autoCompactPercent?: number): Promise<Record<string, string>> {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const { SessionManager } = await import("../src/session/manager.js");
  const mgr = new SessionManager({
    defaultWorkspace: "/tmp",
    claude: { permissionMode: "default", autoCompactPercent },
    channels: {},
  } as never);
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  const meta = { sessionId: "s", channel: "lark", chatId: "oc_1", chatName: "G", workspace: "/tmp" } as never;
  return mgr.startOptions("sess-key", meta, false).env!;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-autocompact-"));
  process.env.CORK_DIR = dir;
  delete process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("auto-compact percentage", () => {
  it("puts the configured percentage in the agent's environment", async () => {
    expect((await envFor(75)).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("75");
  });

  it("floors a fractional percentage rather than passing it through", async () => {
    expect((await envFor(75.6)).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("75");
  });

  it("accepts the top of the range", async () => {
    expect((await envFor(100)).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe("100");
  });

  it("sets nothing when the config says nothing", async () => {
    expect((await envFor(undefined)).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
  });

  it("drops a value claude would ignore instead of setting it", async () => {
    for (const bad of [0, -5, 101, Number.NaN]) {
      expect((await envFor(bad)).CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBeUndefined();
    }
  });

  it("still carries the session key", async () => {
    expect((await envFor(75)).CORK_SESSION_KEY).toBe("sess-key");
  });
});

describe("default config", () => {
  it("ships 75 so every session gets it without being configured", async () => {
    const { DEFAULT_CONFIG } = await import("../src/config/schema.js");
    expect(DEFAULT_CONFIG.claude.autoCompactPercent).toBe(75);
  });

  it("merges into a config file that predates the key", async () => {
    const { DEFAULT_CONFIG } = await import("../src/config/schema.js");
    const merged = {
      ...DEFAULT_CONFIG,
      claude: { ...DEFAULT_CONFIG.claude, ...{ permissionMode: "default" as const } },
    };
    expect(merged.claude.autoCompactPercent).toBe(75);
  });
});
