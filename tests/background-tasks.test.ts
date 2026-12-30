import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ClaudeBackend } from "../src/agent/claude.js";
import { CodexBackend, CodexSession } from "../src/agent/codex.js";
import { lastLine, TaskList } from "../src/agent/tasks.js";

/**
 * What runs beside the main turn, as the page is told it. The event shapes are
 * the ones Claude Code 2.1.358 and Codex 0.180.0 were seen to send.
 */
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const shown = (s: { backgroundTasks(): { tasks: Array<{ name: string; kind: string }> } }) =>
  s.backgroundTasks().tasks.map((t) => [t.name, t.kind]);

describe("the task list", () => {
  it("drops a task as it ends, and tells changes that come together once", () => {
    const changed = vi.fn();
    const list = new TaskList(changed);
    list.start({ id: "a", kind: "command", name: "make\nall" });
    list.update("a", { note: "1" });
    list.update("a", { note: "2" });
    vi.advanceTimersByTime(600);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(list.snapshot().tasks).toEqual([{ id: "a", kind: "command", name: "make", note: "2" }]);
    list.end("a");
    list.end("a");
    vi.advanceTimersByTime(600);
    expect(list.snapshot().tasks).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("takes the last line that says something, without colours", () => {
    expect(lastLine("one\n\x1b[32mtwo\x1b[0m\r\n\n")).toBe("two");
    expect(lastLine(" \n")).toBeUndefined();
  });
});

describe("Claude's background tasks", () => {
  async function session(request?: (r: { task_id: string }) => Promise<unknown>) {
    let push!: (m: unknown) => void;
    const queue: unknown[] = [];
    const q = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift();
          await new Promise<void>((r) => (push = (m) => (queue.push(m), r())));
        }
      },
      ...(request ? { request } : {}),
    };
    const backend = new ClaudeBackend({ claudeBin: "claude", remoteControl: false }, (() => q) as never);
    const s = await backend.start({ key: "k", newId: "id", workspace: "/tmp", permissionMode: "default" } as never);
    const flush = () => vi.advanceTimersByTimeAsync(0);
    await flush();
    return {
      s,
      say: async (m: Record<string, unknown>) => {
        push({ type: "system", ...m });
        await flush();
      },
    };
  }
  const task = (id: string, type: string, description: string, over = {}) => ({ task_id: id, task_type: type, description, start_time: 1, ...over });

  it("lists what runs, by kind, until it ends", async () => {
    const { s, say } = await session();
    await say({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu", name: "Monitor", input: {} }] } });
    await say({
      subtype: "background_tasks_changed",
      tasks: [task("b", "local_bash", "Build"), task("a", "local_agent", "Review"), task("m", "local_bash", "Watch"), task("x", "local_bash", "Own", { ambient: true })],
    });
    await say({ subtype: "task_started", task_id: "m", tool_use_id: "tu" });
    // One the turn waits on is not in the background.
    await say({ subtype: "task_started", task_id: "fg", description: "ls", is_backgrounded: false });
    expect(shown(s)).toEqual([["Build", "command"], ["Review", "agent"], ["Watch", "monitor"]]);
    await say({ subtype: "task_progress", task_id: "a", description: "Reading auth.ts" });
    expect(s.backgroundTasks().tasks[1].note).toBe("Reading auth.ts");
    await say({ subtype: "background_tasks_changed", tasks: [task("m", "local_bash", "Watch")] });
    expect(shown(s)).toEqual([["Watch", "monitor"]]);
  });

  it("asks for a command's output, and knows when it grew", async () => {
    let output = "one\n";
    const { s, say } = await session(async () => ({ response: { output, total_bytes: output.length, truncated: false } }));
    await say({ subtype: "background_tasks_changed", tasks: [task("b", "local_bash", "Build")] });
    await s.refreshTasks();
    expect(s.backgroundTasks().tasks[0]).toMatchObject({ note: "one" });
    expect(s.backgroundTasks().tasks[0].lastOutputAt).toBeUndefined();
    output += "two\n";
    await s.refreshTasks();
    expect(s.backgroundTasks().tasks[0]).toMatchObject({ note: "two", lastOutputAt: Date.now() });
    expect(await s.taskOutput("b")).toEqual({ output: "one\ntwo\n", truncated: false });
  });
});

describe("Codex's background tasks", () => {
  function session(runningIn: () => Promise<unknown> = async () => ({ commands: [], agents: [] })) {
    const b = new CodexBackend({ codexBin: "codex", useDaemon: false });
    b.runningIn = runningIn as never;
    const s = new CodexSession(b, { key: "k", workspace: "/tmp", permissionMode: "ask" } as never, "t1", null);
    const cmd = (method: string, over = {}) =>
      s.notification(method, { item: { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'npm test'", startedAtMs: 1, ...over } });
    return { s, cmd };
  }

  it("lists a command once it outlives the call or the turn", () => {
    const { s, cmd } = session();
    s.notification("turn/started", { turn: { id: "u1" } });
    cmd("item/started");
    s.notification("item/commandExecution/outputDelta", { itemId: "c1", delta: "ok 1\n" });
    expect(shown(s)).toEqual([]);
    s.notification("turn/completed", { turn: { id: "u1", status: "completed" } });
    expect(shown(s)).toEqual([["npm test", "command"]]);
    s.notification("item/commandExecution/outputDelta", { itemId: "c1", delta: "ok 2\n" });
    expect(s.backgroundTasks().tasks[0]).toMatchObject({ note: "ok 2", startedAt: 1 });
    cmd("item/completed", { status: "failed", exitCode: 1 });
    expect(shown(s)).toEqual([]);
  });

  it("does not list a command the turn waited for", () => {
    const { s, cmd } = session();
    cmd("item/started");
    cmd("item/completed", { status: "completed" });
    s.notification("item/started", { item: { type: "agentMessage", id: "m" } });
    expect(shown(s)).toEqual([]);
  });

  it("follows a sub-agent on its own thread", () => {
    const { s } = session();
    s.notification("item/started", { item: { type: "subAgentActivity", kind: "started", agentThreadId: "t2", agentPath: "/root/docs" } });
    expect(s.subAgentNotification("t9", "turn/started", {})).toBe(false);
    s.subAgentNotification("t2", "item/started", { item: { type: "commandExecution", id: "x", command: "/bin/bash -lc 'ls'" } });
    expect(s.backgroundTasks().tasks).toMatchObject([{ name: "docs", kind: "agent", note: "ls" }]);
    s.subAgentNotification("t2", "turn/completed", { turn: { status: "completed" } });
    expect(shown(s)).toEqual([]);
  });

  it("picks up what ran before cork joined, and says so when it cannot", async () => {
    const { s } = session(async () => ({ commands: [{ id: "c1", command: "/bin/bash -lc 'npm test'" }], agents: [{ threadId: "t2", path: "/root/docs" }] }));
    await s.findRunning();
    expect(shown(s)).toEqual([["npm test", "command"], ["docs", "agent"]]);
    expect(s.backgroundTasks().tasks[0].startedAt).toBeUndefined();
    s.disconnected();
    expect(s.backgroundTasks()).toEqual({ tasks: [], partial: true });

    const lost = session(async () => {
      throw new Error("not supported");
    }).s;
    await lost.findRunning();
    expect(lost.backgroundTasks().partial).toBe(true);
  });
});
