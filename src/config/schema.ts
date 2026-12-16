import type { AgentKind, PermissionMode } from "../agent/types.js";

export interface CorkConfig {
  defaultWorkspace: string;
  /**
   * IANA zone for every time cork shows a person, e.g. "Asia/Singapore".
   *
   * Records keep UTC — a record should — and this only decides how a timestamp
   * is rendered on the way out: `/autopilot status`, and the names and contents
   * of archived runs. Omitted, cork uses the machine's zone, which on a server
   * is usually UTC and usually not where the reader is.
   */
  timezone?: string;
  claude: ClaudeConfig;
  /** Which agent new sessions run, and per-agent settings. */
  agent?: AgentConfig;
  autopilot: AutopilotConfig;
  channels: ChannelsConfig;
  web?: WebConfig;
}

/**
 * Web view at http://127.0.0.1:<port>/ — the session list, each session's
 * conversation, and a box to talk to it. On by default.
 *
 * Talking to a session is equivalent to a shell on this machine — cork's
 * agents usually run with permissions bypassed — so the token in ~/.cork/web-token (0600)
 * is ALWAYS required — binding loopback is not itself an authentication story.
 * Any reverse proxy (nginx, ngrok, cloudflared, ssh -R) can republish a loopback
 * port, and a proxied request can carry any headers it likes: `Host` is routinely
 * rewritten to 127.0.0.1, and a non-browser client can simply assert
 * `Origin: http://127.0.0.1:<port>`. Browser-provenance headers only constrain
 * real browsers; they cannot stand in for a secret.
 *
 * The token is accepted from ?token=… or from the cookie the server sets on the
 * first such request, so the URL only has to carry it once (see src/web/server.ts).
 */
export interface WebConfig {
  port: number;
  /** Bind address. Defaults to 127.0.0.1. */
  host?: string;
}

/** Settings for every agent; named `claude` for the configs that already exist. */
export interface ClaudeConfig {
  /** No longer used: sessions are not started from a command line. */
  extraArgs: string[];
  /**
   * Compact at this percentage of the context window, for every session cork
   * starts. Passed to claude as CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, whose
   * threshold is `min(floor(window * pct/100), window - 13000)` — an integer
   * percentage (75, not 0.75), evaluated against whatever window is in effect,
   * so switching model mid-session recomputes it without cork's help. (The CLI
   * flag `--autocompact` takes a fixed token count instead, which is exactly
   * what a session that can change model must not be pinned to.)
   *
   * Claude Code compacts on its own at `window - 13000` regardless; this only
   * moves it earlier, to leave room for an autopilot run to record its state before
   * the summary happens. Out of range (or <= 0) means "don't set it", which is
   * also what happens if a future claude drops the variable.
   */
  autoCompactPercent?: number;
  /**
   * Override for the context window cork measures an autopilot run against when
   * deciding it is close enough to compaction to be told to write its state
   * down.
   *
   * Normally unset: the window is read off the model id the transcript records
   * on every assistant row, so it follows a model switched mid-task. Set this
   * only for a model cork does not know, and only knowing that it moves one
   * advisory message and nothing else — claude decides when to compact.
   */
  contextWindow?: number;
  /**
   * Stop a session's agent once nothing has happened in it for this many hours.
   * The record stays, so the next message resumes the same conversation. What
   * counts as something happening is in session/idle-stop.ts. 0 (or less)
   * turns it off.
   */
  idleStopHours?: number;
}

/**
 * AgentPermissions: `agent.<kind>.permissionMode` is the mode that agent's chat
 * sessions start in, named as that agent names it (AgentBackend.permissionModes):
 * Claude "auto", "default" (Manual), "acceptEdits", "plan", "bypassPermissions";
 * Codex "askForApproval", "approveForMe", "fullAccess". Unset, or not one of
 * the agent's modes, it is the agent's full-access mode. Anything that asks is
 * posted to the chat as a request card. Cork's own tools never ask, and a
 * local session always runs with full access.
 */
export interface AgentConfig {
  /** The agent a new session runs. Defaults to "claude". */
  default?: AgentKind;
  claude?: {
    /** Make every session visible in the Claude apps (Remote Control). On unless false. */
    remoteControl?: boolean;
    /** See AgentPermissions. */
    permissionMode?: PermissionMode;
  };
  codex?: {
    /** See AgentPermissions. */
    permissionMode?: PermissionMode;
    /**
     * Run threads in Codex's shared app-server daemon (started if it is not
     * running), so they show up wherever that daemon is visible. False runs a
     * private app-server for cork instead. Defaults to true.
     */
    useDaemon?: boolean;
  };
}

export interface AutopilotConfig {
  /**
   * The model that judges a Claude session's autopilot run when the worker
   * says it is done — a separate `claude -p` with read-only tools (see
   * session/evaluator.ts). Any id or alias claude accepts for `--model`.
   * Defaults to `opus`.
   */
  evaluatorModel: string;
  /**
   * The same for a Codex session's run, judged by `codex exec` in a read-only
   * sandbox. Absent: Codex's own default model.
   */
  codexEvaluatorModel?: string;
}

export interface ChannelsConfig {
  lark?: LarkChannelConfig;
  telegram?: TelegramChannelConfig;
  slack?: SlackChannelConfig;
}

/** Shared across channels: turn one off without deleting its config. */
export interface ChannelToggle {
  /** Off when explicitly false. Absent ⇒ enabled, so existing configs are
   * unaffected and a freshly set-up channel works without adding the key. */
  enabled?: boolean;
}

/**
 * Whether a configured channel should run. Absent `enabled` means yes — do not
 * change this to `=== true`, or every existing config (none of which has the key)
 * would silently stop working.
 */
export function channelEnabled(c: ChannelToggle): boolean {
  return c.enabled !== false;
}

export interface LarkChannelConfig extends ChannelToggle {
  appId: string;
  appSecret: string;
  domain: "feishu" | "lark";
  /** Give each thread its own Cork session. Defaults to false. */
  threadSessions?: boolean;
  /** Whether new group sessions require an @mention. Defaults to true. */
  defaultMentionRequired?: boolean;
  /**
   * Open ids that may talk to the bot AND run its chat commands (`/new`,
   * `/exit`, `/allow`, …). Added only by editing this file: nothing in chat or
   * on the CLI grants it, so one mistaken command cannot hand anyone control.
   */
  owners: string[];
  /**
   * Open ids that may talk to the bot in every chat but not command it — their
   * `/…` reaches the model as plain text. Edited by hand only; `/allow
   * @someone` lets someone into one chat instead (SessionMeta.allows). Other
   * bots belong here rather than in owners. `"*"` lets in anyone.
   */
  allows?: string[];
  /**
   * When not false (the default), everyone let in by allows — channel-wide,
   * `"*"` or `/allow` — is served only in a group that has an owner in it:
   * never in a DM, and not in a chat no owner is watching. Membership is
   * cached per chat for 15 minutes; past that, the next message waits for a
   * fresh answer, and goes by allows alone when Lark gives none. Needs the
   * app's im:chat.members:read scope; without it allows alone decides.
   */
  allowsRequireOwnerInGroup?: boolean;
  /**
   * With allowsRequireOwnerInGroup on, `"*"` counts only in a group of fewer
   * members than this (people, not bots); 100 when absent. Someone named in
   * allows is not held to it.
   */
  allowsAnyoneMaxMembers?: number;
  ackEmoji: string;
}

export interface TelegramChannelConfig extends ChannelToggle {
  /** BotFather token. */
  token: string;
  /** Allowlisted Telegram numeric user IDs (strings). Empty = nobody paired yet. */
  owners: string[];
  /** What to do with a message from a sender not in `owners`:
   * - "echo": reply once with their own id + how to get allowlisted (onboarding).
   * - "drop": silently ignore (lock-down, set after onboarding). */
  unknownSender: "echo" | "drop";
  /** Emoji reacted on receipt as an ack. Must be in Telegram's fixed whitelist
   * (👀 🔥 👍 …). Empty string disables the ack reaction. */
  ackReaction: string;
}

export interface SlackChannelConfig extends ChannelToggle {
  botToken: string;
  appToken: string;
  owners: string[];
  /** Give each thread its own Cork session. Defaults to false. */
  threadSessions?: boolean;
  /** Whether new group sessions require an @mention. Defaults to true. */
  defaultMentionRequired?: boolean;
  /** Additional people or bots may talk in a channel with an owner present. */
  allows?: string[];
  /** Slack emoji name, without colons. Empty disables acknowledgements. */
  ackReaction?: string;
}

export const DEFAULT_CONFIG: CorkConfig = {
  defaultWorkspace: "~/Workspace",
  claude: {
    extraArgs: [],
    autoCompactPercent: 75,
    idleStopHours: 4,
  },
  autopilot: { evaluatorModel: "opus" },
  channels: {},
  web: { port: 6780 },
};
