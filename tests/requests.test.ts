import { describe, it, expect, afterEach, vi } from "vitest";

/**
 * What an agent asks a person (a permission, a question) as chat text, and
 * `/pick` back into an answer. Cork never knows what an option means: it hands
 * back indexes and text, and the backend decides.
 */

vi.hoisted(() => {
  process.env.CORK_DIR = `${process.env.TMPDIR || "/tmp"}/cork-requests-${process.pid}`;
});

import fs from "node:fs";
import { formatRequest, parsePick, describeAnswer } from "../src/session/requests.js";
import { fakeManager, settle, type FakeSession } from "./helpers/fake-agent.js";
import { handleCommand } from "../src/dispatcher/commands.js";
import type { AgentRequest, RequestQuestion } from "../src/agent/types.js";

const q = (over: Partial<RequestQuestion> = {}): RequestQuestion => ({
  prompt: "Allow Bash?",
  options: [{ label: "Yes" }, { label: "Yes, and don't ask again", hint: "for this command" }, { label: "No" }],
  multiSelect: false,
  allowsText: false,
  ...over,
});

const req = (questions: RequestQuestion[], over: Partial<AgentRequest> = {}): AgentRequest => ({
  id: "r1",
  title: "Allow Bash?",
  detail: "rm -rf build/",
  questions,
  ...over,
});

const single = req([q()]);
const multi = req([q({ prompt: "Which files?", options: [{ label: "a.ts" }, { label: "b.ts" }, { label: "c.ts" }], multiSelect: true })], {
  title: "Pick files",
  detail: "",
});
const free = req([q({ prompt: "Name?", options: [], allowsText: true })], { title: "Name the branch", detail: "" });
const twoQuestions = req(
  [
    q({ prompt: "Language?", options: [{ label: "Go" }, { label: "Rust" }], allowsText: true }),
    q({ prompt: "Features?", options: [{ label: "CLI" }, { label: "Web" }, { label: "Tests" }], multiSelect: true }),
  ],
  { title: "A few questions", detail: "" }
);

describe("formatRequest", () => {
  it("puts the detail, the questions and the numbered options in one code block, under the title", () => {
    const text = formatRequest(single);
    expect(text).toBe(
      [
        "🔔 Allow Bash?",
        "```",
        "rm -rf build/",
        "",
        "  [1] Yes",
        "  [2] Yes, and don't ask again — for this command",
        "  [3] No",
        "```",
        "Answer with `/pick 1` · `/pick esc` to cancel",
      ].join("\n")
    );
  });

  it("does not repeat a lone question that only restates the title", () => {
    expect(formatRequest(single)).not.toContain("\nAllow Bash?");
    expect(formatRequest(req([q({ prompt: "Run it?" })]))).toContain("\nRun it?");
  });

  it("keeps a fence in the detail from closing its own", () => {
    const text = formatRequest(req([q()], { detail: "```bash\nls\n```" }));
    expect(text.match(/```/g)).toHaveLength(2);
  });

  it("clips a long detail", () => {
    const text = formatRequest(req([q()], { detail: "x".repeat(5000) }));
    expect(text.length).toBeLessThan(2000);
    expect(text).toContain("x…");
  });

  it("says when several options may be picked", () => {
    const text = formatRequest(multi);
    expect(text).toContain("(pick one or more)");
    expect(text).toContain("`/pick 1,2`");
  });

  it("asks for text when there is nothing to pick", () => {
    const text = formatRequest(free);
    expect(text).toContain("(type your answer)");
    expect(text).toContain("`/pick text …`");
  });

  it("numbers several questions and asks for one answer each", () => {
    const text = formatRequest(twoQuestions);
    expect(text).toContain("\n1. Language?");
    expect(text).toContain("\n2. Features?");
    expect(text).toContain("(or type your own answer)");
    expect(text).toContain("`/pick 1; 1,2` — one answer per question, in order, separated by `;`");
  });
});

describe("parsePick", () => {
  it("takes an option number", () => {
    expect(parsePick("2", single)).toEqual({ answers: [{ choices: [1] }] });
  });

  it("takes several numbers on a multi-select question, once each", () => {
    expect(parsePick("1,3", multi)).toEqual({ answers: [{ choices: [0, 2] }] });
    expect(parsePick("3 1 3", multi)).toEqual({ answers: [{ choices: [2, 0] }] });
  });

  it("refuses several numbers on a single-choice question", () => {
    expect(parsePick("1,2", single)).toEqual({ error: "pick only one option." });
  });

  it.each(["0", "4"])("refuses option %s, which is not on the list", (n) => {
    expect(parsePick(n, single)).toEqual({ error: `there is no option ${n}.` });
  });

  it.each(["esc", "ESC", "cancel"])("cancels on %s", (word) => {
    expect(parsePick(word, single)).toEqual({ cancel: true });
  });

  it("takes `text …` as a typed answer where text is allowed", () => {
    expect(parsePick("text feature/login", free)).toEqual({ answers: [{ text: "feature/login" }] });
  });

  it("refuses `text …` where only options will do", () => {
    expect(parsePick("text maybe", single)).toEqual({ error: "pick one of the options." });
  });

  it("takes anything that is not a number as text where text is allowed", () => {
    expect(parsePick("feature/login", free)).toEqual({ answers: [{ text: "feature/login" }] });
  });

  it("asks for a number where text is not allowed", () => {
    const r = parsePick("yes please", single);
    expect("error" in r && r.error).toMatch(/^answer with an option number\. Answer with `\/pick 1`/);
  });

  it("explains itself when given nothing", () => {
    expect(parsePick("  ", single)).toEqual({ error: "Answer with `/pick 1` · `/pick esc` to cancel" });
  });

  it("takes one answer per question, separated by `;`", () => {
    expect(parsePick("2; 1,3", twoQuestions)).toEqual({ answers: [{ choices: [1] }, { choices: [0, 2] }] });
    expect(parsePick("text Zig;3", twoQuestions)).toEqual({ answers: [{ text: "Zig" }, { choices: [2] }] });
  });

  it("refuses the wrong number of answers", () => {
    const r = parsePick("1", twoQuestions);
    expect("error" in r && r.error).toMatch(/^This needs 2 answers, one per question\./);
  });

  it("says which question an answer is wrong for", () => {
    expect(parsePick("1; 4", twoQuestions)).toEqual({ error: "Question 2: there is no option 4." });
  });

  it("keeps `;` inside the answer to a lone question", () => {
    expect(parsePick("a; b", free)).toEqual({ answers: [{ text: "a; b" }] });
  });
});

describe("describeAnswer", () => {
  it("names the options picked", () => {
    expect(describeAnswer(single, { answers: [{ choices: [0] }] })).toBe("✅ Allow Bash? → Yes");
    expect(describeAnswer(multi, { answers: [{ choices: [0, 2] }] })).toBe("✅ Pick files → a.ts, c.ts");
  });

  it("quotes typed text, clipped", () => {
    expect(describeAnswer(free, { answers: [{ text: "main" }] })).toBe('✅ Name the branch → "main"');
    expect(describeAnswer(free, { answers: [{ text: "y".repeat(100) }] })).toContain(`"${"y".repeat(80)}…"`);
  });

  it("joins the answers to several questions", () => {
    expect(describeAnswer(twoQuestions, { answers: [{ text: "Zig" }, { choices: [1, 2] }] })).toBe(
      '✅ A few questions → "Zig"; Web, Tests'
    );
  });

  it("says a cancel was a cancel", () => {
    expect(describeAnswer(single, { cancel: true })).toBe("Cancelled: Allow Bash?");
  });
});

// --- through the session manager and /pick -------------------------------------

async function running() {
  const { mgr, backend } = fakeManager();
  vi.spyOn(mgr, "panePath").mockReturnValue("/usr/bin");
  const events: Array<[string, string, unknown]> = [];
  mgr.on("request", (key: string, r: AgentRequest) => events.push(["request", key, r]));
  mgr.on("requestResolved", (key: string, id: string) => events.push(["requestResolved", key, id]));
  mgr.prepareSession({ channel: "lark", chatId: "oc_1" });
  await settle();
  const key = mgr.sessionKeyFor("lark", "oc_1")!;
  return { mgr, key, agent: backend.sessionFor(key) as FakeSession, events };
}

async function pick(mgr: Parameters<typeof handleCommand>[2], text: string) {
  const replies: Array<{ chatId: string; text: string; opts: unknown }> = [];
  const channel = {
    sendReply: async (chatId: string, t: string, opts?: unknown) => void replies.push({ chatId, text: t, opts }),
  } as never;
  const res = await handleCommand(
    channel,
    { channel: "lark", chatId: "oc_1", chatType: "group", messageId: "om_9", senderId: "ou", text } as never,
    mgr
  );
  expect(res.handled).toBe(true);
  return replies.map((r) => r.text);
}

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(process.env.CORK_DIR!, { recursive: true, force: true });
});

describe("a request from the agent", () => {
  it("is announced by the manager and waits until answered", async () => {
    const { mgr, key, agent, events } = await running();
    agent.ask(single);
    expect(events).toEqual([["request", key, single]]);
    expect(mgr.currentRequest(key)).toEqual(single);
    expect(mgr.pendingRequests(key)).toEqual([single]);
    expect(mgr.sessionActivity(key)).toBe("waiting");
  });

  it("is answered by /pick, which says what was picked", async () => {
    const { mgr, key, agent, events } = await running();
    agent.ask(single);
    expect(await pick(mgr, "/pick 3")).toEqual(["✅ Allow Bash? → No"]);
    expect(agent.answered("r1")).toEqual({ answers: [{ choices: [2] }] });
    expect(mgr.pendingRequests(key)).toEqual([]);
    expect(events.at(-1)).toEqual(["requestResolved", key, "r1"]);
    expect(mgr.sessionActivity(key)).toBe("free");
  });

  it("is cancelled by /pick esc", async () => {
    const { mgr, agent } = await running();
    agent.ask(single);
    expect(await pick(mgr, "/pick esc")).toEqual(["Cancelled: Allow Bash?"]);
    expect(agent.answered("r1")).toEqual({ cancel: true });
  });

  it("stays pending when /pick cannot be read as an answer", async () => {
    const { mgr, key, agent } = await running();
    agent.ask(single);
    expect(await pick(mgr, "/pick 7")).toEqual(["⚠️ Not answered — there is no option 7."]);
    expect(mgr.pendingRequests(key)).toEqual([single]);
  });

  it("is answered oldest first", async () => {
    const { mgr, key, agent } = await running();
    agent.ask(single);
    agent.ask({ ...free, id: "r2" });
    await pick(mgr, "/pick 1");
    expect(mgr.currentRequest(key)?.id).toBe("r2");
    expect(await pick(mgr, "/pick main")).toEqual(['✅ Name the branch → "main"']);
    expect(mgr.pendingRequests(key)).toEqual([]);
  });

  it("is not answered twice", async () => {
    const { mgr, key, agent } = await running();
    agent.ask(single);
    expect(mgr.answerRequest(key, "r1", { answers: [{ choices: [0] }] })).toBe(true);
    expect(mgr.answerRequest(key, "r1", { answers: [{ choices: [1] }] })).toBe(false);
    expect(agent.answered("r1")).toEqual({ answers: [{ choices: [0] }] });
  });

  it("has nothing for /pick to answer when the agent is not asking", async () => {
    const { mgr } = await running();
    expect(await pick(mgr, "/pick 1")).toEqual(["ℹ️ Nothing is waiting for an answer."]);
  });

  it("is no longer announced from an agent that has been replaced", async () => {
    const { mgr, key, agent, events } = await running();
    await mgr.exitSession(key);
    agent.ask(single);
    expect(events).toEqual([]);
    expect(mgr.pendingRequests(key)).toEqual([]);
  });
});
