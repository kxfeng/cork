import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * `cork session create` is what the new-chat command runs to create and warm a
 * session for a freshly created group. It must enqueue a command the daemon
 * will accept. Settings ride along under their session.json names, and only
 * when given: new-chat passes `--mentionRequired false` itself, so a session
 * created any other way gets the default (an @mention required).
 *
 * The spool is ~/.cork/spool, deliberately not ~/.cork/commands — that name
 * belongs to the user's own slash commands, and the spool deletes files it does
 * not recognise.
 */
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-cli-"));
  process.env.CORK_DIR = dir; // paths.ts reads it at import time
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("cork session create", () => {
  async function created(opts: Record<string, unknown>) {
    vi.resetModules();
    const { sessionCreate } = await import("../src/commands/session.js");
    vi.spyOn(console, "log").mockImplementation(() => undefined as never);
    sessionCreate({ channel: "lark", chat: "oc_z", ...opts } as never);
    const files = fs.readdirSync(path.join(dir, "spool"));
    expect(files).toHaveLength(1);
    return JSON.parse(fs.readFileSync(path.join(dir, "spool", files[0]), "utf8"));
  }

  it("leaves every setting to the daemon when none is given", async () => {
    expect(await created({})).toEqual({
      cmd: "create_session",
      args: { channel: "lark", chatId: "oc_z" },
    });
  });

  it("passes settings on under their session.json names", async () => {
    expect(
      await created({ chatName: "Review", ownerNotices: false, mentionRequired: false })
    ).toEqual({
      cmd: "create_session",
      args: {
        channel: "lark",
        chatId: "oc_z",
        chatName: "Review",
        ownerNotices: false,
        mentionRequired: false,
      },
    });
  });

  it("passes nothing it does not know", async () => {
    const body = await created({ sessionId: "x", chatName: "R" });
    expect(body.args).toEqual({ channel: "lark", chatId: "oc_z", chatName: "R" });
  });

  it("takes exactly true or false for a boolean", async () => {
    const { parseBool } = await import("../src/commands/session.js");
    expect(parseBool("ownerNotices", "false")).toBe(false);
    expect(parseBool("ownerNotices", "true")).toBe(true);
    expect(() => parseBool("ownerNotices", "no")).toThrow(/true or false/);
  });
});

describe("cork send", () => {
  it("enqueues a send_message command with chat, text and mentions", async () => {
    vi.resetModules();
    const { sendCommand } = await import("../src/commands/send.js");
    vi.spyOn(console, "log").mockImplementation(() => undefined as never);

    sendCommand({ channel: "lark", chat: "oc_g", text: "@owner hi", at: ["ou_1"] });

    const files = fs.readdirSync(path.join(dir, "spool"));
    expect(files).toHaveLength(1);
    const body = JSON.parse(
      fs.readFileSync(path.join(dir, "spool", files[0]), "utf8")
    );
    expect(body).toEqual({
      cmd: "send_message",
      args: { channel: "lark", chatId: "oc_g", text: "@owner hi", at: ["ou_1"] },
    });
  });

  it("enqueues a Slack message with attachments and no text", async () => {
    vi.resetModules();
    const { sendCommand } = await import("../src/commands/send.js");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const attachments = ["image.png", "demo.mp4", "report.pdf"].map((name) => path.join(dir, name));
    for (const file of attachments) fs.writeFileSync(file, "fixture");

    sendCommand({ channel: "slack", chat: "CDEV", files: attachments });

    const spool = path.join(dir, "spool");
    const [entry] = fs.readdirSync(spool);
    expect(JSON.parse(fs.readFileSync(path.join(spool, entry), "utf8"))).toEqual({
      cmd: "send_message",
      args: { channel: "slack", chatId: "CDEV", files: attachments },
    });
    expect(() => sendCommand({ channel: "slack", chat: "CDEV", files: [dir] })).toThrow(/regular file/);
    expect(() => sendCommand({ channel: "slack", chat: "CDEV" })).toThrow(/--text or --files/);
  });
});
