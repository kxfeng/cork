import { describe, it, expect } from "vitest";
import { ClaudeBackend } from "../src/agent/claude.js";

/**
 * Claude's model list as cork shows it: Claude Code's older models
 * ("overflow") and an alias next to the model it points at are kept off the
 * list, and the effort is what the CLI says the next turn runs at.
 */
const SUPPORTED = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5" },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", description: "Everyday", supportedEffortLevels: ["low", "high"] },
  { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2", description: "Hard" },
  { value: "claude-opus-4-8", resolvedModel: "claude-opus-4-8", displayName: "Opus 4.8", description: "Older", overflow: true },
  { value: "claude-haiku-4-5", displayName: "Haiku 4.5", description: "Old", overflow: true, supportsEffort: false },
];

async function session(settings?: () => Promise<unknown>, init = true) {
  const q = {
    async *[Symbol.asyncIterator]() {
      if (init) yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
      await new Promise(() => {});
    },
    supportedModels: async () => SUPPORTED,
    applyFlagSettings: async () => {},
    ...(settings ? { getSettings: settings } : {}),
  };
  const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, (() => q) as never);
  const s = await backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
  await new Promise((r) => setTimeout(r, 0));
  return s;
}

describe("Claude's model list", () => {
  it("hides overflow models and the alias, marks the listed entry current, and gives the model id", async () => {
    const models = await (await session()).listModels();
    expect(models.filter((m) => !m.hidden).map((m) => m.id)).toEqual(["opus", "fable"]);
    expect(models.find((m) => m.current)?.id).toBe("opus");
    expect(models[1]).toMatchObject({ model: "claude-opus-5-5", efforts: ["low", "high"] });
    expect(models[3]).toMatchObject({ id: "claude-opus-4-8", hidden: true });
    expect(models[3].model).toBeUndefined();
    expect(models[4].efforts).toEqual([]);
  });

  it("marks the current model before the first turn, when only the CLI's settings name it", async () => {
    const s = await session(async () => ({ applied: { model: "claude-fable-5-2" } }), false);
    expect((await s.listModels()).find((m) => m.current)?.id).toBe("fable");
    expect(s.currentModel()).toBe("claude-fable-5-2");
  });

  it("reads the effort from the CLI, falling back to the one cork set", async () => {
    expect(await (await session(async () => ({ applied: { effort: "medium" } }))).currentEffort()).toBe("medium");
    const old = await session();
    expect(await old.currentEffort()).toBeNull();
    await old.setEffort("high");
    expect(await old.currentEffort()).toBe("high");
  });
});

describe("the context window", () => {
  const withUsage = async (getContextUsage: unknown) => {
    const q = { async *[Symbol.asyncIterator]() { await new Promise(() => {}); }, getContextUsage };
    const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, (() => q) as never);
    return backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
  };

  it("is what the CLI says, or unknown when it cannot", async () => {
    expect(await (await withUsage(async () => ({ maxTokens: 922_000 }))).contextWindow()).toBe(922_000);
    expect(await (await withUsage(async () => { throw new Error("no"); })).contextWindow()).toBeNull();
    expect(await (await withUsage(undefined)).contextWindow()).toBeNull();
  });
});

describe("a message taken in", () => {
  it("is announced when the CLI echoes it (--replay-user-messages), and only then", async () => {
    const { ClaudeBackend } = await import("../src/agent/claude.js");
    const q = {
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
        yield { type: "user", isReplay: true, message: { role: "user", content: "hi" }, parent_tool_use_id: null };
        yield { type: "user", message: { role: "user", content: [{ type: "tool_result" }] }, parent_tool_use_id: null };
        await new Promise(() => {});
      },
    };
    let opts: any;
    const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, ((a: any) => ((opts = a.options), q)) as never);
    const s = await backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
    let taken = 0;
    s.on("inputTaken", () => taken++);
    await new Promise((r) => setTimeout(r, 10));
    expect(taken).toBe(1);
    expect(opts.extraArgs).toHaveProperty("replay-user-messages", null);
  });
});

describe("a turn's start", () => {
  it("is announced when the CLI takes the message in, not when cork sends it; cork counts it busy from the send", async () => {
    const { ClaudeBackend } = await import("../src/agent/claude.js");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const q = {
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
        await gate;
        yield { type: "user", isReplay: true, message: { role: "user", content: "hi" }, parent_tool_use_id: null };
        yield { type: "assistant", message: { content: [{ type: "text", text: "ok" }] }, parent_tool_use_id: null };
        await new Promise(() => {});
      },
    };
    const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, (() => q) as never);
    const s = await backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
    const seen: string[] = [];
    s.on("turnStarted", () => seen.push("turnStarted"));
    s.on("inputTaken", () => seen.push("inputTaken"));
    await s.send("hi");
    expect(s.busy()).toBe(true);
    expect(seen).toEqual([]);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual(["turnStarted", "inputTaken"]);
  });
});

describe("a model switch", () => {
  it("is the current model at once, and its echo from the CLI starts no turn", async () => {
    const q = {
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", model: "claude-opus-5-5" };
        // What the CLI replays after setModel (seen live).
        yield {
          type: "user",
          isReplay: true,
          local_command_run: { command: "model", args: "fable" },
          message: { role: "user", content: "<local-command-stdout>Set model to `fable`</local-command-stdout>" },
          parent_tool_use_id: null,
        };
        await new Promise(() => {});
      },
      supportedModels: async () => SUPPORTED,
      setModel: async () => {},
    };
    const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, (() => q) as never);
    const s = await backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
    const seen: string[] = [];
    s.on("turnStarted", () => seen.push("turnStarted"));
    s.on("inputTaken", () => seen.push("inputTaken"));
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([]);
    expect(s.busy()).toBe(false);
    await s.setModel("fable");
    expect((await s.listModels()).find((m) => m.current)?.id).toBe("fable");
  });
});
