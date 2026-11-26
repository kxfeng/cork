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

describe("chat_allows in the daemon", () => {
  function allowsDaemon(change: unknown) {
    const d = Object.create(CorkDaemon.prototype) as any;
    const updateChatAllows = vi.fn(() => change);
    const sendReply = vi.fn();
    d.router = { sessionManager: { updateChatAllows } };
    d.channels = [{ name: "lark", admitsEverywhere: (id: string) => id === "ou_owner", sendReply }];
    return { d, updateChatAllows, sendReply };
  }

  it("changes the chat's allows and answers with what changed, posting nothing", () => {
    written.length = 0;
    const change = { added: ["*"], removed: [], unchanged: [] };
    const { d, updateChatAllows, sendReply } = allowsDaemon(change);
    d.handleChatAllows({ channel: "lark", chatId: "oc_r", add: ["*"], resultId: "r" });
    expect(updateChatAllows).toHaveBeenCalledWith("lark", "oc_r", ["*"], [], expect.any(Function));
    expect(written[0].res).toEqual({ ok: true, ...change });
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("refuses a chat cork has no record of", () => {
    written.length = 0;
    const { d } = allowsDaemon(undefined);
    d.handleChatAllows({ channel: "lark", chatId: "oc_none", remove: ["ou_a"], resultId: "r" });
    expect(written[0].res.ok).toBe(false);
    expect(written[0].res.error).toContain("no record");
  });
});
