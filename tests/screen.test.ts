import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { Channel, IncomingMessage } from "../src/channels/types.js";
import { slackCommandText } from "../src/channels/slack/message.js";
import { captureScreen, renderScreen } from "../src/session/screen.js";

let dir: string;
let label: string;
const msg: IncomingMessage = {
  channel: "lark", chatId: "oc_test", chatType: "group", senderId: "ou_owner",
  fromOwner: true, messageId: "om_screen", text: "@bot /screen", commandText: "/screen",
};

function tmux(...args: string[]): void {
  execFileSync("tmux", ["-L", label, ...args], { stdio: "pipe" });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-screen-test-"));
  label = `cork-screen-${randomUUID()}`;
  vi.stubEnv("CORK_DIR", dir);
  vi.stubEnv("CORK_TMUX_LABEL", label);
  vi.resetModules();
});

afterEach(() => {
  try { tmux("kill-server"); } catch { /* already stopped */ }
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(name: "lark" | "slack" = "lark", threadSessions?: boolean) {
  const { MessageRouter } = await import("../src/dispatcher/router.js");
  const router = new MessageRouter({ defaultWorkspace: dir, channels: { [name]: { threadSessions } } } as never);
  const dispatch = vi.spyOn(router.sessionManager, "dispatch").mockResolvedValue(undefined);
  const sendReply = vi.fn().mockResolvedValue({ messageId: "om_text" });
  const sendImage = vi.fn().mockResolvedValue({ messageId: "om_image" });
  const channel = { name, sendReply, sendImage } as unknown as Channel;
  return { router, dispatch, channel, sendReply, sendImage };
}

async function createPane(key: string) {
  tmux("-f", "/dev/null", "new-session", "-d", "-x", "40", "-y", "6", "-s", `cork_${key}`,
    "printf 'old scrollback line\\n\\n\\n\\n\\n\\n\\n\\n\\033[31mvisible\\033[0m 中文'; exec sleep 60");
  await vi.waitFor(async () => expect((await captureScreen(key))?.text).toContain("visible"));
}

it("captures only the visible rectangle of the exact session on Cork's socket", async () => {
  expect(await captureScreen("demo")).toBeUndefined();
  await createPane("demo-similar");
  expect(await captureScreen("demo")).toBeUndefined();
  const frame = await captureScreen("demo-similar");
  expect(frame).toMatchObject({ cols: 40, rows: 6 });
  expect(frame?.text).toContain("\x1b[31mvisible\x1b[39m 中文");
  expect(frame?.text).not.toContain("old scrollback line");
});

it("keeps physical row/column positions and ANSI backgrounds in the PNG", async () => {
  const png = await renderScreen({
    cols: 5, rows: 2,
    text: "\x1b[48;2;4;253;8mA界B \x1b[0m\n\x1b[44m     \x1b[0m\n",
  });
  const img = await loadImage(png);
  expect([img.width, img.height]).toEqual([66, 56]);
  const ctx = createCanvas(img.width, img.height).getContext("2d");
  ctx.drawImage(img, 0, 0);
  const pixel = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
  expect(pixel(37, 8)).toEqual([4, 253, 8, 255]); // second cell of the wide glyph
  expect(pixel(57, 8)).toEqual([4, 253, 8, 255]); // trailing colored space
  expect(pixel(57, 28)).toEqual([92, 92, 255, 255]); // last row, not scrolled off
});

describe("/screen", () => {
  it("screenshots the shared Slack pane and returns the result in the originating thread", async () => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup("slack");
    const root = "CDEV:1796440000.000001";
    const message: IncomingMessage = {
      ...msg, channel: "slack", chatId: "CDEV", senderId: "UOWNER",
      threadId: "1796440000.000001", threadRootId: root, messageId: "CDEV:1796440000.000002",
      text: "!screen", commandText: slackCommandText("!screen", new Set()),
    };
    await createPane(router.sessionManager.ensureSession({ ...message, threadId: undefined, threadRootId: undefined }).key);
    expect(await router.handleMessage(channel, message)).toEqual({ syncReplied: true });
    expect(sendImage).toHaveBeenCalledExactlyOnceWith("CDEV", expect.any(String), {
      replyToMessageId: root, replyInThread: true,
    });
    expect(fs.existsSync(sendImage.mock.calls[0][1])).toBe(false);
    expect(sendReply).not.toHaveBeenCalled();

    await router.handleMessage(channel, {
      ...message, text: "!screen --text", commandText: slackCommandText("!screen --text", new Set()),
    });
    expect(sendImage).toHaveBeenCalledOnce();
    expect(sendReply).toHaveBeenCalledExactlyOnceWith("CDEV", expect.stringContaining("visible 中文"), {
      replyToMessageId: root, replyInThread: true,
    });
    expect(sendReply.mock.calls[0][1]).not.toContain("\x1b");
    expect(dispatch).not.toHaveBeenCalled();
  }, 20_000);

  it.each([undefined, "omt_thread"])("sends a PNG only to its originating chat/thread (%s)", async (threadId) => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup("lark", true);
    const incoming = { ...msg, threadId };
    const session = router.sessionManager.ensureSession(incoming);
    await createPane(session.key);
    let tempPath = "";
    sendImage.mockImplementation(async (_chat, file) => {
      tempPath = file;
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(fs.readFileSync(file).subarray(1, 4).toString()).toBe("PNG");
      return { messageId: "om_image" };
    });

    expect(await router.handleMessage(channel, incoming)).toEqual({ syncReplied: true });
    expect(tempPath).not.toBe("");
    expect(sendImage).toHaveBeenCalledExactlyOnceWith(msg.chatId, tempPath,
      threadId ? { replyToMessageId: msg.messageId, replyInThread: true } : undefined);
    expect(fs.existsSync(path.dirname(tempPath))).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("does not use the group pane for a dedicated thread with no running pane", async () => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup("lark", true);
    await createPane(router.sessionManager.ensureSession(msg).key);
    await router.handleMessage(channel, { ...msg, threadId: "omt_thread" });
    expect(sendReply).toHaveBeenCalledExactlyOnceWith(msg.chatId, expect.stringContaining("No running pane"),
      { replyToMessageId: msg.messageId, replyInThread: true });
    expect(sendImage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("removes the temporary PNG after delivery fails and replies in-thread without the error details", async () => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup("lark", true);
    const incoming = { ...msg, threadId: "omt_thread" };
    const session = router.sessionManager.ensureSession(incoming);
    await createPane(session.key);
    sendImage.mockRejectedValue(new Error("private upload details"));
    await router.handleMessage(channel, incoming);
    const file = sendImage.mock.calls[0][1];
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    expect(sendReply).toHaveBeenCalledExactlyOnceWith(msg.chatId, "⚠️ Could not capture or send the terminal screenshot",
      { replyToMessageId: msg.messageId, replyInThread: true });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not let a guest, an unclassified sender or Telegram execute it", async () => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup();
    for (const incoming of [{ ...msg, fromOwner: false }, { ...msg, fromOwner: undefined },
      { ...msg, channel: "telegram" }]) {
      expect(await router.handleMessage(channel, incoming)).toEqual({ syncReplied: false });
    }
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(sendImage).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("leaves the command as text in a linked chat", async () => {
    const { router, dispatch, channel, sendImage, sendReply } = await setup();
    const target = router.sessionManager.ensureSession({ ...msg, chatId: "oc_target" });
    vi.spyOn(router.sessionManager, "linkOf").mockReturnValue(target.key);
    expect(await router.handleMessage(channel, msg)).toEqual({ syncReplied: false });
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(msg);
    expect(sendImage).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });
});
