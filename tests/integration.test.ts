import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Redirect every cork path into an isolated temp dir before any source
// module loads. daemon.start() writes claude-settings.json via
// writeClaudeSettings, and stop() writes the wake record — without this the suite would
// overwrite the real ~/.cork. vi.hoisted lets the mock factory use the path.
const corkHome = vi.hoisted(
  () =>
    `${(process.env.TMPDIR || "/tmp").replace(/\/+$/, "")}/cork-test-home-${process.pid}`
);
vi.mock("../src/config/paths.js", () => ({
  paths: {
    corkDir: corkHome,
    configFile: `${corkHome}/config.json`,
    legacyConfigFile: `${corkHome}/config.jsonc`,
    envFile: `${corkHome}/env`,
    sessionsDir: `${corkHome}/sessions`,
    spoolDir: `${corkHome}/spool`,
    commandsDir: `${corkHome}/commands`,
    agentDir: `${corkHome}/agent`,
    socketPath: `${corkHome}/cork.sock`,
    wakeFile: `${corkHome}/wake-on-start.json`,
    logsDir: `${corkHome}/logs`,
    logFile: `${corkHome}/logs/cork.log`,
    stdoutLog: `${corkHome}/logs/stdout.log`,
    stderrLog: `${corkHome}/logs/stderr.log`,
    launchdPlist: `${corkHome}/com.cork.daemon.plist`,
  },
}));

import { TestChannel } from "../src/channels/test/index.js";
import { CorkDaemon } from "../src/daemon/daemon.js";
import type { CorkConfig } from "../src/config/schema.js";

// Use a unique temp dir for each test run
function makeTempDir(): string {
  const dir = path.join(os.tmpdir(), `cork-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function makeConfig(workspace: string): CorkConfig {
  return {
    defaultWorkspace: workspace,
    claude: {
      permissionMode: "bypassPermissions",
      extraArgs: [],
    },
    channels: {},
  };
}

describe("Cork Integration Tests (commands)", () => {
  let tempDir: string;
  let channel: TestChannel;
  let daemon: CorkDaemon;
  let sockPath: string;

  beforeEach(() => {
    tempDir = makeTempDir();
    sockPath = path.join(tempDir, "test.sock");
    channel = new TestChannel();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
    }
    // Wipe the per-test workspace and the isolated cork home. The real
    // ~/.cork is mocked away, so nothing here can reach it.
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(corkHome, { recursive: true, force: true });
  });

  it("/new asks for a title, and says so where the channel cannot create a group", async () => {
    const config = makeConfig(tempDir);
    daemon = new CorkDaemon(config, [channel], sockPath);
    await daemon.start();

    await channel.injectMessage({ text: "/new", chatId: "test-chat-new" });
    expect(channel.getFinalReplies().at(-1)!.content).toContain("/new [claude|codex] <title>");

    await channel.injectMessage({ text: "/new codex fix the build", chatId: "test-chat-new" });
    expect(channel.getFinalReplies().at(-1)!.content).toContain("not supported");
  }, 30000);

  it("/status shows session info", async () => {
    const config = makeConfig(tempDir);
    daemon = new CorkDaemon(config, [channel], sockPath);
    await daemon.start();

    await channel.injectMessage({
      text: "/status",
      chatId: "test-chat-status",
    });

    const replies = channel.getFinalReplies();
    expect(replies.length).toBeGreaterThanOrEqual(1);
    const reply = replies[replies.length - 1];
    expect(reply.content).toContain("Session Status");
    expect(reply.content).toContain("Workspace:");
    expect(reply.content).toContain("Agent:");
    expect(reply.content).toContain("Context:");
  }, 30000);

  // Regression for the "Watchdog Modification" group bug: the first message
  // is /mention-off. Previously setMentionRequired silently no-op'd (no
  // session record existed yet), so the ✅ reply lied — the setting never
  // persisted and the next non-@bot message stayed blocked. Now ensureSession
  // runs before handleCommand, so the meta exists and gets saved.
  it("/mention-off on a fresh group persists mentionRequired=false", async () => {
    const config = makeConfig(tempDir);
    daemon = new CorkDaemon(config, [channel], sockPath);
    await daemon.start();

    await channel.injectMessage({
      text: "/mention-off",
      chatId: "test-chat-mentionoff",
      chatType: "group",
    });

    const replies = channel.getFinalReplies();
    expect(replies.length).toBeGreaterThanOrEqual(1);
    expect(replies[replies.length - 1].content).toContain(
      "Mention requirement disabled"
    );

    // Session record should now exist on disk with mentionRequired=false. Its
    // directory is named by an opaque id, so find it by the chat it serves.
    const sessionsDir = path.join(corkHome, "sessions");
    const metas = fs
      .readdirSync(sessionsDir)
      .map((id) => path.join(sessionsDir, id, "session.json"))
      .filter((f) => fs.existsSync(f))
      .map((f) => JSON.parse(fs.readFileSync(f, "utf-8")));
    const data = metas.find(
      (m) => m.chatId === "test-chat-mentionoff"
    );
    expect(data).toBeDefined();
    expect(data.mentionRequired).toBe(false);
    expect(data.chatType).toBe("group");
  }, 30000);
});
