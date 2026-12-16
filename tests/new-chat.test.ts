import { describe, it, expect, afterAll, vi } from "vitest";

/**
 * `/new [claude|codex] <title>`: a new group for one task, with whoever asked
 * in it, greeted there, a warm session on the chosen agent, and one line with
 * a link back here.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-new-chat-${process.pid}`;
});

import fs from "node:fs";
import { fakeManager, FakeBackend, settle } from "./helpers/fake-agent.js";
import { handleCommand } from "../src/dispatcher/commands.js";
import { loadSession } from "../src/session/store.js";
import type { IncomingMessage } from "../src/channels/types.js";

afterAll(() => fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true }));

function channel(opts: { create?: boolean; fail?: string } = {}) {
  const sent: Array<{ chatId: string; text: string; at?: string[] }> = [];
  const created: Array<{ name: string; owner: string }> = [];
  let n = 0;
  const tag = Math.random().toString(36).slice(2, 8);
  return {
    id: (i: number) => `oc_${tag}_${i}`,
    sent,
    created,
    ch: {
      name: "lark",
      sendReply: async (chatId: string, text: string, o?: { atUserIds?: string[] }) => {
        sent.push({ chatId, text, at: o?.atUserIds });
        return { messageId: "m" };
      },
      ...(opts.create === false
        ? {}
        : {
            createChat: async (title: string, owner: string) => {
              if (opts.fail) throw new Error(opts.fail);
              created.push({ name: title, owner });
              const chatId = `oc_${tag}_${++n}`;
              return { chatId, chatName: `Cork · ${title}`, link: `[Cork · ${title}](https://x/${chatId})` };
            },
          }),
    } as never,
  };
}

function msg(text: string): IncomingMessage {
  return {
    channel: "lark",
    chatId: "oc_here",
    chatType: "p2p",
    messageId: `om_${Math.random()}`,
    senderId: "ou_owner",
    text,
    fromOwner: true,
  } as IncomingMessage;
}

describe("/new", () => {
  it("creates the group, greets the owner there, warms a session, and links it here", async () => {
    const { mgr, backend } = fakeManager();
    const c = channel();
    const res = await handleCommand(c.ch, msg("/new Fix the build"), mgr);
    await settle();
    expect(res.handled).toBe(true);
    expect(c.created).toEqual([{ name: "Fix the build", owner: "ou_owner" }]);
    expect(c.sent).toEqual([
      { chatId: c.id(1), text: "How can I help you today?", at: ["ou_owner"] },
      { chatId: "oc_here", text: `✅ Created [Cork · Fix the build](https://x/${c.id(1)}) · claude`, at: undefined },
    ]);
    const key = mgr.sessionKeyFor("lark", c.id(1))!;
    const meta = loadSession(key)!;
    expect(meta).toMatchObject({ agent: "claude", mentionRequired: false, ownerNotices: true, chatName: "Cork · Fix the build" });
    expect(backend.starts.map((s) => s.key)).toEqual([key]);
  });

  it("uses the configured default agent, or the one named first", async () => {
    const codex = new FakeBackend("codex");
    const { mgr } = fakeManager({ agent: { default: "codex" } }, new FakeBackend("claude"), codex);
    const c = channel();
    await handleCommand(c.ch, msg("/new a"), mgr);
    await handleCommand(c.ch, msg("/new claude b"), mgr);
    await handleCommand(c.ch, msg("/new Codex c"), mgr);
    const agents = [1, 2, 3].map((i) => loadSession(mgr.sessionKeyFor("lark", c.id(i))!)!.agent);
    expect(agents).toEqual(["codex", "claude", "codex"]);
  });

  it("asks for a title", async () => {
    const { mgr } = fakeManager();
    const c = channel();
    await handleCommand(c.ch, msg("/new codex"), mgr);
    expect(c.created).toEqual([]);
    expect(c.sent[0].text).toContain("/new [claude|codex] <title>");
  });

  it("says so where the channel cannot create a group, and when creating fails", async () => {
    const { mgr } = fakeManager();
    const none = channel({ create: false });
    await handleCommand(none.ch, msg("/new x"), mgr);
    expect(none.sent[0].text).toContain("not supported");
    const failing = channel({ fail: "the Slack app needs the bot scope groups:write" });
    await handleCommand(failing.ch, msg("/new x"), mgr);
    expect(failing.sent[0]).toMatchObject({ chatId: "oc_here" });
    expect(failing.sent[0].text).toContain("groups:write");
  });
});

describe("Slack channel names", () => {
  it("slugs a title, prefixes cork-, and hashes what has no usable letters or runs too long", async () => {
    const { slackChannelName } = await import("../src/channels/slack/index.js");
    expect(slackChannelName("Fix the Build!")).toBe("cork-fix-the-build");
    expect(slackChannelName("cork deploy")).toBe("cork-deploy");
    expect(slackChannelName("Café déjà vu")).toBe("cork-cafe-deja-vu");
    expect(slackChannelName("修复构建")).toMatch(/^cork-chat-[0-9a-f]{8}$/);
    const long = slackChannelName("x".repeat(100));
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).toMatch(/-[0-9a-f]{8}$/);
  });
});

describe("/new replaced by the owner's script", () => {
  it("runs ~/.cork/commands/new instead of creating a group", async () => {
    const dir = `${process.env.CORK_DIR}/commands`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${dir}/new`, '#!/bin/sh\necho "my own new: $1"\n', { mode: 0o755 });
    try {
      const { mgr } = fakeManager();
      const c = channel();
      await handleCommand(c.ch, msg("/new codex hello"), mgr);
      expect(c.created).toEqual([]);
      expect(c.sent.at(-1)!.text).toContain("my own new: codex hello");
    } finally {
      fs.rmSync(`${dir}/new`, { force: true });
    }
  });
});
