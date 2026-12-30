/**
 * Claude Code through the Agent SDK: the user's own `claude` binary in
 * streaming-input mode, so the conversation runs on their subscription login.
 */
import { claudeHistoryItems } from "./claude-history.js";
import {
  query,
  type CanUseTool,
  type PermissionMode as SdkPermissionMode,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import fs from "node:fs";
import { getLogger } from "../logger.js";
import { contextWindowFor, lastConversationAt, readLatestUsage, transcriptPath } from "../session/transcript.js";
import { InputQueue, PendingRequests, summarizeInput } from "./pending.js";
import { lastLine, TaskList, type BackgroundTasks, type TaskKind, type TaskOutput } from "./tasks.js";
import {
  AgentSession,
  type AgentBackend,
  type AgentCapabilities,
  type AgentRequest,
  type ConversationInfo,
  type EffortLevel,
  type JudgeAnswer,
  type JudgeCommand,
  type JudgeRequest,
  type ModelInfo,
  type PermissionMode,
  type PermissionModeInfo,
  type RequestAnswer,
  type StartOptions,
} from "./types.js";

const logger = getLogger("agent-claude");

/** Claude Code's task types, as told in its task events. */
const TASK_KINDS: Record<string, TaskKind> = {
  local_bash: "command",
  local_agent: "agent",
  remote_agent: "agent",
  local_workflow: "workflow",
};

interface TaskEvent {
  subtype: string;
  tasks?: Array<{ task_id: string; task_type: string; description: string; ambient?: boolean; start_time?: number }>;
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  summary?: string;
}

/** How long a status waits for the CLI to say its context window. */
const CONTEXT_WINDOW_WAIT_MS = 3_000;

/** The MCP server name: tools read as `mcp__cork-channel__reply`, as they always have. */
export const CORK_MCP_NAME = "cork-channel";

export interface ClaudeBackendConfig {
  /** Path to the `claude` executable. */
  /** The CLI, or how to find it when first needed (a lookup that may throw). */
  claudeBin: string | (() => string);
  /** Turn on Remote Control for every session. On unless set to false. */
  remoteControl?: boolean;
}

/** The SDK's `query()`; injectable so tests can drive a session without a CLI. */
export type QueryFn = typeof query;

export class ClaudeBackend implements AgentBackend {
  readonly kind = "claude" as const;

  constructor(
    private cfg: ClaudeBackendConfig,
    private queryFn: QueryFn = query
  ) {}

  async start(opts: StartOptions): Promise<AgentSession> {
    const session = new ClaudeSession(opts, this.queryFn, this.bin());
    session.run();
    if (this.cfg.remoteControl !== false) {
      session.enableRemote(opts.name || opts.key).catch((err) =>
        logger.warn("remote control not enabled", { key: opts.key, err: String(err) })
      );
    }
    return session;
  }

  canResume(id: string, workspace: string): boolean {
    return fs.existsSync(transcriptPath(workspace, id));
  }

  private bin(): string {
    return typeof this.cfg.claudeBin === "function" ? this.cfg.claudeBin() : this.cfg.claudeBin;
  }

  async conversationInfo(id: string, workspace: string): Promise<ConversationInfo> {
    const at = lastConversationAt(workspace, id);
    const u = await readLatestUsage(workspace, id);
    return {
      transcript: transcriptPath(workspace, id),
      ...(at ? { lastActivityAt: at } : {}),
      ...(u
        ? {
            usage: {
              ...(u.model ? { model: u.model } : {}),
              contextTokens: u.inputTokens + u.cacheCreationTokens + u.cacheReadTokens,
              contextWindow: contextWindowFor(u.model),
            },
          }
        : {}),
    };
  }

  readonly permissionModes = CLAUDE_PERMISSION_MODES;
  readonly fullAccessMode = "bypassPermissions";
  historyItems = claudeHistoryItems;

  judgeCommand(req: JudgeRequest): JudgeCommand {
    return {
      bin: this.bin(),
      args: claudeJudgeArgs(req),
      answer: ({ stdout, stderr, code }) => readClaudeJudge(stdout, stderr, code),
      cleanup: () => {},
    };
  }

  async shutdown(): Promise<void> {}

  /** Options passed to `query()`; exported for tests. */
  static options(opts: StartOptions, claudeBin: string, canUseTool: CanUseTool) {
    return {
      pathToClaudeCodeExecutable: claudeBin,
      cwd: opts.workspace,
      env: opts.env,
      ...(opts.resume ? { resume: opts.resume } : { sessionId: opts.newId }),
      ...(opts.model ? { model: opts.model } : {}),
      permissionMode: opts.permissionMode as SdkPermissionMode,
      allowDangerouslySkipPermissions: true,
      // Cork's own tools never need the user's say-so.
      ...(opts.mcp ? { allowedTools: [`mcp__${CORK_MCP_NAME}__reply`, `mcp__${CORK_MCP_NAME}__cork`] } : {}),
      additionalDirectories: opts.addDirs,
      // The CLI's own prompt and every settings source, as an interactive
      // session would have: CLAUDE.md, skills, the user's settings.
      systemPrompt: { type: "preset" as const, preset: "claude_code" as const },
      settingSources: ["user" as const, "project" as const, "local" as const],
      ...(opts.mcp
        ? {
            mcpServers: {
              [CORK_MCP_NAME]: {
                type: "stdio" as const,
                command: opts.mcp.command,
                args: opts.mcp.args,
                ...(opts.mcp.env ? { env: opts.mcp.env } : {}),
              },
            },
          }
        : {}),
      // Echo each user message as the CLI takes it in (SDKUserMessageReplay):
      // the moment it is in the transcript, queued or not.
      extraArgs: { "replay-user-messages": null, ...(opts.settingsPath ? { settings: opts.settingsPath } : {}) },
      canUseTool,
    };
  }
}

/** Tokens the model saw on a request: the context size at that point. */
function contextOf(usage: Record<string, number> | undefined): number | undefined {
  if (!usage) return undefined;
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0)
  );
}

/** API errors that stop Claude until a person acts. */
const NEEDS_USER = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "verification_required",
  "billing_error",
  "cloud_credential_error",
]);

interface AskQuestion {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** The Agent SDK's permission modes, labelled as Claude's apps list them. */
export const CLAUDE_PERMISSION_MODES: PermissionModeInfo[] = [
  { mode: "auto", label: "Auto", hint: "Runs what it judges lower-risk, blocks the rest, rarely asks" },
  { mode: "default", label: "Manual", hint: "Asks before edits and most commands" },
  { mode: "acceptEdits", label: "Accept edits", hint: "Edits and deletes project files without asking" },
  { mode: "plan", label: "Plan", hint: "Explores and presents a plan before editing" },
  { mode: "bypassPermissions", label: "Bypass permissions", hint: "Runs everything without asking" },
];

export class ClaudeSession extends AgentSession {
  readonly kind = "claude" as const;
  readonly id: string;
  readonly capabilities: AgentCapabilities = {
    remote: true,
    effort: true,
    steer: false,
    permissionModes: CLAUDE_PERMISSION_MODES,
  };
  private permissionMode: PermissionMode;

  private input = new InputQueue<SDKUserMessage>();
  private q: Query;
  private pendingReq = new PendingRequests();
  private inTurn = false;
  /**
   * Whether turnStarted went out for the current turn. cork counts a turn
   * from its send (inTurn: busy, queue); the event waits for the CLI itself
   * to show it is working — the message taken in, or its first output.
   */
  private announced = false;
  private running = true;
  private interrupting = false;
  private lastContext: number | undefined;
  private lastModel: string | undefined;
  private effort: EffortLevel | undefined;
  private tasks = new TaskList(() => this.emit("tasksChanged"));
  /** Bytes a shell task had written when last asked. */
  private taskBytes = new Map<string, number>();
  /** Monitor calls: their tasks are otherwise told as plain shell commands. */
  private monitorCalls = new Set<string>();
  /** An API error the CLI reported in the current turn. */
  private turnError: { text: string; code?: string } | undefined;

  constructor(
    private opts: StartOptions,
    queryFn: QueryFn,
    claudeBin: string
  ) {
    super();
    const id = opts.resume ?? opts.newId;
    if (!id) throw new Error("a Claude session needs an id to start or resume");
    this.id = id;
    this.permissionMode = opts.permissionMode;
    this.q = queryFn({
      prompt: this.input,
      options: ClaudeBackend.options(opts, claudeBin, this.canUseTool),
    });
  }

  /** Read the SDK's message stream until the process ends. */
  run(): void {
    (async () => {
      try {
        for await (const m of this.q) this.handle(m);
      } catch (err) {
        this.emit("error", (err as Error).message ?? String(err), true);
      } finally {
        this.running = false;
        this.inTurn = false;
        this.announced = false;
        this.pendingReq.cancelAll();
        this.tasks.clear();
        this.emit("exited");
      }
    })();
  }

  private handle(m: SDKMessage): void {
    const msg = m as { type: string; subtype?: string; [k: string]: unknown };
    // A subagent's own messages: its activity is the parent's tool call.
    if ((msg as { parent_tool_use_id?: string | null }).parent_tool_use_id) return;

    if (msg.type === "user" && (msg as { isReplay?: boolean }).isReplay) {
      // The record of a command run on the session (a model switch): no turn follows.
      if (msg.local_command_run) return;
      this.announceTurn();
      this.emit("inputTaken");
      return;
    }
    if (msg.type === "system" && msg.subtype === "init") {
      if (typeof msg.model === "string") {
        this.lastModel = msg.model;
        this.emit("model", msg.model);
      }
      return;
    }
    if (msg.type === "system" && /^(task_|background_tasks_)/.test(msg.subtype ?? "")) {
      this.taskEvent(msg as unknown as TaskEvent);
      return;
    }
    if (msg.type === "system" && msg.subtype === "compact_boundary") {
      const meta = msg.compact_metadata as { pre_tokens?: number; post_tokens?: number } | undefined;
      this.emit("compacted", { preTokens: meta?.pre_tokens, postTokens: meta?.post_tokens });
      return;
    }
    if (msg.type === "assistant") {
      this.announceTurn();
      const message = msg.message as {
        model?: string;
        usage?: Record<string, number>;
        content?: Array<{ type: string; id?: string; text?: string; name?: string; input?: Record<string, unknown> }>;
      };
      const apiError = (msg as { error?: string }).error;
      if (apiError || message.model === "<synthetic>") {
        const text = (message.content ?? []).map((b) => b.text ?? "").join("\n").trim();
        if (apiError || /error/i.test(text)) this.turnError = { text: text || String(apiError), code: apiError };
        return;
      }
      if (message.model) {
        if (message.model !== this.lastModel) this.emit("model", message.model);
        this.lastModel = message.model;
      }
      const ctx = contextOf(message.usage);
      if (ctx) this.lastContext = ctx;
      for (const block of message.content ?? []) {
        if (block.type === "text" && block.text?.trim()) this.emit("text", block.text);
        else if (block.type === "tool_use" && block.name) {
          if (block.name === "Monitor" && block.id) this.monitorCalls.add(block.id);
          this.emit("toolUse", block.name, block.input ?? {});
        }
      }
      return;
    }
    if (msg.type === "system" && msg.subtype === "session_state_changed") {
      if (msg.state === "running") {
        this.inTurn = true;
        this.announceTurn();
      }
      return;
    }
    if (msg.type === "result") {
      // More sends are queued: another turn follows without a gap.
      if (typeof msg.queued_turn_count === "number" && msg.queued_turn_count > 0) return;
      this.inTurn = false;
      this.announced = false;
      const err = this.turnError;
      this.turnError = undefined;
      const interrupted = this.interrupting;
      this.interrupting = false;
      const failed = !interrupted && (msg.subtype !== "success" || msg.is_error === true || !!err);
      const errors = Array.isArray(msg.errors) ? (msg.errors as string[]).join("; ") : "";
      this.emit("turnCompleted", {
        contextTokens: this.lastContext,
        model: this.lastModel,
        outcome: interrupted ? "interrupted" : failed ? "failed" : "done",
        ...(failed ? { error: err?.text || errors || String(msg.subtype) } : {}),
        // Claude Code's wording for a stream cut short: "Connection closed
        // mid-response", "… went to sleep mid-response".
        ...(failed && err?.text.includes("mid-response") ? { cutOff: true } : {}),
        ...(failed && err?.code && NEEDS_USER.has(err.code) ? { needsUser: true } : {}),
      });
    }
  }

  private taskEvent(m: TaskEvent): void {
    switch (m.subtype) {
      case "background_tasks_changed": {
        const live = new Set<string>();
        for (const t of m.tasks ?? []) {
          if (t.ambient) continue;
          live.add(t.task_id);
          if (this.tasks.get(t.task_id)) continue;
          this.tasks.start({
            id: t.task_id,
            kind: TASK_KINDS[t.task_type] ?? "other",
            name: t.description,
            startedAt: t.start_time ?? Date.now(),
          });
        }
        for (const { id } of this.tasks.list()) {
          if (live.has(id)) continue;
          this.tasks.end(id);
          this.taskBytes.delete(id);
        }
        break;
      }
      case "task_started":
        if (m.tool_use_id && this.monitorCalls.delete(m.tool_use_id)) this.tasks.update(m.task_id!, { kind: "monitor" });
        break;
      case "task_progress":
        this.tasks.update(m.task_id!, { note: m.summary || m.description, lastOutputAt: Date.now() });
        break;
    }
  }

  backgroundTasks(): BackgroundTasks {
    return this.tasks.snapshot();
  }

  async taskOutput(id: string): Promise<TaskOutput | null> {
    const r = await this.readTask(id);
    return r ? { output: r.output, truncated: r.truncated } : null;
  }

  /** Shell output is only told when asked for: a size that grew is new output. */
  async refreshTasks(): Promise<void> {
    await Promise.all(
      this.tasks.list().map(async ({ id, kind }) => {
        if (kind !== "command" && kind !== "monitor") return;
        const r = await this.readTask(id);
        if (!r) return;
        const before = this.taskBytes.get(id);
        if (before === r.total_bytes) return;
        this.taskBytes.set(id, r.total_bytes);
        const note = lastLine(r.output);
        // On the first look the output may be old: its time is not known.
        this.tasks.update(id, { ...(note ? { note } : {}), ...(before !== undefined ? { lastOutputAt: Date.now() } : {}) });
      })
    );
  }

  private async readTask(id: string): Promise<{ output: string; total_bytes: number; truncated: boolean } | null> {
    // Not among the SDK's own methods yet.
    const q = this.q as unknown as { request?: (r: unknown) => Promise<{ response?: unknown }> };
    if (typeof q.request !== "function") return null;
    try {
      const r = (await q.request({ subtype: "get_task_output", task_id: id })).response as
        | { output: string; total_bytes: number; truncated: boolean }
        | undefined;
      return typeof r?.output === "string" ? r : null;
    } catch {
      // A sub-agent or a workflow: it has no output of its own to read.
      return null;
    }
  }

  private canUseTool: CanUseTool = async (toolName, input, { suggestions, signal }) => {
    if (toolName === "AskUserQuestion") return this.ask(input, signal);

    const rules = (suggestions ?? [])
      .flatMap((s) => ("rules" in s ? s.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)) : []))
      .join(", ");
    const plan = toolName === "ExitPlanMode" && typeof input.plan === "string" ? input.plan : null;
    // Each option with what it does — the order is only ours.
    const options: Array<{ label: string; hint?: string; result: PermissionResult }> = [
      { label: plan ? "Approve" : "Allow", result: { behavior: "allow", updatedInput: input } },
      ...(suggestions?.length
        ? [{ label: "Allow always", ...(rules ? { hint: rules } : {}), result: { behavior: "allow" as const, updatedInput: input, updatedPermissions: suggestions } }]
        : []),
      { label: plan ? "Keep planning" : "Deny", result: { behavior: "deny", message: "The user denied this." } },
    ];
    const answer = await this.waitFor(
      {
        title: plan ? "Approve the plan?" : `Allow ${toolName}?`,
        detail: plan ?? summarizeInput(input, 1500),
        questions: [
          {
            // The title already asks it; renderers show a prompt equal to the title once.
            prompt: plan ? "Approve the plan?" : `Allow ${toolName}?`,
            options: options.map(({ label, hint }) => ({ label, ...(hint ? { hint } : {}) })),
            multiSelect: false,
            allowsText: false,
          },
        ],
      },
      signal
    );
    const a = "answers" in answer ? answer.answers[0] : undefined;
    const picked = a && "choices" in a ? options[a.choices[0]] : undefined;
    return picked?.result ?? { behavior: "deny", message: "The user dismissed the request." };
  };

  private async ask(input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    const questions = (Array.isArray(input.questions) ? input.questions : []) as AskQuestion[];
    const answer = await this.waitFor(
      {
        title: questions[0]?.header || "Claude has a question",
        detail: "",
        questions: questions.map((q) => ({
          prompt: q.question,
          options: (q.options ?? []).map((o) => ({ label: o.label, ...(o.description ? { hint: o.description } : {}) })),
          multiSelect: q.multiSelect === true,
          allowsText: true,
        })),
      },
      signal
    );
    if (!("answers" in answer)) return { behavior: "deny", message: "The user dismissed the question." };
    const answers: Record<string, string> = {};
    questions.forEach((q, i) => {
      const a = answer.answers[i];
      if (!a) return;
      answers[q.question] =
        "text" in a ? a.text : a.choices.map((c) => q.options?.[c]?.label).filter(Boolean).join(", ");
    });
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  /** Post a request and wait; a request the CLI withdraws resolves as cancelled. */
  private waitFor(request: Omit<AgentRequest, "id">, signal: AbortSignal): Promise<RequestAnswer> {
    let id = "";
    const p = this.pendingReq.add(request, (r) => {
      id = r.id;
      this.emit("request", r);
    });
    signal.addEventListener(
      "abort",
      () => {
        if (this.pendingReq.answer(id, { cancel: true })) this.emit("requestResolved", id);
      },
      { once: true }
    );
    return p;
  }

  async send(text: string): Promise<void> {
    if (!this.running) throw new Error("the Claude session has ended");
    // Busy from here for cork; turnStarted comes when the CLI takes it in.
    this.inTurn = true;
    this.input.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
  }

  private announceTurn(): void {
    if (this.announced) return;
    this.announced = true;
    this.inTurn = true;
    this.emit("turnStarted");
  }

  async interrupt(): Promise<void> {
    if (!this.inTurn) return;
    this.interrupting = true;
    await this.q.interrupt();
  }

  async listModels(): Promise<ModelInfo[]> {
    const models = (await this.q.supportedModels()) as Array<
      Awaited<ReturnType<Query["supportedModels"]>>[number] & { overflow?: boolean }
    >;
    // No message names the model until the first turn after a start or resume.
    const inUse = (await this.applied())?.model ?? this.lastModel;
    this.lastModel = inUse;
    const resolved = (m: (typeof models)[number]) => m.resolvedModel ?? m.value;
    // Claude Code lists older models of each series as "overflow", and an
    // alias ("default") next to the model it points at: list each model once,
    // under its last listed name.
    const hidden = models.map((m, i) => !!m.overflow || models.slice(i + 1).some((n) => !n.overflow && resolved(n) === resolved(m)));
    const runs = (m: (typeof models)[number]) => !!inUse && (m.value === inUse || resolved(m) === inUse);
    const currentAt = [models.findIndex((m, i) => !hidden[i] && runs(m)), models.findIndex(runs)].find((i) => i >= 0) ?? -1;
    return models.map((m, i) => ({
      id: m.value,
      label: m.displayName,
      ...(m.description ? { description: m.description } : {}),
      current: i === currentAt,
      ...(resolved(m) !== m.value ? { model: resolved(m) } : {}),
      ...(hidden[i] ? { hidden: true } : {}),
      ...(m.supportsEffort === false
        ? { efforts: [] }
        : m.supportedEffortLevels
          ? { efforts: [...m.supportedEffortLevels] }
          : {}),
    }));
  }

  async setModel(model: string): Promise<void> {
    await this.q.setModel(model);
    // In use from the next turn; the next reply names it in full.
    this.lastModel = model;
  }

  async setEffort(level: EffortLevel): Promise<void> {
    await this.q.applyFlagSettings({ effortLevel: level as "low" | "medium" | "high" | "xhigh" | "max" });
    this.effort = level;
  }

  async currentEffort(): Promise<EffortLevel | null> {
    const effort = (await this.applied())?.effort;
    return effort !== undefined ? effort : this.effort ?? null;
  }

  /** What the CLI says the next turn runs at; not in the SDK's types yet. */
  private async applied(): Promise<{ model?: string; effort?: string | null } | undefined> {
    const q = this.q as unknown as { getSettings?: () => Promise<{ applied?: { model?: string; effort?: string | null } }> };
    if (typeof q.getSettings !== "function") return undefined;
    try {
      return (await q.getSettings()).applied;
    } catch (err) {
      logger.debug("getSettings failed", { err: (err as Error).message });
      return undefined;
    }
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.q.setPermissionMode(mode as SdkPermissionMode);
    this.permissionMode = mode;
  }

  currentPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  async compact(): Promise<void> {
    await this.send("/compact");
  }

  answer(id: string, answer: RequestAnswer): boolean {
    return this.pendingReq.answer(id, answer);
  }

  pending(): AgentRequest[] {
    return this.pendingReq.list();
  }

  /**
   * `enableRemoteControl` is on the object `query()` returns but not in the
   * SDK's types (anthropics/claude-agent-sdk-typescript#460), so it is
   * feature-detected: an SDK without it reports null.
   */
  async enableRemote(name: string): Promise<string | null> {
    const fn = (this.q as unknown as {
      enableRemoteControl?: (on: boolean, name?: string) => Promise<{ session_url?: string }>;
    }).enableRemoteControl;
    if (typeof fn !== "function") return null;
    const r = await fn.call(this.q, true, name);
    return r?.session_url ?? null;
  }

  transcriptPath(): string | null {
    return transcriptPath(this.opts.workspace, this.id);
  }

  busy(): boolean {
    return this.inTurn;
  }

  currentModel(): string | null {
    return this.lastModel ?? null;
  }

  async contextWindow(): Promise<number | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      // "summary" answers locally, without the token-counting API.
      const usage = await Promise.race([
        this.q.getContextUsage({ detail: "summary" }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timed out")), CONTEXT_WINDOW_WAIT_MS);
        }),
      ]);
      return usage.maxTokens > 0 ? usage.maxTokens : null;
    } catch (err) {
      logger.debug("getContextUsage failed", { err: (err as Error).message });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  alive(): boolean {
    return this.running;
  }

  async close(): Promise<void> {
    this.pendingReq.cancelAll();
    this.input.close();
    try {
      this.q.close?.();
    } catch {
      // Already gone.
    }
  }
}

/** The tools a judge may use: look, never act. */
const JUDGE_ALLOWED_TOOLS = ["Read", "Grep", "Glob"];
const JUDGE_DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
];

/** The `claude -p` argument list for a judge, exported so a test can check it without a process. */
export function claudeJudgeArgs(req: JudgeRequest): string[] {
  return [
    "-p",
    "--model",
    req.model ?? "opus",
    "--permission-mode",
    "default",
    // The judge's instructions are its system prompt and nothing the worker
    // can write. `--setting-sources user` leaves out project and local
    // settings, and with them CLAUDE.md discovery in cwd and every --add-dir
    // (measured: a marker in <workspace>/CLAUDE.md was quoted back without it,
    // not with it) and any hooks a workspace .claude/settings.json might
    // define. `--strict-mcp-config` with no --mcp-config starts no MCP server
    // at all, including one a workspace .mcp.json would add.
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    "--allowedTools",
    ...JUDGE_ALLOWED_TOOLS,
    "--disallowedTools",
    ...JUDGE_DISALLOWED_TOOLS,
    ...req.readDirs.flatMap((d) => ["--add-dir", d]),
    "--system-prompt",
    req.systemPrompt,
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(req.schema),
    req.prompt,
  ];
}

/**
 * The answer in claude's `--output-format json` result. `structured_output`
 * is what `--json-schema` fills in; `result` is the plain-text fallback, which
 * may itself be JSON. Anything else is no answer, with the reason.
 */
export function readClaudeJudge(stdout: string, stderr: string, code: number | null): JudgeAnswer {
  if (code !== 0 && !stdout.trim()) return { error: `exited with code ${code}: ${firstChars(stderr, 300)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `output was not a JSON object: ${firstChars(stdout, 300)}` };
  }
  const outer = parsed as Record<string, unknown>;
  const meta = {
    ...(typeof outer.total_cost_usd === "number" ? { costUsd: outer.total_cost_usd } : {}),
    ...(typeof outer.session_id === "string" ? { sessionId: outer.session_id } : {}),
  };
  let body: unknown = outer.structured_output;
  if (body === undefined && typeof outer.result === "string") {
    try {
      body = JSON.parse(outer.result);
    } catch {
      body = undefined;
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      error:
        `returned no answer (${String(outer.subtype ?? "unknown")}): ` +
        firstChars(typeof outer.result === "string" ? outer.result : stdout, 300),
      ...meta,
    };
  }
  return { json: body as Record<string, unknown>, ...meta };
}

function firstChars(text: string, n: number): string {
  const chars = [...text.trim()];
  return chars.length <= n ? chars.join("") : `${chars.slice(0, n).join("")}…`;
}
