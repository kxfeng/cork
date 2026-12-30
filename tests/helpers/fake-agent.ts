import type { BackgroundTasks, TaskOutput } from "../../src/agent/tasks.js";
import { claudeHistoryItems } from "../../src/agent/claude-history.js";
import {
  AgentSession,
  type AgentBackend,
  type AgentCapabilities,
  type AgentKind,
  type AgentRequest,
  type ConversationInfo,
  type EffortLevel,
  type JudgeAnswer,
  type JudgeCommand,
  type JudgeRequest,
  type ModelInfo,
  type PermissionMode,
  type RequestAnswer,
  type StartOptions,
  type TurnResult,
} from "../../src/agent/types.js";
import { AgentBackends } from "../../src/agent/index.js";
import { lastConversationAt, transcriptPath } from "../../src/session/transcript.js";
import { SessionManager } from "../../src/session/manager.js";
import type { CorkConfig } from "../../src/config/schema.js";

/** An agent that records what it is sent and lets a test raise its events. */
export const FAKE_PERMISSION_MODES = [
  { mode: "default", label: "Manual" },
  { mode: "plan", label: "Plan" },
  { mode: "bypassPermissions", label: "Bypass permissions" },
];

export class FakeSession extends AgentSession {
  readonly capabilities: AgentCapabilities = {
    remote: false,
    effort: true,
    steer: false,
    permissionModes: FAKE_PERMISSION_MODES,
  };
  sent: string[] = [];
  closed = false;
  model: string | null = "fake-model";
  models: ModelInfo[] = [
    { id: "fake-model", label: "Fake", current: true },
    { id: "other-model", label: "Other" },
  ];
  compacts = 0;
  interrupts = 0;
  private requests: Array<{ request: AgentRequest; answered?: RequestAnswer }> = [];
  private running = true;
  private inTurn = false;

  constructor(
    readonly kind: AgentKind,
    readonly id: string,
    readonly opts: StartOptions
  ) {
    super();
  }

  async send(text: string): Promise<void> {
    if (!this.running) throw new Error("ended");
    this.sent.push(text);
    if (!this.inTurn) {
      this.inTurn = true;
      this.emit("turnStarted");
    }
  }
  /** End the current turn as the agent would. */
  finishTurn(result: Partial<TurnResult> = {}): void {
    this.inTurn = false;
    this.emit("turnCompleted", { outcome: "done", ...result });
  }
  /** Ask the user something; resolves with the answer given. */
  ask(request: AgentRequest): RequestAnswer | undefined {
    this.requests.push({ request });
    this.emit("request", request);
    return undefined;
  }
  answered(id: string): RequestAnswer | undefined {
    return this.requests.find((r) => r.request.id === id)?.answered;
  }
  async interrupt(): Promise<void> {
    this.interrupts++;
  }
  async listModels(): Promise<ModelInfo[]> {
    return this.models.map((m) => ({ ...m, current: m.id === this.model }));
  }
  async setModel(model: string): Promise<void> {
    this.model = model;
  }
  effort: EffortLevel | null = null;
  async setEffort(level: EffortLevel): Promise<void> {
    this.effort = level;
  }
  async currentEffort(): Promise<EffortLevel | null> {
    return this.effort;
  }
  mode: PermissionMode = "default";
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.mode = mode;
  }
  currentPermissionMode(): PermissionMode {
    return this.mode;
  }
  async compact(): Promise<void> {
    this.compacts++;
  }
  answer(id: string, answer: RequestAnswer): boolean {
    const r = this.requests.find((x) => x.request.id === id && !x.answered);
    if (!r) return false;
    r.answered = answer;
    this.emit("requestResolved", id);
    return true;
  }
  pending(): AgentRequest[] {
    return this.requests.filter((r) => !r.answered).map((r) => r.request);
  }
  currentModel(): string | null {
    return this.model;
  }
  background: BackgroundTasks = { tasks: [] };
  backgroundTasks(): BackgroundTasks {
    return this.background;
  }
  async taskOutput(id: string): Promise<TaskOutput | null> {
    return id === "t1" ? { output: "line", truncated: false } : null;
  }
  window: number | null = null;
  async contextWindow(): Promise<number | null> {
    return this.window;
  }
  async enableRemote(): Promise<string | null> {
    return null;
  }
  transcriptPath(): string | null {
    return null;
  }
  busy(): boolean {
    return this.inTurn;
  }
  alive(): boolean {
    return this.running;
  }
  /** The process ends on its own. */
  die(): void {
    this.running = false;
    this.emit("exited");
  }
  async close(): Promise<void> {
    this.closed = true;
    this.running = false;
    this.emit("exited");
  }
}

export class FakeBackend implements AgentBackend {
  starts: StartOptions[] = [];
  sessions: FakeSession[] = [];
  /** What canResume answers. */
  resumable = true;
  /** Make the next start fail with this. */
  failNext?: Error;
  /** Hold starts until release() — to observe the "starting" state. */
  hold = false;
  private held: Array<() => void> = [];

  constructor(readonly kind: AgentKind = "claude") {}

  async start(opts: StartOptions): Promise<AgentSession> {
    this.starts.push(opts);
    if (this.hold) await new Promise<void>((r) => this.held.push(r));
    if (this.failNext) {
      const e = this.failNext;
      this.failNext = undefined;
      throw e;
    }
    const id = opts.resume ?? opts.newId ?? `thread-${this.starts.length}`;
    const s = new FakeSession(this.kind, id, opts);
    this.sessions.push(s);
    return s;
  }
  release(): void {
    for (const r of this.held.splice(0)) r();
  }
  /** What conversationInfo answers, by id; else Claude's transcript is read. */
  infos = new Map<string, ConversationInfo>();
  async conversationInfo(id: string, workspace: string): Promise<ConversationInfo> {
    const known = this.infos.get(id);
    if (known) return known;
    if (this.kind !== "claude") return {};
    const at = lastConversationAt(workspace, id);
    return { transcript: transcriptPath(workspace, id), ...(at ? { lastActivityAt: at } : {}) };
  }
  /** What judgeCommand runs; a test sets the answer it reads back. */
  judgeAnswer: JudgeAnswer = { json: { ok: false, reason: "fake", impossible: false } };
  judgeRequests: JudgeRequest[] = [];
  readonly permissionModes = FAKE_PERMISSION_MODES;
  readonly fullAccessMode = "bypassPermissions";
  historyItems = claudeHistoryItems;

  judgeCommand(req: JudgeRequest): JudgeCommand {
    this.judgeRequests.push(req);
    return { bin: "true", args: [], answer: () => this.judgeAnswer, cleanup: () => {} };
  }
  canResume(_id: string, _workspace: string, used: boolean): boolean {
    return this.resumable && used;
  }
  async shutdown(): Promise<void> {}
  /** The newest session started for a cork key. */
  sessionFor(key: string): FakeSession | undefined {
    return [...this.sessions].reverse().find((s) => s.opts.key === key);
  }
}

/** Let pending starts and sends settle. */
export const settle = () => new Promise((r) => setTimeout(r, 0));

/**
 * A SessionManager whose agents are fakes. Every kind is served by the same
 * backend unless `codex` is given its own.
 */
export function fakeManager(config: Partial<CorkConfig> = {}, backend = new FakeBackend("claude"), codex?: FakeBackend) {
  const cfg = { defaultWorkspace: "/tmp", claude: {}, channels: {}, autopilot: { evaluatorModel: "opus" }, ...config } as CorkConfig;
  const backends = new AgentBackends(cfg, () => "/bin/true");
  backends.set("claude", backend);
  backends.set("codex", codex ?? backend);
  const mgr = new SessionManager(cfg, backends);
  return { mgr, backend, codex: codex ?? backend };
}
