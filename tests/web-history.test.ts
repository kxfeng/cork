import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readHistoryPage as readPage, rowItems as parseRow } from "../src/web/history.js";
import { claudeHistoryItems } from "../src/agent/claude-history.js";
import { codexHistoryItems } from "../src/agent/codex-history.js";
import type { HistoryItem } from "../src/agent/history.js";

const rowItems = (raw: string) => parseRow(raw, claudeHistoryItems);
const readHistoryPage = (file: string, opts?: Parameters<typeof readPage>[2]) => readPage(file, claudeHistoryItems, opts);

const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  timestamp: "2026-12-15T07:00:00.000Z",
  message: { role: "user", content },
  ...extra,
});
const assistant = (content: unknown[]) => ({
  type: "assistant",
  timestamp: "2026-12-15T07:00:01.000Z",
  message: { role: "assistant", content },
});
const channel = (sender: string, body: string) =>
  `<channel source="cork-channel" chatId="oc_1" chatName="Dev &amp; Ops" sender="${sender}" role="owner">\n${body}\n</channel>`;

describe("rowItems", () => {
  it("shows a message taken into a running turn, which Claude Code keeps as an attachment", () => {
    const row = (prompt: unknown) =>
      JSON.stringify({ type: "attachment", timestamp: "2026-12-15T07:00:02.000Z", attachment: { type: "queued_command", prompt } });
    expect(rowItems(row("用Working ...?"))).toEqual([{ kind: "user", text: "用Working ...?", ts: "2026-12-15T07:00:02.000Z" }]);
    expect(rowItems(row(channel("Ann", "mid-turn")))[0]).toMatchObject({ kind: "channel", text: "mid-turn" });
    expect(rowItems(JSON.stringify({ type: "attachment", attachment: { type: "skill_listing" } }))).toEqual([]);
  });

  it("reads a channel message out of its tag, with its source and, when given, who sent it", () => {
    expect(rowItems(JSON.stringify(user(channel("Ann", "hello **there**"), { isMeta: true })))).toEqual([
      {
        kind: "channel",
        text: "hello **there**",
        ts: "2026-12-15T07:00:00.000Z",
        source: "cork-channel",
        sender: "Ann",
        chat: "Dev & Ops",
      },
    ]);
  });

  it("shows a channel message without a sender as coming from the source alone", () => {
    const notice = `<channel source="cork-channel" chatId="oc_1" senderId="cork:restart">\ncork just restarted.\n</channel>`;
    expect(rowItems(JSON.stringify(user(notice, { isMeta: true })))).toEqual([
      { kind: "channel", text: "cork just restarted.", ts: "2026-12-15T07:00:00.000Z", source: "cork-channel" },
    ]);
  });

  it("keeps text typed in the pane, and drops other injected rows", () => {
    expect(rowItems(JSON.stringify(user("typed here")))).toMatchObject([{ kind: "user", text: "typed here" }]);
    expect(rowItems(JSON.stringify(user("<system-reminder>x</system-reminder>", { isMeta: true })))).toEqual([]);
    expect(rowItems(JSON.stringify(user("<local-command-stdout>ok</local-command-stdout>")))).toEqual([]);
  });

  it("shows a slash command as typed", () => {
    const row = user("<command-name>/compact</command-name>\n<command-args>keep it short</command-args>");
    expect(rowItems(JSON.stringify(row))).toMatchObject([{ kind: "user", text: "/compact keep it short" }]);
  });

  it("shows a model switch as a note, not as something typed", () => {
    const row = user("<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>opus</command-args>");
    expect(rowItems(JSON.stringify(row))).toEqual([{ kind: "note", text: "Model set to opus", ts: expect.anything() }]);
  });

  it("leaves out tool results and thinking", () => {
    expect(rowItems(JSON.stringify(user([{ type: "tool_result", tool_use_id: "t", content: "out" }])))).toEqual([]);
    expect(rowItems(JSON.stringify(assistant([{ type: "thinking", thinking: "" }])))).toEqual([]);
  });

  it("gives every tool call, the reply tool included, as its name and input", () => {
    const row = assistant([
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "a", name: "Bash", input: { command: "ls", timeout: 5 } },
      { type: "tool_use", id: "b", name: "mcp__cork-channel__reply", input: { text: "Done", files: ["/tmp/a.pdf"] } },
    ]);
    expect(rowItems(JSON.stringify(row))).toMatchObject([
      { kind: "assistant", text: "Looking." },
      { kind: "tool", name: "Bash", input: { command: "ls", timeout: "5" } },
      { kind: "tool", name: "mcp__cork-channel__reply", input: { text: "Done", files: '["/tmp/a.pdf"]' } },
    ]);
  });

  it("cuts a long tool input short", () => {
    const row = assistant([{ type: "tool_use", id: "a", name: "Write", input: { content: "x".repeat(10000) } }]);
    const [item] = rowItems(JSON.stringify(row)) as Array<{ input: Record<string, string> }>;
    expect(item.input.content.length).toBeLessThan(4100);
    expect(item.input.content).toContain("6000 more characters");
  });

  it("keeps Claude API errors in place with the first line visible and full details expandable", () => {
    const row = assistant([{ type: "text", text: "Subscription unavailable" }, { type: "text", text: "Check billing." }]);
    const raw = JSON.stringify({
      ...row, message: { ...row.message, model: "<synthetic>" },
      isApiErrorMessage: true, error: "oauth_org_not_allowed",
    });
    expect(rowItems(raw)).toEqual([{
      kind: "note", level: "error", ts: row.timestamp,
      text: "Claude API error: Subscription unavailable",
      detail: "Subscription unavailable\nCheck billing.\n\nError code: oauth_org_not_allowed",
    }]);
  });

  it("keeps long single-line errors expandable and avoids repeating short errors", () => {
    const error = (content: string) => rowItems(JSON.stringify({
      type: "assistant", isApiErrorMessage: true, message: { content },
    }));
    expect(error("Offline")).toEqual([{ kind: "note", level: "error", text: "Claude API error: Offline" }]);
    expect(error("x".repeat(250))[0]).toMatchObject({
      text: "Claude API error: " + "x".repeat(200) + "…", detail: "x".repeat(250),
    });
  });

  it("leaves out the rows Claude Code writes in the model's place", () => {
    const row = assistant([{ type: "text", text: "No response requested." }]);
    (row.message as Record<string, unknown>).model = "<synthetic>";
    expect(rowItems(JSON.stringify(row))).toEqual([]);
  });

  it("skips subagent rows and anything that is not JSON", () => {
    expect(rowItems(JSON.stringify({ ...assistant([{ type: "text", text: "x" }]), isSidechain: true }))).toEqual([]);
    expect(rowItems('{"type":"user","mess')).toEqual([]);
  });

  it("marks a compaction", () => {
    expect(rowItems(JSON.stringify({ type: "system", subtype: "compact_boundary" }))).toMatchObject([
      { kind: "note", text: "Conversation compacted" },
    ]);
  });
});

describe("readHistoryPage", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-history-"));
    file = path.join(dir, "t.jsonl");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** n messages, each followed by noise rows the view leaves out — one of them large. */
  function writeTranscript(n: number): void {
    const lines: string[] = [];
    for (let i = 0; i < n; i++) {
      lines.push(JSON.stringify(user(`m${i}`)));
      lines.push(JSON.stringify(user([{ type: "tool_result", tool_use_id: "t", content: "x".repeat(i % 3 === 0 ? 5000 : 10) }])));
      lines.push(JSON.stringify({ type: "queue-operation", content: "y" }));
    }
    fs.writeFileSync(file, lines.join("\n") + "\n");
  }

  const texts = (items: HistoryItem[]) => items.map((i) => i.text);

  it("answers with the newest messages, oldest first", () => {
    writeTranscript(10);
    const page = readHistoryPage(file, { limit: 3 });
    expect(texts(page.items)).toEqual(["m7", "m8", "m9"]);
    expect(page.done).toBe(false);
  });

  it("walks back page by page to the start, every message once, whatever the chunk size", () => {
    writeTranscript(50);
    for (const chunk of [7, 100, 4096, 1 << 20]) {
      const seen: string[] = [];
      let before: number | undefined;
      for (let guard = 0; guard < 100; guard++) {
        const page = readHistoryPage(file, { before, limit: 4, chunk });
        seen.unshift(...texts(page.items));
        if (page.done) break;
        expect(page.before).not.toBe(before);
        before = page.before;
      }
      expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => `m${i}`));
    }
  });

  it("returns a short page rather than scanning past its byte budget, and carries on from there", () => {
    writeTranscript(30);
    const first = readHistoryPage(file, { limit: 30, maxScan: 2000, chunk: 500 });
    expect(first.items.length).toBeLessThan(30);
    expect(first.done).toBe(false);
    const rest = readHistoryPage(file, { before: first.before, limit: 100 });
    expect([...texts(rest.items), ...texts(first.items)]).toEqual(Array.from({ length: 30 }, (_, i) => `m${i}`));
  });

  it("reads a missing transcript as an empty, finished history", () => {
    expect(readHistoryPage(path.join(dir, "none.jsonl"))).toEqual({ items: [], before: 0, done: true });
  });
});

describe("a Codex rollout's rows", () => {
  const item = (payload: object) => codexHistoryItems({ type: "response_item", timestamp: "t", payload });
  const msg = (role: string, text: string) => ({ type: "message", role, content: [{ type: "input_text", text }] });

  const user = (...blocks: [string, string?, string?][]) => ({
    type: "message", role: "user",
    content: blocks.map(([text]) => ({ type: "input_text", text })),
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: blocks.map(([, kind]) => kind),
      content_item_metadata: blocks.map(([, , type]) => ({ provenance: { type } })),
    },
  });

  it("shows verified input, replies, tool calls and compactions", () => {
    expect(item(user(["hello", "user.text", "user"]))).toEqual([{ kind: "user", text: "hello", ts: "t" }]);
    expect(item(user(['<channel source="cork-channel" sender="Ann">\nhi\n</channel>', "user.text", "user"]))).toMatchObject([
      { kind: "channel", text: "hi", sender: "Ann" },
    ]);
    expect(item(msg("assistant", "done"))).toEqual([{ kind: "assistant", text: "done", ts: "t" }]);
    expect(item({ type: "function_call", name: "shell", arguments: '{"command":"ls"}' })).toEqual([
      { kind: "tool", ts: "t", name: "shell", input: { command: "ls" } },
    ]);
    expect(codexHistoryItems({ type: "compacted" })).toMatchObject([{ kind: "note", text: "Conversation compacted" }]);
    expect(codexHistoryItems({ type: "turn_context", payload: { model: "gpt" } })).toEqual([]);
  });

  it("folds every other block, keeping adjacent user text and the original order", () => {
    const env = "<environment_context>cwd</environment_context>";
    expect(item(user(
      ["# AGENTS.md instructions", "agents_md.instructions", "agents_md"],
      [env, "environments.environment_context", "harness"],
      [env, "user.text", "user"], ["second", "user.text", "user"],
      ["injected", "user.text", "harness"],
      ["<channel source=\"test\">hi</channel>", "future.kind", "user"],
      ["last", "user.text", "user"],
    ))).toMatchObject([
      { kind: "note", text: "AGENTS.md instructions · agents_md.instructions", detail: "# AGENTS.md instructions" },
      { kind: "note", text: "environments.environment_context", detail: env },
      { kind: "user", text: env + "\nsecond" },
      { kind: "note", detail: "injected" },
      { kind: "note", detail: "<channel source=\"test\">hi</channel>" },
      { kind: "user", text: "last" },
    ]);
  });

  it("keeps unmarked and partially marked input expandable", () => {
    expect(item(msg("user", "old"))).toMatchObject([{ kind: "note", detail: "old" }]);
    expect(item(user(["a", "user.text"], ["b", undefined, "user"]))).toMatchObject([
      { kind: "note", detail: "a" }, { kind: "note", detail: "b" },
    ]);
  });

  it("give an image Codex drew as the agent showing its saved file", () => {
    const drawn = (status: string) => ({
      type: "event_msg",
      timestamp: "t",
      payload: { type: "item_completed", item: { type: "Extension", kind: "image_gen.generation", status, result: "iVBOR…", savedPath: "/c/img/a.png" } },
    });
    expect(codexHistoryItems(drawn("completed"))).toEqual([{ kind: "assistant", text: "![](/c/img/a.png)", ts: "t" }]);
    expect(codexHistoryItems(drawn("failed"))).toEqual([]);
    expect(codexHistoryItems({ type: "event_msg", payload: { type: "token_count" } })).toEqual([]);
  });

  it("are not read as Claude's, nor Claude's as Codex's", () => {
    expect(claudeHistoryItems({ type: "response_item", payload: msg("assistant", "x") })).toEqual([]);
    expect(codexHistoryItems({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } })).toEqual([]);
  });
});
