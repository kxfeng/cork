import type { CorkConfig } from "../config/schema.js";
import { ClaudeBackend } from "./claude.js";
import { CodexBackend } from "./codex.js";
import { AGENTS, type AgentBackend, type AgentKind } from "./types.js";

export * from "./types.js";

/** Display name of an agent, for notices. */
export function agentName(kind: AgentKind): string {
  return AGENTS[kind].name;
}


type AgentConfig = NonNullable<CorkConfig["agent"]>;

/** How each agent's backend is made: one entry per AgentKind, or this does not compile. */
const BACKENDS: Record<AgentKind, (agent: AgentConfig, bin: () => string) => AgentBackend> = {
  claude: (agent, bin) => new ClaudeBackend({ claudeBin: bin, remoteControl: agent.claude?.remoteControl }),
  codex: (agent, bin) => new CodexBackend({ codexBin: bin, useDaemon: agent.codex?.useDaemon !== false }),
};

/**
 * One backend per agent kind, made on first use: a cork that never runs Codex
 * never connects to its daemon.
 */
export class AgentBackends {
  private made = new Map<AgentKind, AgentBackend>();

  constructor(
    private config: CorkConfig,
    /** Resolve an executable on the session PATH; throws when it is missing. */
    private findBin: (name: string) => string
  ) {}

  get(kind: AgentKind): AgentBackend {
    let b = this.made.get(kind);
    if (b) return b;
    // The CLI is looked up when first run, so reading a conversation's record
    // works without it.
    b = BACKENDS[kind](this.config.agent ?? {}, () => this.findBin(AGENTS[kind].bin));
    this.made.set(kind, b);
    return b;
  }

  /** Replace a backend; for tests. */
  set(kind: AgentKind, backend: AgentBackend): void {
    this.made.set(kind, backend);
  }

  async shutdown(): Promise<void> {
    for (const b of this.made.values()) await b.shutdown().catch(() => {});
    this.made.clear();
  }
}
