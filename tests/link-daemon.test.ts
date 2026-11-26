import { describe, it, expect, vi } from "vitest";

/**
 * The daemon's side of `cork link`: a chat it has no record of could be a
 * direct message — the id does not say — so it asks the channel, and refuses
 * when the channel cannot tell rather than guessing.
 */

const written: Array<{ id: unknown; res: { ok: boolean; error?: string } }> = [];
vi.mock("../src/daemon/command-spool.js", async (orig) => ({
  ...(await orig<typeof import("../src/daemon/command-spool.js")>()),
  writeCommandResult: (id: unknown, res: { ok: boolean; error?: string }) => written.push({ id, res }),
}));
const { CorkDaemon } = await import("../src/daemon/daemon.js");

function daemon(chatType: (() => Promise<"p2p" | "group" | undefined>) | undefined, known = false) {
  const d = Object.create(CorkDaemon.prototype) as any;
  const link = vi.fn(() => ({ ok: true }));
  d.router = { sessionManager: { sessionKeyFor: () => (known ? "k" : undefined), link, setChatName: () => {} } };
  d.channels = [{ name: "lark", ...(chatType ? { chatType } : {}) }];
  d.fetchChatName = async () => "";
  return { d, link };
}

const args = { channel: "lark", chatId: "oc_x", to: "main", resultId: "r" };

describe("link_chat in the daemon", () => {
  it("links a chat the channel says is a group", async () => {
    written.length = 0;
    const { d, link } = daemon(async () => "group");
    await d.handleLink("link_chat", args);
    expect(link).toHaveBeenCalledWith("lark", "oc_x", "main", "group");
    expect(written[0].res).toEqual({ ok: true });
  });

  it("passes a direct message on as one, for the manager to refuse", async () => {
    const { d, link } = daemon(async () => "p2p");
    await d.handleLink("link_chat", args);
    expect(link).toHaveBeenCalledWith("lark", "oc_x", "main", "p2p");
  });

  it("refuses when the channel cannot tell", async () => {
    written.length = 0;
    const { d, link } = daemon(async () => undefined);
    await d.handleLink("link_chat", args);
    expect(link).not.toHaveBeenCalled();
    expect(written[0].res.ok).toBe(false);
    expect(written[0].res.error).toContain("could not tell");
  });

  it("does not ask about a chat it already has a record of", async () => {
    const ask = vi.fn(async () => undefined);
    const { d, link } = daemon(ask, true);
    await d.handleLink("link_chat", args);
    expect(ask).not.toHaveBeenCalled();
    expect(link).toHaveBeenCalled();
  });
});
