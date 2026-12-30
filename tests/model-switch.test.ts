import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * Changing a session's model: the agent lists what it offers, and
 * SessionManager.switchModel picks one by the number it was listed under, by
 * its id or label, or by a fragment that names exactly one.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-model-switch-${process.pid}`;
});

import fs from "node:fs";
import { fakeManager, settle, type FakeSession } from "./helpers/fake-agent.js";
import { shownModels } from "../src/agent/types.js";

const MODELS = [
  { id: "opus-5", label: "Opus", description: "Best for everyday", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { id: "fable-5.1", label: "Fable", efforts: ["low", "medium", "high", "max"] },
  { id: "sonnet-5", label: "Sonnet" },
  { id: "sonnet-5-1m", label: "Sonnet (1M context)" },
];

async function running() {
  const { mgr, backend } = fakeManager();
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  mgr.prepareSession({ channel: "lark", chatId: "oc_1" });
  await settle();
  const key = mgr.sessionKeyFor("lark", "oc_1")!;
  const agent = backend.sessionFor(key) as FakeSession;
  agent.models = MODELS;
  agent.model = "opus-5";
  return { mgr, key, agent, backend };
}

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("switching a session's model", () => {
  it("switches by the number the list showed", async () => {
    const { mgr, key, agent } = await running();
    expect(await mgr.switchModel(key, "2")).toEqual({ ok: true, model: "Fable", already: false });
    expect(agent.model).toBe("fable-5.1");
  });

  it("switches by exact id or label, whatever the case", async () => {
    const { mgr, key, agent } = await running();
    expect(await mgr.switchModel(key, "FABLE-5.1")).toMatchObject({ ok: true, model: "Fable" });
    expect(agent.model).toBe("fable-5.1");
    expect(await mgr.switchModel(key, "sonnet")).toMatchObject({ ok: true, model: "Sonnet" });
    expect(agent.model).toBe("sonnet-5");
  });

  it("prefers an exact label over a fragment that also matches others", async () => {
    // "sonnet" is a fragment of two models, and the whole label of one.
    const { mgr, key, agent } = await running();
    await mgr.switchModel(key, "Sonnet");
    expect(agent.model).toBe("sonnet-5");
  });

  it("takes a fragment that names exactly one model", async () => {
    const { mgr, key, agent } = await running();
    expect(await mgr.switchModel(key, "1m")).toMatchObject({ ok: true, model: "Sonnet (1M context)" });
    expect(agent.model).toBe("sonnet-5-1m");
  });

  it("hands the list back instead of guessing when a fragment matches several", async () => {
    const { mgr, key, agent } = await running();
    const r = await mgr.switchModel(key, "sonn");
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("more than one") });
    expect(r.ok ? [] : r.models?.map((m) => m.id)).toEqual(MODELS.map((m) => m.id));
    expect(agent.model).toBe("opus-5");
  });

  it("refuses an unknown name or number, with the list", async () => {
    const { mgr, key, agent } = await running();
    for (const bad of ["gpt-9", "9", "0"]) {
      const r = await mgr.switchModel(key, bad);
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining("no model") });
      expect(r.ok ? undefined : r.models).toHaveLength(MODELS.length);
    }
    expect(agent.model).toBe("opus-5");
  });

  it("changes nothing when the session is already on that model", async () => {
    const { mgr, key, agent } = await running();
    const set = vi.spyOn(agent, "setModel");
    expect(await mgr.switchModel(key, "opus")).toEqual({ ok: true, model: "Opus", already: true });
    expect(set).not.toHaveBeenCalled();
  });

  it("says why when the agent refuses the switch", async () => {
    const { mgr, key, agent } = await running();
    vi.spyOn(agent, "setModel").mockRejectedValue(new Error("not on this plan"));
    expect(await mgr.switchModel(key, "fable")).toEqual({ ok: false, reason: "not on this plan" });
  });

  it("refuses a session that does not exist", async () => {
    const { mgr } = fakeManager();
    expect(await mgr.switchModel("nope", "1")).toEqual({ ok: false, reason: "the session could not be started" });
  });
});

describe("listing the models a session can reach", () => {
  it("lists what the agent offers, marking the current one", async () => {
    const { mgr, key } = await running();
    const r = await mgr.listModels(key);
    expect(r.ok && r.models.map((m) => [m.id, !!m.current])).toEqual([
      ["opus-5", true],
      ["fable-5.1", false],
      ["sonnet-5", false],
      ["sonnet-5-1m", false],
    ]);
    expect(mgr.currentModel(key)).toBe("opus-5");
  });

  it("adds the model in use when the agent does not list it", async () => {
    const { mgr, key, agent } = await running();
    agent.model = "claude-opus-9-1";
    const r = await mgr.listModels(key);
    expect(r.ok && r.models.at(-1)).toEqual({ id: "claude-opus-9-1", label: "Opus 9.1", current: true });
    expect(await mgr.switchModel(key, "opus 9.1")).toEqual({ ok: true, model: "Opus 9.1", already: true });
    // Gone again once the session is on a listed one.
    await mgr.switchModel(key, "opus-5");
    const after = await mgr.listModels(key);
    expect(after.ok && after.models.map((m) => m.id)).toEqual(MODELS.map((m) => m.id));
  });

  it("reports the running agent's own context window, else the record's", async () => {
    const { mgr, key, agent, backend } = await running();
    vi.spyOn(backend, "conversationInfo").mockResolvedValue({ usage: { model: "m", contextTokens: 10, contextWindow: 1_000_000 } });
    const meta = mgr.getSessionByKey(key)!.meta;
    agent.window = 922_000;
    expect((await mgr.conversationInfo(key, meta)).usage).toMatchObject({ contextTokens: 10, contextWindow: 922_000 });
    agent.window = null;
    expect((await mgr.conversationInfo(key, meta)).usage?.contextWindow).toBe(1_000_000);
    mgr.stopSessionByKey(key);
    agent.window = 922_000;
    expect((await mgr.conversationInfo(key, meta)).usage?.contextWindow).toBe(1_000_000);
  });

  it("shows the newest of each series, plus the one in use", async () => {
    const { mgr, key, agent } = await running();
    const ids = ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-10", "claude-sonnet-5-9", "claude-sonnet-4-20250514", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"];
    vi.spyOn(agent, "listModels").mockImplementation(async () =>
      ids.map((id) => ({ id, label: id, current: id === agent.model }))
    );
    const shown = async () => {
      const r = await mgr.listModels(key);
      return r.ok ? shownModels(r.models).map((m) => m.id) : [];
    };
    const newest = ["claude-opus-5-6", "claude-sonnet-5-10", "gpt-6.2-sol", "gpt-6-luna"];
    agent.model = "claude-opus-5-6";
    expect(await shown()).toEqual(newest);
    // An older one is off the list, not out of reach, and shows while in use.
    expect(await mgr.switchModel(key, "claude-opus-5-5")).toMatchObject({ ok: true });
    expect(await shown()).toEqual(["claude-opus-5-6", "claude-opus-5-5", ...newest.slice(1)]);
  });

  it("says why when the agent cannot list them", async () => {
    const { mgr, key, agent } = await running();
    vi.spyOn(agent, "listModels").mockRejectedValue(new Error("offline"));
    expect(await mgr.listModels(key)).toEqual({ ok: false, reason: "offline" });
  });

  it("knows no model for a session that does not exist", async () => {
    const { mgr } = fakeManager();
    expect(await mgr.listModels("nope")).toEqual({ ok: false, reason: "the session could not be started" });
    expect(mgr.currentModel("nope")).toBeNull();
  });
});

describe("/model", () => {
  async function command(text: string) {
    const { mgr, key, agent } = await running();
    const { handleCommand } = await import("../src/dispatcher/commands.js");
    const replies: string[] = [];
    const channel = { sendReply: async (_c: string, t: string) => void replies.push(t) } as never;
    await handleCommand(
      channel,
      { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om", senderId: "ou", text } as never,
      mgr
    );
    return { replies, agent, key };
  }

  it("lists the models, the current one ticked", async () => {
    const { replies } = await command("/model");
    expect(replies[0]).toContain("On Opus");
    expect(replies[0]).toContain("```\n 1. ✔ Opus — Best for everyday");
    expect(replies[0]).toContain(" 2.   Fable\n");
  });

  it("switches and says so", async () => {
    const { replies, agent } = await command("/model 2");
    expect(replies).toEqual(["🧠 Switched to Fable"]);
    expect(agent.model).toBe("fable-5.1");
  });

  it("switches the model and the effort together", async () => {
    const { replies, agent } = await command("/model 2 max");
    expect(replies).toEqual(["🧠 Switched to Fable\n⚡ Effort: max"]);
    expect(agent.model).toBe("fable-5.1");
    expect(agent.effort).toBe("max");
  });

  it("sets the effort alone", async () => {
    const { replies, agent } = await command("/model Medium");
    expect(replies).toEqual(["⚡ Effort: medium"]);
    expect(agent.model).toBe("opus-5");
    expect(agent.effort).toBe("medium");
  });

  it("refuses an effort the model does not take", async () => {
    const { replies, agent } = await command("/model max");
    expect(replies).toEqual(["⚠️ Effort not set — Opus takes low, medium, high"]);
    expect(agent.effort).toBeNull();
  });

  it("passes the effort through when the model lists no levels", async () => {
    const { replies } = await command("/model 3 high");
    expect(replies).toEqual(["🧠 Switched to Sonnet\n⚡ Effort: high"]);
  });

  it("shows the list with a refusal", async () => {
    const { replies } = await command("/model sonn");
    expect(replies[0]).toMatch(/^⚠️ Model not switched — "sonn" matches more than one model/);
    expect(replies[0]).toContain(" 4.   Sonnet (1M context)");
  });
});

describe("models kept off the list", () => {
  async function withHidden() {
    const r = await running();
    r.agent.models = [
      { id: "default", label: "Default", model: "opus-5", hidden: true },
      { id: "opus", label: "Opus 5", model: "opus-5" },
      { id: "fable", label: "Fable 5" },
      { id: "opus-4", label: "Opus 4", hidden: true },
    ];
    r.agent.model = "opus";
    return r;
  }

  it("numbers only the listed models, and still switches to a hidden one by id", async () => {
    const { mgr, key, agent } = await withHidden();
    expect(await mgr.switchModel(key, "2")).toMatchObject({ ok: true, model: "Fable 5" });
    expect(await mgr.switchModel(key, "opus-4")).toMatchObject({ ok: true, model: "Opus 4" });
    expect(agent.model).toBe("opus-4");
    const r = (await mgr.switchModel(key, "9")) as any;
    expect(r.models.map((m: any) => m.id)).toEqual(["opus", "fable", "opus-4"]);
  });
});

describe("/model on a stopped session", () => {
  it("starts it to ask the agent, then lists and switches", async () => {
    const { mgr, backend } = fakeManager();
    vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
    mgr.prepareSession({ channel: "lark", chatId: "oc_1" });
    await settle();
    const key = mgr.sessionKeyFor("lark", "oc_1")!;
    expect(await mgr.exitSession(key)).toBe("exited");
    expect(mgr.agentOf(key)).toBeUndefined();
    const list = await mgr.listModels(key);
    expect(list.ok).toBe(true);
    expect(backend.starts).toHaveLength(2);
    expect(mgr.agentOf(key)).toBeDefined();
  });
});

describe("/model on a channel with menus", () => {
  it("sends one form choosing the model and the effort, by id", async () => {
    const { mgr } = await running();
    const { handleCommand } = await import("../src/dispatcher/commands.js");
    const menus: any[] = [];
    const replies: string[] = [];
    const channel = {
      sendReply: async (_c: string, t: string) => void replies.push(t),
      sendMenu: async (_c: string, m: unknown) => (menus.push(m), "om_menu"),
    } as never;
    await handleCommand(
      channel,
      { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om", senderId: "ou", text: "/model" } as never,
      mgr
    );
    expect(replies).toEqual([]);
    expect(menus[0].title).toBe("🧠 Model");
    expect(menus[0].text).toBeUndefined();
    expect(menus[0].footer).toBeUndefined();
    const [model, effort] = menus[0].form.fields;
    expect(model).toMatchObject({ name: "model", initial: "opus-5" });
    expect(model.options[1]).toEqual({ label: "fable-5.1", value: "fable-5.1" });
    expect(effort).toMatchObject({ name: "effort", initial: "high" });
    expect(effort.options.map((o: any) => o.value)).toEqual(["low", "medium", "high", "max"]);
    expect(menus[0].form.command).toBe("/model {model} {effort}");
  });

  it("answers a choice made on a menu in the menu's place", async () => {
    const { mgr } = await running();
    const { handleCommand } = await import("../src/dispatcher/commands.js");
    const replies: string[] = [];
    const settled: string[][] = [];
    const channel = {
      sendReply: async (_c: string, t: string) => void replies.push(t),
      settleMenu: async (id: string, title: string, t: string) => void settled.push([id, title, t]),
    } as never;
    await handleCommand(
      channel,
      { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "card-om", senderId: "ou", text: "/model 2 max", menu: { messageId: "om_menu", title: "🧠 Model" } } as never,
      mgr
    );
    expect(settled).toEqual([["om_menu", "🧠 Model", "✅ Done"]]);
    expect(replies).toEqual([]);
  });

  it("puts only the outcome on a used menu, a failure with its reason", async () => {
    const { outcomeLine } = await import("../src/dispatcher/commands.js");
    expect(outcomeLine("🧠 Switched to Fable\n⚡ Effort: max")).toBe("✅ Done");
    expect(outcomeLine("🧠 Switched to Fable\n⚠️ Effort not set — Fable takes low")).toBe("❌ Effort not set — Fable takes low");
  });

  it("falls back to text when the menu cannot be sent", async () => {
    const { mgr } = await running();
    const { handleCommand } = await import("../src/dispatcher/commands.js");
    const replies: string[] = [];
    const channel = {
      sendReply: async (_c: string, t: string) => void replies.push(t),
      sendMenu: async () => {
        throw new Error("card refused");
      },
    } as never;
    await handleCommand(
      channel,
      { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om", senderId: "ou", text: "/model" } as never,
      mgr
    );
    expect(replies[0]).toContain(" 1. ✔ Opus");
  });
});

describe("live activity, for the web view", () => {
  it("says what the agent is doing, and announces each change", async () => {
    const { mgr, key, agent } = await running();
    const seen: string[] = [];
    mgr.on("activity", (k: string, kind: string) => k === key && seen.push(kind));
    expect(mgr.liveActivity(key)).toEqual({ state: "idle" });
    await agent.send("work"); // the fake starts a turn
    expect(mgr.liveActivity(key)).toEqual({ state: "busy" });
    agent.emit("inputTaken");
    agent.emit("text", "hello");
    agent.emit("turnCompleted", { outcome: "done" });
    expect(seen).toEqual(["state", "output", "output", "state"]);
    expect(mgr.liveActivity("nope")).toEqual({ state: "off" });
  });

  it("names the tool call a running turn is on, until its next text or the turn's end", async () => {
    const { mgr, key, agent } = await running();
    await agent.send("work");
    agent.emit("toolUse", "Bash", { command: "npm test" });
    expect(mgr.liveActivity(key)).toEqual({ state: "busy", doing: "Bash: npm test" });
    agent.emit("text", "done with that");
    expect(mgr.liveActivity(key)).toEqual({ state: "busy" });
    agent.emit("toolUse", "Bash", { command: "npx tsc", description: "Typecheck" });
    expect(mgr.liveActivity(key).doing).toBe("Typecheck");
    agent.emit("toolUse", "mcp__cork-channel__reply", { text: "a long reply" });
    expect(mgr.liveActivity(key).doing).toBe("reply");
    agent.emit("toolUse", "Read", { file_path: "/a/b.ts" });
    expect(mgr.liveActivity(key).doing).toBe("Read: /a/b.ts");
    // A script shows by its first line, as the folded call does.
    agent.emit("toolUse", "Bash", { command: "cd /w; python3 - <<'E'\nimport sys\nprint(1)\nE" });
    expect(mgr.liveActivity(key).doing).toBe("Bash: cd /w; python3 - <<'E'");
    agent.emit("turnCompleted", { outcome: "done" });
    expect(mgr.liveActivity(key).doing).toBeUndefined();
  });
});

describe("the web view's settings", () => {
  it("are the running session's models, effort and permission mode; none when it is not running", async () => {
    const { mgr, key, agent } = await running();
    agent.effort = "high";
    const st = await mgr.sessionSettings(key);
    expect(st).toMatchObject({ model: "opus-5", efforts: ["low", "medium", "high"], effort: "high", permissionMode: "default" });
    expect(st!.models.map((m) => m.id)).toEqual(["opus-5", "fable-5.1", "sonnet-5", "sonnet-5-1m"]);
    expect(await mgr.setPermissionMode(key, "plan")).toEqual({ ok: true });
    expect(agent.currentPermissionMode()).toBe("plan");
    expect(await mgr.sessionSettings("nope")).toBeNull();
  });
});
