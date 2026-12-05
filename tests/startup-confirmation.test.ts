import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../src/channels/types.js";
import type { UdsServer } from "../src/daemon/uds-server.js";

const execSync = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execSync,
}));

let root: string | undefined;
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

it("answers the bypass warning during startup and delivers messages after channel registration", async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cork-approval-test-"));
  vi.stubEnv("CORK_DIR", root);
  vi.resetModules();
  vi.useFakeTimers();
  execSync.mockReset();
  const { SessionManager } = await import("../src/session/manager.js");
  const manager = new SessionManager({
    defaultWorkspace: root,
    claude: { permissionMode: "bypassPermissions", extraArgs: [] },
    channels: {},
  });
  const approval = `${"─".repeat(100)}
  WARNING: Claude Code running in Bypass Permissions mode

  ❯ No, exit
    Yes, I accept
  Enter to confirm · Esc to cancel
`;
  let pane = approval;
  execSync.mockImplementation((command: string) => {
    if (command.includes("capture-pane")) return pane;
    if (command.includes("display-message")) return "100";
    if (command.endsWith("Down")) pane = approval.replace("❯ No, exit\n    Yes, I accept", "  No, exit\n  ❯ Yes, I accept");
    if (command.endsWith("Enter")) pane = "❯ Try asking a question";
    return "";
  });
  const sendToChannel = vi.fn().mockReturnValue(true);
  const uds = Object.assign(new EventEmitter(), { sendToChannel });
  manager.setUdsServer(uds as unknown as UdsServer);
  const error = vi.fn();
  manager.on("error", error);
  const message: IncomingMessage = {
    channel: "slack", chatId: "DOWNER", chatType: "p2p", messageId: "DOWNER:1234567890.000001",
    text: "hello", senderId: "UOWNER", fromOwner: true,
  };

  await manager.dispatch(message);
  const session = manager.getSession(message.channel, message.chatId)!;
  await vi.advanceTimersByTimeAsync(1100);
  expect(error).not.toHaveBeenCalled();
  expect(session.state).toBe("starting");
  expect(session.messageQueue).toHaveLength(1);
  const keyPresses = () => execSync.mock.calls.flatMap(([command]) => (
    command.includes("send-keys") ? [command.split(" ").at(-1)] : []
  ));
  expect(keyPresses()).toEqual(["Down", "Enter"]);
  expect(sendToChannel).not.toHaveBeenCalled();

  uds.emit("register", session.key);
  await vi.advanceTimersByTimeAsync(1500);
  expect(session.state).toBe("connected");
  expect(sendToChannel).toHaveBeenCalledExactlyOnceWith(session.key, expect.objectContaining({ content: "hello" }));
  pane = approval.replace("WARNING: Claude Code running in Bypass Permissions mode", "Approve this action?");
  await vi.advanceTimersByTimeAsync(1500);
  expect(keyPresses()).toEqual(["Down", "Enter"]);
  await manager.shutdown();
});
