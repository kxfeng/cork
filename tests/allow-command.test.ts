import { describe, it, expect, vi, afterEach } from "vitest";
import { allowCommand } from "../src/commands/allow.js";

/**
 * `cork allow` / `cork disallow` hand the change to the daemon and print what
 * it did; nothing reaches the chat.
 */
function deps(answer: Record<string, unknown> | undefined) {
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  return {
    sent,
    deps: {
      records: () => [],
      enqueue: (cmd: string, args: Record<string, unknown>) => {
        sent.push({ cmd, args });
        return "id";
      },
      result: () => answer as never,
      sleep: async () => {},
      timeoutMs: 10,
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("cork allow", () => {
  it("asks the daemon to add, and prints what changed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { sent, deps: d } = deps({ ok: true, added: ["*"], removed: [], unchanged: ["ou_a"] });
    expect(await allowCommand("allow", { channel: "lark", chat: "oc_1", ids: ["*", "ou_a", "*"] }, d)).toBe(0);
    expect(sent[0].cmd).toBe("chat_allows");
    expect(sent[0].args).toMatchObject({ channel: "lark", chatId: "oc_1", add: ["*", "ou_a"] });
    expect(log.mock.calls[0][0]).toBe("allowed in oc_1: * · already allowed: ou_a");
  });

  it("asks the daemon to remove for disallow", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { sent, deps: d } = deps({ ok: true, added: [], removed: ["ou_a"], unchanged: [] });
    expect(await allowCommand("disallow", { channel: "lark", chat: "oc_1", ids: ["ou_a"] }, d)).toBe(0);
    expect(sent[0].args).toMatchObject({ remove: ["ou_a"] });
    expect(sent[0].args.add).toBeUndefined();
  });

  it("fails with the daemon's reason, or when it does not answer", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await allowCommand("allow", { channel: "lark", chat: "oc_x", ids: ["ou_a"] }, deps({ ok: false, error: "no record" }).deps)).toBe(1);
    expect(err.mock.calls[0][0]).toContain("no record");
    expect(await allowCommand("allow", { channel: "lark", chat: "oc_x", ids: ["ou_a"] }, deps(undefined).deps)).toBe(1);
    expect(err.mock.calls[1][0]).toContain("did not answer");
  });
});
