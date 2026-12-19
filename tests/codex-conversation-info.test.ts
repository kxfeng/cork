import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CodexBackend, lastTokenCount } from "../src/agent/codex.js";

/**
 * Where a Codex thread's rollout is and when it last moved come from the
 * app-server (thread/read, which does not load the thread) — not from guessing
 * a path under ~/.codex.
 */
function backend(reply: (method: string, params: unknown) => unknown) {
  const b = new CodexBackend({ codexBin: "codex", useDaemon: false });
  const calls: Array<[string, unknown]> = [];
  (b as any).connection = async () => ({
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      return reply(method, params);
    },
  });
  return { b, calls };
}

describe("Codex conversationInfo", () => {
  it("reads the rollout path and last update from thread/read", async () => {
    const { b, calls } = backend(() => ({ thread: { path: "/x/rollout-1.jsonl", updatedAt: 1_700_000_000, model: "gpt-x" } }));
    expect(await b.conversationInfo("t1", "/ws")).toEqual({
      transcript: "/x/rollout-1.jsonl",
      lastActivityAt: 1_700_000_000_000,
      usage: { model: "gpt-x" },
    });
    expect(calls).toEqual([["thread/read", { threadId: "t1" }]]);
  });

  it("knows nothing when the app-server cannot say", async () => {
    const { b } = backend(() => {
      throw new Error("no such thread");
    });
    expect(await b.conversationInfo("t1", "/ws")).toEqual({});
  });
});

describe("the context usage a rollout recorded", () => {
  const row = (o: unknown) => JSON.stringify(o);
  const count = (total: number) =>
    row({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: total }, model_context_window: 258_400 } } });

  it("is the last token_count, read from the end past other rows and a partial chunk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-rollout-"));
    const file = path.join(dir, "r.jsonl");
    const filler = row({ type: "response_item", payload: { text: "x".repeat(300 * 1024) } });
    fs.writeFileSync(file, [count(10), count(19_527), filler, row({ type: "event_msg", payload: { type: "token_count", info: null } })].join("\n") + "\n");
    try {
      expect(lastTokenCount(file)).toEqual({ contextTokens: 19_527, contextWindow: 258_400 });
      expect(lastTokenCount(path.join(dir, "missing.jsonl"))).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a Codex session's effort", () => {
  const start = (effort: string | null) => {
    const calls: Array<[string, any]> = [];
    const { b } = backend((method, params) => {
      calls.push([method, params]);
      if (method === "thread/resume") return { thread: { id: "t1", path: null }, model: "gpt-x" };
      if (method === "thread/read") return { thread: { reasoningEffort: effort } };
      if (method === "turn/start") return { turn: { id: "turn1" } };
      return {};
    });
    return { calls, session: b.start({ key: "k", resume: "t1", workspace: "/ws", permissionMode: "default" } as never) };
  };

  it("is asked of the app-server, not kept by cork", async () => {
    const s = await start("high").session;
    expect(await s.currentEffort()).toBe("high");
    expect(await (await start(null).session).currentEffort()).toBeNull();
  });

  it("is sent with the next turn once set, and read back from the thread after that", async () => {
    const { calls, session } = start("medium");
    const s = await session;
    await s.setEffort("low");
    expect(await s.currentEffort()).toBe("low");
    await s.send("hi");
    expect(calls.find(([m]) => m === "turn/start")?.[1]).toMatchObject({ effort: "low" });
    // Sent once: the thread holds it now, so cork asks again.
    expect(await s.currentEffort()).toBe("medium");
  });
});

describe("a message taken in", () => {
  it("is announced when Codex starts the user message item", async () => {
    const { b } = backend((method) => (method === "thread/resume" ? { thread: { id: "t1", path: null } } : {}));
    const s = (await b.start({ key: "k", resume: "t1", workspace: "/ws", permissionMode: "default" } as never)) as any;
    let taken = 0;
    s.on("inputTaken", () => taken++);
    s.notification("item/started", { item: { type: "userMessage", id: "u1" } });
    expect(taken).toBe(1);
  });
});

describe("closing a Codex session", () => {
  const start = () => {
    const calls: string[] = [];
    const { b } = backend((method) => {
      calls.push(method);
      if (method === "thread/resume") return { thread: { id: "t1", path: null } };
      if (method === "turn/start") return { turn: { id: "turn1" } };
      return {};
    });
    return { calls, session: b.start({ key: "k", resume: "t1", workspace: "/ws", permissionMode: "default" } as never) };
  };

  it("interrupts a turn in progress before letting go of the thread, as quitting Codex does", async () => {
    const { calls, session } = start();
    const s = await session;
    await s.send("work");
    await s.close();
    expect(calls.slice(-2)).toEqual(["turn/interrupt", "thread/unsubscribe"]);
  });

  it("only lets go of an idle thread", async () => {
    const { calls, session } = start();
    await (await session).close();
    expect(calls).not.toContain("turn/interrupt");
    expect(calls.at(-1)).toBe("thread/unsubscribe");
  });
});
