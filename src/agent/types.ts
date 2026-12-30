/**
 * The interface every agent backend implements. Cork's sessions, commands,
 * dialogs and autopilot talk only to this; see docs/AGENT_BACKENDS.md.
 */
import type { HistoryItem } from "./history.js";
import type { BackgroundTasks, TaskOutput } from "./tasks.js";
import { EventEmitter } from "node:events";

/**
 * Every agent cork can run. Adding one: its entry here and in AGENTS, and a
 * backend in agent/index.ts — the compiler then points at anything else a
 * Record<AgentKind, …> needs.
 */
export const AGENT_KINDS = ["claude", "codex"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export function isAgentKind(v: unknown): v is AgentKind {
  return (AGENT_KINDS as readonly unknown[]).includes(v);
}

/** How each agent is named to people, and the CLI cork runs it with. */
export const AGENTS: Record<AgentKind, { name: string; bin: string }> = {
  claude: { name: "Claude", bin: "claude" },
  codex: { name: "Codex", bin: "codex" },
};

/**
 * Thrown by AgentBackend.start when the conversation to resume is held by
 * another program (for Codex: another app-server, such as Codex Desktop's).
 * The conversation is intact; starting a new one would only lose it.
 */
export class ConversationInUseError extends Error {}

/**
 * How much the agent may do without asking, as one of that agent's own modes
 * (AgentBackend.permissionModes): cork has no names of its own for them, and
 * one agent's mode means nothing to another.
 */
export type PermissionMode = string;

/** One of an agent's permission modes: its id (what the config holds) and how the agent's own UI names it. */
export interface PermissionModeInfo {
  mode: PermissionMode;
  label: string;
  hint?: string;
}

/** A reasoning effort as the agent names it ("low", "high", …); each model says which it takes. */
export type EffortLevel = string;

/** The cork MCP server a session gets, launched by the agent per session. */
export interface CorkMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface StartOptions {
  /** Cork's session key, for logs. */
  key: string;
  workspace: string;
  /** Resume this conversation (Claude session id / Codex thread id). */
  resume?: string;
  /** Claude only: the id to give a new conversation. */
  newId?: string;
  /**
   * A display name for the conversation, where the agent keeps one. Backends
   * give it to a new conversation only, so a rename made in the agent's own
   * app is not undone on every start.
   */
  name?: string;
  model?: string;
  permissionMode: PermissionMode;
  /** Directories readable beyond the workspace. */
  addDirs?: string[];
  /** Environment for the agent process (Claude; the Codex daemon has its own). */
  env?: Record<string, string>;
  /** Absent for a session with no chat (a local one). */
  mcp?: CorkMcpServer;
  /**
   * How to work with the chat. The cork MCP server carries these as its own
   * instructions; a backend whose agent does not show those to the model
   * passes them on itself.
   */
  instructions?: string;
  /** Claude only: a settings file passed to the CLI (`--settings`). */
  settingsPath?: string;
}

/** One choice in a prompt. */
export interface RequestOption {
  label: string;
  hint?: string;
}

export interface RequestQuestion {
  prompt: string;
  options: RequestOption[];
  multiSelect: boolean;
  /** A free-text answer is accepted in place of an option. */
  allowsText: boolean;
}

/**
 * A prompt the agent is waiting on a person for: a permission, a question,
 * anything. Cork shows it and hands back the picked option indexes; what an
 * option means is the backend's business alone.
 */
export interface AgentRequest {
  id: string;
  title: string;
  detail: string;
  questions: RequestQuestion[];
}

/**
 * The answer to an AgentRequest: per question, either picked option indexes
 * or free text; or a cancel.
 */
export type RequestAnswer =
  | { cancel: true }
  | { answers: Array<{ choices: number[] } | { text: string }> };

/** How a turn ended. */
export interface TurnResult {
  /** Tokens the model saw on the last request of the turn (context size). */
  contextTokens?: number;
  /** The model's context window, when the agent reports it. */
  contextWindow?: number;
  model?: string;
  outcome: "done" | "interrupted" | "failed";
  /** For a failure: what the agent said. */
  error?: string;
  /** The response was cut off by a transient fault; asking to continue is safe. */
  cutOff?: boolean;
  /** A failure only a person can clear (billing, login): worth telling the chat. */
  needsUser?: boolean;
}

export interface ModelInfo {
  id: string;
  label: string;
  description?: string;
  current?: boolean;
  /** Effort levels this model takes; empty when it has no effort setting. Absent: not known. */
  efforts?: EffortLevel[];
  /** The model's effort when none is set, when the agent says. */
  defaultEffort?: EffortLevel;
  /** The model id this entry runs, when `id` is an alias for it. */
  model?: string;
  /** Kept off the lists (an older model of a series, a second alias): still switchable by id or name. */
  hidden?: boolean;
}

/** The models to list: those not hidden, and the one in use whatever it is. */
export function shownModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter((m) => !m.hidden || m.current);
}

export interface AgentSessionEvents {
  turnStarted: [];
  /** The agent took in a user message: from now on its log has it. */
  inputTaken: [];
  text: [text: string];
  toolUse: [name: string, input: Record<string, unknown>];
  turnCompleted: [result: TurnResult];
  request: [request: AgentRequest];
  /** A request is no longer pending: answered, withdrawn, or lost. */
  requestResolved: [id: string];
  compacted: [info: { preTokens?: number; postTokens?: number }];
  /** backgroundTasks() changed. */
  tasksChanged: [];
  model: [model: string];
  error: [message: string, fatal: boolean];
  exited: [];
}

export interface AgentCapabilities {
  remote: boolean;
  effort: boolean;
  steer: boolean;
  /** The backend's permissionModes. */
  permissionModes: PermissionModeInfo[];
}

/** A running conversation. */
export abstract class AgentSession extends EventEmitter<AgentSessionEvents> {
  abstract readonly kind: AgentKind;
  /** The agent's own conversation id; persist it to resume. */
  abstract readonly id: string;
  abstract readonly capabilities: AgentCapabilities;

  /** A user message. Queued by the agent while a turn runs. */
  abstract send(text: string): Promise<void>;
  abstract interrupt(): Promise<void>;
  abstract listModels(): Promise<ModelInfo[]>;
  abstract setModel(model: string): Promise<void>;
  abstract setEffort(level: EffortLevel): Promise<void>;
  abstract setPermissionMode(mode: PermissionMode): Promise<void>;
  /** The mode the session runs in: what it started with, or was last set to. */
  abstract currentPermissionMode(): PermissionMode;
  abstract compact(): Promise<void>;
  /** Answer a pending request. False when it is no longer pending. */
  abstract answer(id: string, answer: RequestAnswer): boolean;
  /** Pending requests, oldest first. */
  abstract pending(): AgentRequest[];
  /** The model in use, once the agent has said. */
  abstract currentModel(): string | null;
  /** The context window the agent works with, or null when it does not say. */
  abstract contextWindow(): Promise<number | null>;
  /** The effort the next turn runs at, or null when not known. */
  abstract currentEffort(): Promise<EffortLevel | null>;
  /** Make the session visible in the vendor's remote apps; the URL, or null. */
  abstract enableRemote(name: string): Promise<string | null>;
  /** The agent's own log of the conversation, when it keeps one on disk. */
  abstract transcriptPath(): string | null;
  /** True while a turn runs. */
  abstract busy(): boolean;
  /** The work running beside the main turn. */
  abstract backgroundTasks(): BackgroundTasks;
  /** The end of a task's output, or null when the agent keeps none. */
  abstract taskOutput(id: string): Promise<TaskOutput | null>;
  /** Bring up to date what the agent only tells when asked; called while someone looks. */
  async refreshTasks(): Promise<void> {}
  abstract alive(): boolean;
  abstract close(): Promise<void>;
}

/**
 * A one-off, read-only question to the agent's CLI, answered with JSON against
 * a schema — what the autopilot evaluator asks. The judge may look, never act,
 * and takes no instructions from the workspace.
 */
export interface JudgeRequest {
  /** Fixed instructions; nothing in the workspace may add to them. */
  systemPrompt: string;
  prompt: string;
  cwd: string;
  /** Directories besides cwd the judge needs to read. */
  readDirs: string[];
  /** JSON Schema of the answer: an object. */
  schema: Record<string, unknown>;
  model?: string;
}

/** What a judge said: the answer object, or why there is none. */
export interface JudgeAnswer {
  json?: Record<string, unknown>;
  /** Why there is no answer, phrased to follow "The evaluator …". */
  error?: string;
  costUsd?: number;
  /** The judge's own session, when it can be replayed. */
  sessionId?: string;
}

/** The process to run for a JudgeRequest, and how to read its answer. */
export interface JudgeCommand {
  bin: string;
  args: string[];
  answer(out: { stdout: string; stderr: string; code: number | null }): JudgeAnswer;
  /** Remove anything made for the run; called once it is over. */
  cleanup(): void;
}

export interface ConversationInfo {
  /** The agent's log of the conversation, on disk. */
  transcript?: string;
  /** When the conversation last had something in it, epoch ms. */
  lastActivityAt?: number;
  /** The model on its last request, and how full the context was then. */
  usage?: ContextUsage;
}

export interface ContextUsage {
  model?: string;
  /** Tokens the model saw on the last request. */
  contextTokens?: number;
  /** The model's context window. */
  contextWindow?: number;
}

export interface AgentBackend {
  readonly kind: AgentKind;
  start(opts: StartOptions): Promise<AgentSession>;
  /**
   * Whether the conversation `id` can be resumed. `used`: a message was ever
   * sent in it (an agent may not keep a conversation nobody spoke in).
   */
  canResume(id: string, workspace: string, used: boolean): boolean;
  /**
   * The conversation `id`'s own log and when it last moved, read from the
   * agent without starting it. Absent fields are not known.
   */
  conversationInfo(id: string, workspace: string): Promise<ConversationInfo>;
  /** The agent's permission modes, in its own words and order. */
  readonly permissionModes: PermissionModeInfo[];
  /**
   * The mode in which nothing asks: what a session starts in unless the config
   * names another, and what a local session always runs in.
   */
  readonly fullAccessMode: PermissionMode;
  /** What one row (a parsed JSON line) of a conversation's log shows; none for a row that shows nothing. */
  historyItems(row: Record<string, unknown>): HistoryItem[];
  /** The CLI run that answers a JudgeRequest. */
  judgeCommand(req: JudgeRequest): JudgeCommand;
  /** Release shared resources (a Codex connection). */
  shutdown(): Promise<void>;
}
