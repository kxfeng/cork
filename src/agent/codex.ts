/**
 * Codex through app-server. One connection serves every cork session, one
 * thread each — the managed Codex daemon by default (started when absent), so
 * sessions show in Codex's remote apps whenever the user has turned that on.
 */
import { codexHistoryItems } from "./codex-history.js";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLogger } from "../logger.js";
import { PendingRequests, summarizeInput } from "./pending.js";
import { RpcConnection, SocketRpc, StdioRpc } from "./rpc.js";
import { lastLine, TaskList, type BackgroundTasks, type TaskOutput } from "./tasks.js";
import {
  AgentSession,
  ConversationInUseError,
  type AgentBackend,
  type AgentCapabilities,
  type AgentRequest,
  type ConversationInfo,
  type EffortLevel,
  type JudgeCommand,
  type JudgeRequest,
  type ModelInfo,
  type PermissionMode,
  type PermissionModeInfo,
  type RequestAnswer,
  type StartOptions,
} from "./types.js";

const logger = getLogger("agent-codex");

/** How much of a command's output is kept to show, from its end. */
const TASK_OUTPUT_KEEP = 8_192;

/** A command without the shell Codex runs it in: `/bin/bash -lc 'make'` → `make`. */
function plainCommand(command: string): string {
  const m = /^\S*\/?(?:ba|z|da)?sh -l?c (['"]?)([\s\S]*)\1$/.exec(command.trim());
  return m ? m[2] : command;
}

/** A thread one app-server holds a writer lock on cannot be resumed by another. */
const isInUse = (err: Error) => err.message.includes("already has an active writer");
const IN_USE_MESSAGE = "this session may be occupied by another Codex app.";

export interface CodexBackendConfig {
  /** The CLI, or how to find it when first needed (a lookup that may throw). */
  codexBin: string | (() => string);
  /** Use the managed Codex daemon (default), or a private app-server child. */
  useDaemon?: boolean;
  /** CODEX_HOME, for finding the daemon's socket. */
  codexHome?: string;
}

const CLIENT_INFO = { name: "cork", title: "Cork", version: "1" };
const RECONNECT_MS = [1000, 2000, 5000, 10000, 30000];

/**
 * Codex's three modes, as its apps name them. The ids are cork's, after those
 * names: Codex itself has no one setting for this, only the three that
 * codexPolicy sets.
 */
export const CODEX_PERMISSION_MODES: PermissionModeInfo[] = [
  { mode: "askForApproval", label: "Ask for approval", hint: "Always ask to edit external files and use the internet" },
  { mode: "approveForMe", label: "Approve for me", hint: "Only ask for actions detected as potentially unsafe" },
  { mode: "fullAccess", label: "Full access", hint: "Unrestricted access to the internet and any file on your computer" },
];

/** A Codex mode as the app-server takes it: when to ask, who approves, and the sandbox. */
export function codexPolicy(mode: PermissionMode): { approvalPolicy: string; approvalsReviewer: string; sandbox: string } {
  if (mode === "fullAccess") return { approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" };
  return { approvalPolicy: "on-request", approvalsReviewer: mode === "approveForMe" ? "auto_review" : "user", sandbox: "workspace-write" };
}

function sandboxPolicy(sandbox: string): Record<string, unknown> {
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

/**
 * The thread's own settings: the cork MCP server, launched per thread with its
 * session in the arguments (a shared daemon gives every thread one
 * environment), its reply tool pre-approved. Overrides only — nothing is
 * written to the user's Codex config.
 */
export function threadConfig(opts: StartOptions): Record<string, unknown> {
  const mcp = opts.mcp;
  return {
    ...(mcp
      ? {
          "mcp_servers.cork-channel.command": mcp.command,
          "mcp_servers.cork-channel.args": mcp.args,
          ...(mcp.env ? { "mcp_servers.cork-channel.env": mcp.env } : {}),
          "mcp_servers.cork-channel.default_tools_approval_mode": "approve",
        }
      : {}),
    // Directories beyond the workspace the session may write (cork's own files).
    ...(opts.addDirs?.length ? { "sandbox_workspace_write.writable_roots": opts.addDirs } : {}),
  };
}

export class CodexBackend implements AgentBackend {
  readonly kind = "codex" as const;
  private rpc: RpcConnection | null = null;
  private connecting: Promise<RpcConnection> | null = null;
  private sessions = new Map<string, CodexSession>();
  private stopped = false;
  private retry = 0;

  constructor(private cfg: CodexBackendConfig) {}

  private bin(): string {
    return typeof this.cfg.codexBin === "function" ? this.cfg.codexBin() : this.cfg.codexBin;
  }

  private socketPath(): string {
    const home = this.cfg.codexHome ?? process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    return path.join(home, "app-server-control", "app-server-control.sock");
  }

  /** `codex app-server daemon start` — idempotent; reuses a running daemon. */
  private startDaemon(): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(this.bin(), ["app-server", "daemon", "start"], { timeout: 60_000 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`codex daemon did not start: ${(stderr || err.message).trim().slice(-300)}`));
        else {
          logger.info("codex daemon", { out: stdout.trim().slice(0, 300) });
          resolve();
        }
      });
    });
  }

  private async open(): Promise<RpcConnection> {
    let rpc: RpcConnection;
    if (this.cfg.useDaemon === false) {
      rpc = new StdioRpc(this.bin(), ["app-server"]);
    } else {
      const sock = this.socketPath();
      try {
        rpc = await SocketRpc.connect(fs.realpathSync(sock));
      } catch {
        await this.startDaemon();
        rpc = await SocketRpc.connect(fs.realpathSync(sock));
      }
    }
    await rpc.request("initialize", { clientInfo: CLIENT_INFO });
    rpc.notify("initialized");
    rpc.on("notification", (method, params) => this.route(method, params));
    rpc.on("request", (id, method, params) => this.routeRequest(id, method, params));
    rpc.on("close", (reason) => this.lost(rpc, reason));
    return rpc;
  }

  /** The connection, opened on first use. */
  connection(): Promise<RpcConnection> {
    if (this.rpc?.isOpen()) return Promise.resolve(this.rpc);
    if (!this.connecting) {
      this.connecting = this.open()
        .then((rpc) => {
          this.rpc = rpc;
          this.retry = 0;
          return rpc;
        })
        .finally(() => (this.connecting = null));
    }
    return this.connecting;
  }

  /** The connection dropped (a daemon restart or update): reconnect and resume every thread. */
  private lost(rpc: RpcConnection, reason: string): void {
    if (this.rpc !== rpc) return;
    this.rpc = null;
    if (this.stopped) return;
    logger.warn("codex connection lost", { reason, threads: this.sessions.size });
    for (const s of this.sessions.values()) s.disconnected();
    const delay = RECONNECT_MS[Math.min(this.retry++, RECONNECT_MS.length - 1)];
    setTimeout(() => {
      if (this.stopped) return;
      this.connection()
        .then(async () => {
          for (const s of this.sessions.values())
            await s.reattach().catch((e: Error) => s.fail(isInUse(e) ? `Failed to start Codex: ${IN_USE_MESSAGE}` : String(e)));
        })
        .catch(() => this.lost(rpc, "reconnect failed"));
    }, delay).unref?.();
  }

  private route(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return;
    const own = this.sessions.get(threadId);
    if (own) own.notification(method, params);
    // A sub-agent's thread belongs to the session that spawned it.
    else for (const s of this.sessions.values()) if (s.subAgentNotification(threadId, method, params)) break;
  }

  /**
   * What was already running in a thread cork just joined: the daemon keeps a
   * thread's commands and sub-agents going while cork is away, and tells only
   * what happens from here on. Asked over a connection of its own, because the
   * call needs Codex's experimental API, which changes what a connection is sent.
   */
  async runningIn(threadId: string): Promise<{ commands: Array<{ id: string; command: string }>; agents: Array<{ threadId: string; path: string }> }> {
    if (this.cfg.useDaemon === false) return { commands: [], agents: [] };
    const rpc = await SocketRpc.connect(fs.realpathSync(this.socketPath()));
    try {
      await rpc.request("initialize", { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } });
      rpc.notify("initialized");
      const terminals = (await rpc.request("thread/backgroundTerminals/list", { threadId })) as {
        data: Array<{ itemId: string; command: string }>;
      };
      const loaded = (await rpc.request("thread/loaded/list", {})) as { data: string[] };
      const agents: Array<{ threadId: string; path: string }> = [];
      for (const id of loaded.data) {
        if (id === threadId) continue;
        const { thread } = (await rpc.request("thread/read", { threadId: id })) as {
          thread: { status?: { type?: string }; source?: unknown };
        };
        const spawn = (thread.source as { subAgent?: { thread_spawn?: { parent_thread_id?: string; agent_path?: string | null } } } | undefined)
          ?.subAgent?.thread_spawn;
        if (spawn?.parent_thread_id === threadId && thread.status?.type === "active") agents.push({ threadId: id, path: spawn.agent_path ?? "" });
      }
      return { commands: terminals.data.map((t) => ({ id: t.itemId, command: t.command })), agents };
    } finally {
      rpc.close();
    }
  }

  private routeRequest(id: number | string, method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const s = threadId ? this.sessions.get(threadId) : undefined;
    if (!s) {
      this.rpc?.respondError(id, "no cork session for this thread");
      return;
    }
    s.serverRequest(id, method, params);
  }

  async start(opts: StartOptions): Promise<AgentSession> {
    const rpc = await this.connection();
    const policy = codexPolicy(opts.permissionMode);
    const common = {
      cwd: opts.workspace,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: policy.sandbox,
      config: threadConfig(opts),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.instructions ? { developerInstructions: opts.instructions } : {}),
    };
    const res = (opts.resume
      ? await rpc.request("thread/resume", { threadId: opts.resume, ...common }).catch((err: Error) => {
          throw isInUse(err) ? new ConversationInUseError(IN_USE_MESSAGE) : err;
        })
      : await rpc.request("thread/start", common)) as {
      thread: { id: string; path?: string | null };
      model?: string;
    };
    const session = new CodexSession(this, { ...opts, model: opts.model ?? res.model }, res.thread.id, res.thread.path ?? null);
    this.sessions.set(session.id, session);
    session.once("exited", () => this.sessions.delete(session.id));
    if (opts.resume) void session.findRunning();
    if (!opts.resume && opts.name) {
      rpc.request("thread/name/set", { threadId: session.id, name: opts.name }).catch(() => {});
    }
    return session;
  }

  /** From the app-server's thread/read, which does not load the thread. */
  async conversationInfo(id: string, _workspace: string): Promise<ConversationInfo> {
    try {
      const rpc = await this.connection();
      const res = (await rpc.request("thread/read", { threadId: id })) as {
        thread?: { path?: string | null; updatedAt?: number; model?: string | null };
      };
      const t = res.thread ?? {};
      const tokens = t.path ? lastTokenCount(t.path) : null;
      const model = this.sessions.get(id)?.currentModel() ?? t.model ?? undefined;
      return {
        ...(t.path ? { transcript: t.path } : {}),
        ...(typeof t.updatedAt === "number" ? { lastActivityAt: t.updatedAt * 1000 } : {}),
        ...(model || tokens ? { usage: { ...(model ? { model } : {}), ...(tokens ?? {}) } } : {}),
      };
    } catch (err) {
      logger.debug("thread/read failed", { id, err: (err as Error).message });
      return {};
    }
  }

  /**
   * `codex exec` in a read-only sandbox, nothing persisted, the workspace's
   * AGENTS.md left out; the answer constrained by a schema file and written to
   * an output file.
   */
  readonly permissionModes = CODEX_PERMISSION_MODES;
  readonly fullAccessMode = "fullAccess";
  historyItems = codexHistoryItems;

  judgeCommand(req: JudgeRequest): JudgeCommand {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cork-judge-"));
    const schemaFile = path.join(tmp, "schema.json");
    const outFile = path.join(tmp, "answer.json");
    // Codex requires a closed object schema.
    fs.writeFileSync(schemaFile, JSON.stringify({ ...req.schema, additionalProperties: false }));
    return {
      bin: this.bin(),
      args: codexJudgeArgs(req, schemaFile, outFile),
      answer: ({ stderr, code }) => {
        const out = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").trim() : "";
        if (!out) return { error: `exited with code ${code} and no answer: ${stderr.trim().slice(0, 300)}` };
        try {
          const json = JSON.parse(out) as unknown;
          if (json && typeof json === "object" && !Array.isArray(json)) return { json: json as Record<string, unknown> };
        } catch {
          // Reported below.
        }
        return { error: `answered with something other than a JSON object: ${out.slice(0, 300)}` };
      },
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  }

  /** A thread nobody spoke in may never have been written down. */
  canResume(_id: string, _workspace: string, used: boolean): boolean {
    return used;
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const s of this.sessions.values()) await s.close();
    this.rpc?.close();
    this.rpc = null;
  }
}

/** Codex failures that stop it until a person acts. */
const NEEDS_USER = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "unauthorized",
]);

/** The name of a CodexErrorInfo: a string, or the one key of an object. */
function errorKind(info: unknown): string {
  if (typeof info === "string") return info;
  if (info && typeof info === "object") return Object.keys(info)[0] ?? "";
  return "";
}

/** The text of a Codex user input. */
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];

interface CodexItem {
  type: string;
  id?: string;
  text?: string;
  command?: string;
  server?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
  changes?: Array<{ path?: string }>;
  startedAtMs?: number | null;
  kind?: string;
  agentThreadId?: string;
  agentPath?: string;
}

export class CodexSession extends AgentSession {
  readonly kind = "codex" as const;
  readonly capabilities: AgentCapabilities = {
    remote: false,
    effort: true,
    steer: true,
    permissionModes: CODEX_PERMISSION_MODES,
  };
  private permissionMode: PermissionMode;

  private pendingReq = new PendingRequests();
  /** Server request id for each pending AgentRequest, to answer it. */
  private serverIds = new Map<string, number | string>();
  private activeTurn: string | null = null;
  private open = true;
  private model: string | undefined;
  /**
   * An effort set here and not yet sent. Codex has no call to set it: it goes
   * with the next turn/start, after which the thread keeps it.
   */
  private effort: EffortLevel | undefined;
  private policy: ReturnType<typeof codexPolicy>;
  private lastContext: number | undefined;
  private window: number | undefined;
  /** This Codex reports compactions as items, not thread/compacted. */
  private compactionItems = false;
  private tasks = new TaskList(() => this.emit("tasksChanged"));
  /** Commands not finished yet, background or not, with the end of their output. */
  private commands = new Map<string, { command: string; startedAt?: number; output: string; truncated: boolean; lastOutputAt?: number }>();
  /** Sub-agents' threads, with what they are called. */
  private subAgents = new Map<string, string>();
  /** File changes per item, for describing a fileChange approval. */
  private changes = new Map<string, string[]>();

  constructor(
    private backend: CodexBackend,
    private opts: StartOptions,
    readonly id: string,
    private rollout: string | null
  ) {
    super();
    this.model = opts.model;
    this.policy = codexPolicy(opts.permissionMode);
    this.permissionMode = opts.permissionMode;
  }

  notification(method: string, p: Record<string, unknown>): void {
    switch (method) {
      case "turn/started": {
        const turn = p.turn as { id: string };
        this.activeTurn = turn.id;
        this.emit("turnStarted");
        break;
      }
      case "turn/completed": {
        const turn = p.turn as { id: string; status: string; error?: { message?: string; codexErrorInfo?: unknown } | null };
        if (this.activeTurn === turn.id) this.activeTurn = null;
        this.commandsOutlived();
        const failed = turn.status === "failed";
        const info = errorKind(turn.error?.codexErrorInfo);
        this.emit("turnCompleted", {
          contextTokens: this.lastContext,
          ...(this.window ? { contextWindow: this.window } : {}),
          model: this.model,
          outcome: turn.status === "interrupted" ? "interrupted" : failed ? "failed" : "done",
          ...(failed ? { error: turn.error?.message ?? "Codex reported an error" } : {}),
          ...(failed && info === "responseStreamDisconnected" ? { cutOff: true } : {}),
          ...(failed && NEEDS_USER.has(info) ? { needsUser: true } : {}),
        });
        break;
      }
      case "item/started": {
        const item = p.item as CodexItem;
        this.taskItem(item, false);
        if (item.type === "userMessage") this.emit("inputTaken");
        else if (item.type === "commandExecution") this.emit("toolUse", "Bash", { command: item.command });
        else if (item.type === "mcpToolCall") this.emit("toolUse", `mcp__${item.server}__${item.tool}`, item.arguments ?? {});
        else if (item.type === "fileChange") {
          const files = (item.changes ?? []).map((c) => c.path ?? "").filter(Boolean);
          if (item.id) this.changes.set(item.id, files);
          this.emit("toolUse", "Edit", { files });
        }
        break;
      }
      case "item/completed": {
        const item = p.item as CodexItem;
        this.taskItem(item, true);
        if (item.type === "agentMessage" && item.text?.trim()) this.emit("text", item.text);
        if (item.type === "contextCompaction") {
          this.compactionItems = true;
          this.emit("compacted", {});
        }
        if (item.id) this.changes.delete(item.id);
        break;
      }
      case "item/commandExecution/outputDelta":
        this.commandOutput(String(p.itemId), String(p.delta ?? ""));
        break;
      case "thread/tokenUsage/updated": {
        const usage = p.tokenUsage as { last?: { inputTokens?: number }; modelContextWindow?: number | null };
        if (usage.last?.inputTokens) this.lastContext = usage.last.inputTokens;
        if (usage.modelContextWindow) this.window = usage.modelContextWindow;
        break;
      }
      case "thread/compacted":
        // Deprecated in favour of the contextCompaction item; only an older
        // Codex that never sends the item is heard here.
        if (!this.compactionItems) this.emit("compacted", {});
        break;
      case "serverRequest/resolved": {
        for (const [reqId, sid] of this.serverIds) {
          if (sid === p.requestId && this.pendingReq.drop(reqId)) {
            this.serverIds.delete(reqId);
            this.emit("requestResolved", reqId);
          }
        }
        break;
      }
      case "error": {
        // A turn's own failure arrives with turn/completed; this is only logged.
        const err = p.error as { message?: string } | undefined;
        if (!p.willRetry) logger.warn("codex error", { key: this.opts.key, message: err?.message });
        break;
      }
      case "thread/closed":
        this.end();
        break;
    }
  }

  // ---- Work beside the turn: commands left running, and sub-agents ----

  private taskItem(item: CodexItem, done: boolean): void {
    if (item.type === "commandExecution" && item.id) {
      if (!done) {
        this.commands.set(item.id, { command: plainCommand(item.command ?? ""), startedAt: item.startedAtMs ?? Date.now(), output: "", truncated: false });
      } else {
        this.commands.delete(item.id);
        this.tasks.end(item.id);
      }
    } else if (item.type === "subAgentActivity" && item.agentThreadId) {
      const id = item.agentThreadId;
      if (!this.subAgents.has(id)) this.subAgents.set(id, item.agentPath?.split("/").pop() || "sub-agent");
      if (item.kind === "started") this.agentRunning(id, item.startedAtMs ?? undefined);
      else if (item.kind === "completed" || item.kind === "interrupted") this.tasks.end(id);
    } else if (item.type === "agentMessage" || item.type === "reasoning") {
      // The model speaking again has its tool calls back: what still runs is background.
      this.commandsOutlived();
    }
  }

  private agentRunning(threadId: string, startedAt?: number): void {
    if (this.tasks.get(threadId)) return;
    this.tasks.start({ id: threadId, kind: "agent", name: this.subAgents.get(threadId) ?? "sub-agent", startedAt: startedAt ?? Date.now() });
  }

  private commandsOutlived(): void {
    for (const [id, c] of this.commands) {
      if (this.tasks.get(id)) continue;
      const note = lastLine(c.output);
      this.tasks.start({
        id,
        kind: "command",
        name: c.command,
        ...(c.startedAt ? { startedAt: c.startedAt } : {}),
        ...(note ? { note } : {}),
        ...(c.lastOutputAt ? { lastOutputAt: c.lastOutputAt } : {}),
      });
    }
  }

  private commandOutput(id: string, delta: string): void {
    const c = this.commands.get(id);
    if (!c) return;
    c.output += delta;
    if (c.output.length > TASK_OUTPUT_KEEP) {
      c.output = c.output.slice(-TASK_OUTPUT_KEEP);
      c.truncated = true;
    }
    c.lastOutputAt = Date.now();
    const note = lastLine(c.output);
    this.tasks.update(id, { ...(note ? { note } : {}), lastOutputAt: c.lastOutputAt });
  }

  /** An event of a thread cork has no session for; true when it is one of this session's sub-agents. */
  subAgentNotification(threadId: string, method: string, p: Record<string, unknown>): boolean {
    if (!this.subAgents.has(threadId)) return false;
    if (method === "turn/started") this.agentRunning(threadId);
    else if (method === "turn/completed") this.tasks.end(threadId);
    else if (method === "item/started" || method === "item/completed") {
      const item = p.item as CodexItem;
      // A sub-agent of a sub-agent shows here too.
      if (item.type === "subAgentActivity") this.taskItem(item, method === "item/completed");
      const note =
        method === "item/started" && item.type === "commandExecution"
          ? plainCommand(item.command ?? "")
          : method === "item/completed" && item.type === "agentMessage"
            ? item.text
            : undefined;
      if (note?.trim()) this.tasks.update(threadId, { note: note.trim().split("\n")[0].slice(0, 200), lastOutputAt: Date.now() });
    }
    return true;
  }

  /** Pick up what was running before cork joined; when Codex cannot say, the list says it may miss some. */
  async findRunning(): Promise<void> {
    try {
      const { commands, agents } = await this.backend.runningIn(this.id);
      if (!this.open) return;
      for (const { id, command } of commands) {
        if (!this.commands.has(id)) this.commands.set(id, { command: plainCommand(command), output: "", truncated: false });
      }
      if (!this.activeTurn) this.commandsOutlived();
      for (const { threadId, path } of agents) {
        this.subAgents.set(threadId, path.split("/").pop() || "sub-agent");
        if (!this.tasks.get(threadId)) this.tasks.start({ id: threadId, kind: "agent", name: this.subAgents.get(threadId)! });
      }
      this.tasks.setPartial(false);
    } catch (err) {
      logger.debug("could not list what runs in the thread", { threadId: this.id, err: (err as Error).message });
      this.tasks.setPartial(true);
    }
  }

  backgroundTasks(): BackgroundTasks {
    return this.tasks.snapshot();
  }

  async taskOutput(id: string): Promise<TaskOutput | null> {
    const c = this.commands.get(id);
    return c ? { output: c.output, truncated: c.truncated } : null;
  }

  serverRequest(id: number | string, method: string, p: Record<string, unknown>): void {
    const rpcP = this.backend.connection();
    const reply = (result: unknown) => rpcP.then((rpc) => rpc.respond(id, result)).catch(() => {});

    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      const detail = [p.command, p.cwd ? `in ${p.cwd}` : "", p.reason].filter(Boolean).join("\n");
      const prefix = Array.isArray(p.proposedExecpolicyAmendment) ? (p.proposedExecpolicyAmendment as string[]) : null;
      this.choose(id, "Run this command?", String(detail || "a command"), [
        { label: "Allow", result: { decision: "accept" } },
        { label: "Allow for this session", result: { decision: "acceptForSession" } },
        ...(prefix?.length
          ? [{ label: "Always allow", hint: `commands starting with \`${prefix.join(" ")}\``, result: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix } } } }]
          : []),
        { label: "Deny", result: { decision: "decline" } },
      ], { decision: "cancel" }, reply);
      return;
    }
    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      const files = this.changes.get(String(p.itemId)) ?? [];
      const detail = [files.join("\n"), p.reason, p.grantRoot ? `write access under ${p.grantRoot}` : ""].filter(Boolean).join("\n");
      this.choose(id, "Apply these file changes?", detail || "file changes", [
        { label: "Allow", result: { decision: "accept" } },
        { label: "Allow for this session", result: { decision: "acceptForSession" } },
        { label: "Deny", result: { decision: "decline" } },
      ], { decision: "cancel" }, reply);
      return;
    }
    if (method === "item/permissions/requestApproval") {
      const detail = [p.reason, summarizeInput((p.permissions ?? {}) as Record<string, unknown>, 800)].filter(Boolean).join("\n");
      this.choose(id, "Grant extra permissions?", detail, [
        { label: "Allow for this turn", result: { permissions: p.permissions ?? {}, scope: "turn" } },
        { label: "Allow for this session", result: { permissions: p.permissions ?? {}, scope: "session" } },
        { label: "Deny", result: { permissions: {}, scope: "turn" } },
      ], { permissions: {}, scope: "turn" }, reply);
      return;
    }
    if (method === "item/tool/requestUserInput") {
      this.askQuestions(id, p, reply);
      return;
    }
    // Anything else (MCP elicitation, dynamic tools, auth refresh) is not
    // something cork can answer for the user.
    rpcP.then((rpc) => rpc.respondError(id, `cork does not handle ${method}`)).catch(() => {});
  }

  /** A one-question request whose options each carry the response to send. */
  private choose(
    serverId: number | string,
    title: string,
    detail: string,
    options: Array<{ label: string; hint?: string; result: unknown }>,
    onCancel: unknown,
    reply: (r: unknown) => void
  ): void {
    this.post(
      serverId,
      {
        title,
        detail,
        questions: [
          {
            prompt: title,
            options: options.map(({ label, hint }) => ({ label, ...(hint ? { hint } : {}) })),
            multiSelect: false,
            allowsText: false,
          },
        ],
      },
      (answer) => {
        const a = "answers" in answer ? answer.answers[0] : undefined;
        const picked = a && "choices" in a ? options[a.choices[0]] : undefined;
        reply(picked ? picked.result : onCancel);
      }
    );
  }

  private askQuestions(serverId: number | string, p: Record<string, unknown>, reply: (r: unknown) => void): void {
    const questions = (p.questions ?? []) as Array<{
      id: string;
      header: string;
      question: string;
      isOther: boolean;
      options: Array<{ label: string; description: string }> | null;
    }>;
    this.post(
      serverId,
      {
        title: questions[0]?.header || "Codex has a question",
        detail: "",
        questions: questions.map((q) => ({
          prompt: q.question,
          options: (q.options ?? []).map((o) => ({ label: o.label, ...(o.description ? { hint: o.description } : {}) })),
          multiSelect: false,
          allowsText: q.isOther || !q.options?.length,
        })),
      },
      (answer) => {
        const answers: Record<string, { answers: string[] }> = {};
        if ("answers" in answer) {
          questions.forEach((q, i) => {
            const a = answer.answers[i];
            if (!a) return;
            answers[q.id] = {
              answers: "text" in a ? [a.text] : a.choices.map((c) => q.options?.[c]?.label ?? "").filter(Boolean),
            };
          });
        }
        reply({ answers });
      }
    );
  }

  private post(serverId: number | string, request: Omit<AgentRequest, "id">, done: (a: RequestAnswer) => void): void {
    let id = "";
    this.pendingReq
      .add(request, (r) => {
        id = r.id;
        this.serverIds.set(r.id, serverId);
        this.emit("request", r);
      })
      .then((answer) => {
        this.serverIds.delete(id);
        done(answer);
      });
  }

  async send(text: string): Promise<void> {
    const rpc = await this.backend.connection();
    if (this.activeTurn) {
      try {
        await rpc.request("turn/steer", { threadId: this.id, input: textInput(text), expectedTurnId: this.activeTurn });
        return;
      } catch {
        // The turn ended in between: start a new one below.
      }
    }
    const res = (await rpc.request("turn/start", {
      threadId: this.id,
      input: textInput(text),
      approvalPolicy: this.policy.approvalPolicy,
      approvalsReviewer: this.policy.approvalsReviewer,
      sandboxPolicy: sandboxPolicy(this.policy.sandbox),
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
    })) as { turn?: { id: string } };
    // Sent: from here the thread holds it.
    this.effort = undefined;
    if (res.turn?.id) this.activeTurn = res.turn.id;
  }

  async interrupt(): Promise<void> {
    if (!this.activeTurn) return;
    const rpc = await this.backend.connection();
    await rpc.request("turn/interrupt", { threadId: this.id, turnId: this.activeTurn });
  }

  async listModels(): Promise<ModelInfo[]> {
    const rpc = await this.backend.connection();
    const res = (await rpc.request("model/list", {})) as {
      data: Array<{
        model: string;
        displayName: string;
        description: string;
        hidden: boolean;
        isDefault: boolean;
        supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
        defaultReasoningEffort?: string;
      }>;
    };
    return res.data
      .filter((m) => !m.hidden)
      .map((m) => ({
        id: m.model,
        label: m.displayName,
        description: m.description,
        current: this.model ? m.model === this.model : m.isDefault,
        ...(m.supportedReasoningEfforts ? { efforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort) } : {}),
        ...(m.defaultReasoningEffort ? { defaultEffort: m.defaultReasoningEffort } : {}),
      }));
  }

  async setModel(model: string): Promise<void> {
    this.model = model;
    this.emit("model", model);
  }

  async setEffort(level: EffortLevel): Promise<void> {
    this.effort = level;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.policy = codexPolicy(mode);
    this.permissionMode = mode;
  }

  currentPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  async compact(): Promise<void> {
    const rpc = await this.backend.connection();
    await rpc.request("thread/compact/start", { threadId: this.id });
  }

  answer(id: string, answer: RequestAnswer): boolean {
    return this.pendingReq.answer(id, answer);
  }

  pending(): AgentRequest[] {
    return this.pendingReq.list();
  }

  /** Codex's remote access belongs to the daemon, which the user switches on or off. */
  async enableRemote(): Promise<string | null> {
    return null;
  }

  transcriptPath(): string | null {
    return this.rollout;
  }

  busy(): boolean {
    return this.activeTurn !== null;
  }

  currentModel(): string | null {
    return this.model ?? null;
  }

  async contextWindow(): Promise<number | null> {
    return this.window ?? null;
  }

  /** One not yet sent, else what the app-server says the thread runs at. */
  async currentEffort(): Promise<EffortLevel | null> {
    if (this.effort) return this.effort;
    try {
      const rpc = await this.backend.connection();
      const res = (await rpc.request("thread/read", { threadId: this.id })) as { thread?: { reasoningEffort?: string | null } };
      return res.thread?.reasoningEffort ?? null;
    } catch {
      return null;
    }
  }

  alive(): boolean {
    return this.open;
  }

  /** The connection dropped: whatever was pending is gone with it. */
  disconnected(): void {
    this.activeTurn = null;
    // Unknown until the daemon is asked again (findRunning).
    this.commands.clear();
    this.subAgents.clear();
    this.tasks.clear();
    this.tasks.setPartial(true);
    for (const r of this.pendingReq.list()) {
      this.pendingReq.drop(r.id);
      this.emit("requestResolved", r.id);
    }
    this.serverIds.clear();
  }

  /** Subscribe again after a reconnect. */
  async reattach(): Promise<void> {
    const rpc = await this.backend.connection();
    const policy = this.policy;
    await rpc.request("thread/resume", {
      threadId: this.id,
      cwd: this.opts.workspace,
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandbox: policy.sandbox,
      config: threadConfig(this.opts),
      ...(this.opts.instructions ? { developerInstructions: this.opts.instructions } : {}),
      excludeTurns: true,
    });
    logger.info("codex thread reattached", { key: this.opts.key, threadId: this.id });
    void this.findRunning();
  }

  fail(message: string): void {
    this.emit("error", message, true);
    this.end();
  }

  private end(): void {
    if (!this.open) return;
    this.open = false;
    this.activeTurn = null;
    this.commands.clear();
    this.subAgents.clear();
    this.tasks.clear();
    this.pendingReq.cancelAll();
    this.emit("exited");
  }

  async close(): Promise<void> {
    if (!this.open) return;
    try {
      const rpc = await this.backend.connection();
      // Unsubscribing only stops cork listening: in the shared daemon a turn in
      // progress runs on to its end (measured — its shell commands kept going).
      // Ending the session ends its work, as quitting Codex's own TUI does.
      if (this.activeTurn) {
        await rpc.request("turn/interrupt", { threadId: this.id, turnId: this.activeTurn }).catch(() => {});
      }
      await rpc.request("thread/unsubscribe", { threadId: this.id });
    } catch {
      // The connection is gone; the thread unloads on its own.
    }
    this.end();
  }
}

/** The `codex exec` argument list for a judge; Codex takes no separate system prompt. */
export function codexJudgeArgs(req: JudgeRequest, schemaFile: string, outFile: string): string[] {
  return [
    "exec",
    "--sandbox",
    "read-only",
    "--skip-git-repo-check",
    "--ephemeral",
    "-c",
    "project_doc_max_bytes=0",
    "-C",
    req.cwd,
    ...(req.model ? ["-m", req.model] : []),
    "--output-schema",
    schemaFile,
    "-o",
    outFile,
    `${req.systemPrompt}\n\n${req.prompt}`,
  ];
}

/**
 * The last `token_count` the rollout recorded: tokens on the last request and
 * the context window. Read from the end, a chunk at a time.
 */
export function lastTokenCount(file: string): { contextTokens: number; contextWindow?: number } | null {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const CHUNK = 256 * 1024;
    let end = size;
    let tail = "";
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      tail = buf.toString("utf8") + tail;
      const lines = tail.split("\n");
      // The first piece may be a partial line unless the file starts here.
      tail = start > 0 ? lines.shift()! : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"token_count"')) continue;
        try {
          const row = JSON.parse(lines[i]) as {
            payload?: { type?: string; info?: { last_token_usage?: { total_tokens?: number; input_tokens?: number }; model_context_window?: number } | null };
          };
          const info = row.payload?.type === "token_count" ? row.payload.info : null;
          const last = info?.last_token_usage;
          if (!info || !last) continue;
          return {
            contextTokens: last.total_tokens ?? last.input_tokens ?? 0,
            ...(typeof info.model_context_window === "number" ? { contextWindow: info.model_context_window } : {}),
          };
        } catch {
          // Not a row this reads.
        }
      }
      if (start === 0) break;
      end = start;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
