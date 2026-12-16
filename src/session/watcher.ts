import { getLogger, type Logger } from "../logger.js";
import { isRunning, headline, type AutopilotRecord, type AutopilotStopReason } from "./autopilot.js";
import { contextWindowFor } from "./context-window.js";
import type { TurnResult } from "../agent/types.js";

/**
 * Per-session supervisor, driven by the agent's events (see src/agent/types.ts)
 * rather than by any one agent's transcript or screen.
 *
 * Three jobs:
 *
 * - A turn that took a chat message and ended without a reply through the
 *   cork reply tool gets one reminder; if that turn says nothing either, the
 *   acks come off. (The Claude Stop hook used to do this; it is generic now.)
 * - A turn the agent reports as cut off by a transient fault is retried with
 *   backoff, unless a real message arrives first.
 * - While an autopilot run is going: nudge a stalled run, ask it to check
 *   itself against its goal, warn before compaction, re-orient after one, and
 *   bring a dead session back.
 */

const BACKOFF_START_MS = 10_000;
const BACKOFF_MAX_MS = 300_000;
const BACKOFF_RESET_WINDOW_MS = 300_000;

const WATCHER_SENDER_ID = "cork:watcher";

/** One notice per error per session in this long, however often it recurs. */
export const API_ERROR_NOTICE_COOLDOWN_MS = 30 * 60_000;

const RETRY_MESSAGE_TEXT =
  "Your task was interrupted mid-stream by an API error. " +
  "Please continue your in-progress task.";

const REMIND_TEXT =
  "Nothing reached the user through cork-channel this turn. Check whether " +
  "anything is owed to the chat and send it via the cork-channel reply tool. " +
  "If you already replied through the tool, or nothing is needed because " +
  "you were only looking on, stop — do not manufacture a reply.";

export const WATCHER_CONSTANTS = {
  BACKOFF_START_MS,
  BACKOFF_MAX_MS,
  BACKOFF_RESET_WINDOW_MS,
  WATCHER_SENDER_ID,
  RETRY_MESSAGE_TEXT,
  REMIND_TEXT,
};

/**
 * How often the autopilot rules re-examine a quiet session. Also the error on
 * every deadline they enforce: a deadline is only noticed at the next tick.
 */
const TICK_INTERVAL_MS = 10_000;

/**
 * How long a run may stay silent before cork pushes it, per consecutive
 * nudge. Growing, because a model that ignored one nudge is not usually helped
 * by a faster second one. Kept under an hour so the prompt cache survives.
 */
const NUDGE_DELAYS_MS = [5, 10, 15, 30].map((m) => m * 60_000);

/** A run that went this long without needing a nudge starts the backoff over. */
const NUDGE_BACKOFF_RESET_MS = 60 * 60_000;

/** Bringing a dead session back: a session that dies on start is not retried forever. */
const RESTART_DELAYS_MS = [1, 2, 4].map((m) => m * 60_000);
const MAX_RESTART_ATTEMPTS = 3;

/** How long a run may go unchecked against its goal before it is asked to check. */
const DRIFT_CHECK_INTERVAL_MS = 60 * 60_000;

const DRIFT_TEXT =
  "This autopilot run has gone a long time without checking itself against " +
  "its goal. Stop and re-read GOAL.md in full — the file, not your memory of " +
  "it — and compare it against what you have actually done so far. Record the " +
  "check and what it found in PROJECT.md. If the work has drifted, steer it " +
  "back yourself and say in the chat what drifted and what you changed — the " +
  "goal is the fixed point, so correcting toward it needs nobody's permission. " +
  "Do not edit GOAL.md. If every condition is already met, make sure " +
  "EVIDENCE.md says where to confirm each one and call the cork tool with " +
  "`autopilot done`.";

/** How far below the compaction point to ask the model to write its state down. */
const CONTEXT_WARN_MARGIN_PCT = 5;

const NUDGE_TEXT =
  "Autopilot is still running but nothing has been written to this " +
  "session for a while. Continue working toward the goal — GOAL.md and " +
  "PROJECT.md in this session's cork directory (on your allowed dirs) say " +
  "what it is and where you got to. If you are blocked, record the blocker " +
  "in PROJECT.md and say so in the chat. If you believe the goal is met, " +
  "call the cork tool with `autopilot done`.";

const COMPACT_TEXT =
  "This session was just compacted, so most of your working context is gone. " +
  "Re-read PROJECT.md before continuing, and write anything it is missing " +
  "back into it now — including what you were part-way through. If this " +
  "session is running autopilot, GOAL.md states the standard in full and is " +
  "not to be edited; EVIDENCE.md is where you record how each of its " +
  "conditions can be confirmed.";

const CONTEXT_TEXT =
  "This session is approaching the point where it will be compacted. Bring " +
  "PROJECT.md up to date now — decisions made, work finished, what is in " +
  "flight — so nothing is lost when the summary happens.";

/** "45s", "5min19s", "1h3min" — a duration a person can read at a glance. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}min${s % 60}s` : `${m}min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h${m % 60}min` : `${h}h`;
}

function firstLine(text: string, max: number): string {
  const line = text.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  return [...line].length <= max ? line : `${[...line].slice(0, max).join("")}…`;
}

export const AUTOPILOT_CONSTANTS = {
  TICK_INTERVAL_MS,
  CONTEXT_WARN_MARGIN_PCT,
  NUDGE_DELAYS_MS,
  RESTART_DELAYS_MS,
  MAX_RESTART_ATTEMPTS,
  NUDGE_BACKOFF_RESET_MS,
  DRIFT_CHECK_INTERVAL_MS,
  NUDGE_TEXT,
  DRIFT_TEXT,
  COMPACT_TEXT,
  CONTEXT_TEXT,
};

/**
 * What the watcher needs from the rest of cork to run autopilot. Injected so
 * the rules can be tested without a daemon, an agent or a chat.
 */
export interface AutopilotHooks {
  /** The session's record. Re-read every time: /autopilot edits it out of band. */
  read(): AutopilotRecord;
  update(patch: Partial<AutopilotRecord>): void;
  stop(reason: AutopilotStopReason, detail?: string): void;
  /** Is the agent still running? */
  isAlive(): boolean;
  /** Bring the agent back. False if it could not be started. */
  restart(): boolean;
  /** Context window from configuration, or 0 to derive it from the model. */
  contextWindow(): number;
  /** The percentage the agent compacts at; the warning goes a few points below. */
  compactPercent(): number;
}

export interface NotifyOptions {
  /** The turn is over without a reply: take the acks off as a reply would. */
  endsTurn?: boolean;
}

/** Inject a message into the session. False when it is not running. */
export type InjectFn = (text: string, senderId: string) => boolean;

export interface SessionWatcherOptions {
  sessionKey: string;
  /** What to call the agent in a notice: "Claude", "Codex". */
  agentName: string;
  inject: InjectFn;
  /** Say something in the chat; empty text with endsTurn only clears the acks. */
  notify: (text: string, opts?: NotifyOptions) => void;
  /** Absent ⇒ this session can never run autopilot (a local session). */
  autopilot?: AutopilotHooks;
  /** Test seam: override the wall clock. */
  now?: () => number;
}

export class SessionWatcher {
  private readonly sessionKey: string;
  private readonly agentName: string;
  private readonly inject: InjectFn;
  private readonly notifyFn: (text: string, opts?: NotifyOptions) => void;
  private readonly hooks?: AutopilotHooks;
  private readonly now: () => number;
  private readonly log: Logger;

  /** A chat message is waiting for a reply through the tool. */
  private owed = false;
  /** The model was already reminded about the message owed. */
  private reminded = false;

  private lastRetryAt = 0;
  private currentDelayMs = BACKOFF_START_MS;
  private pendingTimer?: ReturnType<typeof setTimeout>;

  private tickTimer?: ReturnType<typeof setInterval>;
  /** When the agent last did something. Seeded at start: a fresh session gets a full stall window. */
  private lastActivityAt = 0;
  private apiErrorNoticeAt = new Map<string, number>();
  private lastNudgeAt = 0;
  private lastRestartAt = 0;
  private contextWarned = false;
  private lastModel: string | null = null;
  private runStartedAt: string | undefined;
  private lastAliveSeen = true;

  constructor(opts: SessionWatcherOptions) {
    this.sessionKey = opts.sessionKey;
    this.agentName = opts.agentName;
    this.inject = opts.inject;
    this.notifyFn = opts.notify;
    this.hooks = opts.autopilot;
    this.now = opts.now ?? Date.now;
    this.log = getLogger("session-watcher").child({ sessionKey: opts.sessionKey });
    this.lastActivityAt = this.now();
  }

  start(): void {
    this.lastActivityAt = this.now();
    if (this.hooks && !this.tickTimer) {
      this.tickTimer = setInterval(() => this.tick(), TICK_INTERVAL_MS);
      this.tickTimer.unref?.();
    }
  }

  stop(): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
  }

  // --- events, fed by the session manager ---

  /** A real message from a chat was handed to the agent. */
  chatMessage(): void {
    this.activity();
    this.owed = true;
    this.reminded = false;
    this.cancelPendingRetry("a real message arrived");
  }

  /** The agent produced text, called a tool, or asked something. */
  activity(): void {
    this.lastActivityAt = this.now();
  }

  /** The model sent something to the chat through cork's reply tool. */
  replied(): void {
    this.activity();
    this.owed = false;
  }

  model(model: string): void {
    this.lastModel = model;
  }

  compacted(): void {
    this.activity();
    this.contextWarned = false;
    const rec = this.rec();
    if (!rec || !isRunning(rec)) return;
    this.noticeRunChange(rec);
    const count = (rec.compactCount ?? 0) + 1;
    this.hooks?.update({ compactCount: count });
    this.inject(COMPACT_TEXT, WATCHER_SENDER_ID);
    this.log.info("compaction observed", { count });
  }

  turnCompleted(result: TurnResult): void {
    if (result.model) this.lastModel = result.model;

    if (result.outcome === "failed" && result.needsUser) {
      this.owed = false;
      this.tellError(result.error ?? "an error only you can clear");
      return;
    }

    const rec = this.rec();
    if (rec && isRunning(rec)) {
      this.noticeRunChange(rec);
      this.checkContextPressure(result.contextTokens, result.contextWindow);
      // Autopilot's own rules (the stall check) replace the reminder and the retry.
      if (this.owed) this.endTurn();
      return;
    }

    if (result.outcome === "failed" && result.cutOff) {
      this.scheduleRetry();
      return;
    }

    if (result.outcome !== "done" || !this.owed) {
      if (this.owed) this.endTurn();
      return;
    }

    if (!this.reminded) {
      this.reminded = true;
      if (this.inject(REMIND_TEXT, WATCHER_SENDER_ID)) {
        this.log.info("turn ended without a reply; reminded the model");
        return;
      }
    }
    this.endTurn();
  }

  /** The turn is over with nothing sent: the acks come off. */
  private endTurn(): void {
    this.owed = false;
    this.notifyFn("", { endsTurn: true });
  }

  private tellError(text: string): void {
    const key = firstLine(text, 200);
    const last = this.apiErrorNoticeAt.get(key);
    if (last !== undefined && this.now() - last < API_ERROR_NOTICE_COOLDOWN_MS) {
      this.notifyFn("", { endsTurn: true });
      return;
    }
    this.apiErrorNoticeAt.set(key, this.now());
    this.log.warn("agent stopped on an error that needs a person", { error: key });
    this.say(`⚠️ ${this.agentName} stopped: ${key}`, { endsTurn: true });
  }

  // --- retry ---

  private scheduleRetry(): void {
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    const now = this.now();
    if (this.lastRetryAt === 0 || now - this.lastRetryAt > BACKOFF_RESET_WINDOW_MS) {
      this.currentDelayMs = BACKOFF_START_MS;
    } else {
      this.currentDelayMs = Math.min(this.currentDelayMs * 2, BACKOFF_MAX_MS);
    }
    const delay = this.currentDelayMs;
    this.log.warn("turn cut off — scheduling auto-retry", { delayMs: delay });
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      if (this.inject(RETRY_MESSAGE_TEXT, WATCHER_SENDER_ID)) {
        this.lastRetryAt = this.now();
        this.log.info("auto-retry sent");
      } else {
        this.log.warn("auto-retry skipped — session not running");
        this.currentDelayMs = BACKOFF_START_MS;
        this.lastRetryAt = 0;
      }
    }, delay);
  }

  private cancelPendingRetry(reason: string): void {
    if (!this.pendingTimer) return;
    clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    this.currentDelayMs = BACKOFF_START_MS;
    this.lastRetryAt = 0;
    this.log.info("auto-retry cancelled", { reason });
  }

  // --- autopilot ---

  private rec(): AutopilotRecord | undefined {
    return this.hooks?.read();
  }

  private say(text: string, opts?: NotifyOptions): void {
    this.log.info("telling the chat", { text: firstLine(text, 120) });
    this.notifyFn(text, opts);
  }

  /** Clear the per-run flags when a new run starts; `startedAt` changes once per run. */
  private noticeRunChange(rec: AutopilotRecord): void {
    if (rec.state !== "running" || rec.startedAt === this.runStartedAt) return;
    this.runStartedAt = rec.startedAt;
    this.contextWarned = false;
    this.lastNudgeAt = 0;
    this.lastActivityAt = this.now();
    this.log.info("watching a new autopilot run", { startedAt: rec.startedAt });
  }

  private stopRec(reason: AutopilotStopReason, detail?: string): void {
    this.log.info("autopilot run ended", { reason, ...(detail ? { detail: firstLine(detail, 200) } : {}) });
    this.hooks?.stop(reason, detail);
  }

  private checkContextPressure(used: number | undefined, reported?: number): void {
    if (this.contextWarned || !this.hooks || !used) return;
    // Configuration first, then what the agent says, then the model's name.
    const window = this.hooks.contextWindow() || reported || contextWindowFor(this.lastModel);
    const warnPct = this.hooks.compactPercent() - CONTEXT_WARN_MARGIN_PCT;
    if (warnPct <= 0 || used < window * (warnPct / 100)) return;
    this.contextWarned = true;
    this.log.info("context pressure", { used, window, warnPct, model: this.lastModel });
    this.inject(CONTEXT_TEXT, WATCHER_SENDER_ID);
  }

  /** Exposed for tests; runs on a timer otherwise. */
  tick(): void {
    const hooks = this.hooks;
    if (!hooks) return;
    const rec = this.rec();
    if (!rec || rec.state !== "running") return;
    this.noticeRunChange(rec);

    if (!hooks.isAlive()) {
      this.lastAliveSeen = false;
      this.tryRestart(rec);
      return;
    }
    if (!this.lastAliveSeen) {
      this.lastAliveSeen = true;
      this.lastActivityAt = this.now();
      this.lastNudgeAt = 0;
    }
    if (rec.restartCount) hooks.update({ restartCount: 0 });

    // Waiting on the evaluator: quiet is the right state to be in.
    if (rec.evaluatingSince) return;

    this.checkDrift(rec);
    this.checkStall(rec);
  }

  private tryRestart(rec: AutopilotRecord): void {
    const hooks = this.hooks;
    if (!hooks) return;
    const attempts = rec.restartCount ?? 0;
    if (attempts >= MAX_RESTART_ATTEMPTS) {
      this.stopRec("unreachable");
      this.say(
        `${headline("stopped (unreachable)", this.rec() ?? rec, this.now())}\n` +
          `could not bring the session back after ${MAX_RESTART_ATTEMPTS} attempts`
      );
      return;
    }
    const wait = RESTART_DELAYS_MS[Math.min(attempts, RESTART_DELAYS_MS.length - 1)];
    if (this.lastRestartAt && this.now() - this.lastRestartAt < wait) return;
    this.lastRestartAt = this.now();
    const ok = hooks.restart();
    this.log.info("restarting a dead session", { attempt: attempts + 1, ok });
    if (ok) {
      this.lastActivityAt = this.now();
      hooks.update({ restartCount: 0 });
    } else {
      hooks.update({ restartCount: attempts + 1 });
    }
  }

  private checkDrift(rec: AutopilotRecord): void {
    const from = rec.lastGoalCheckAt ?? rec.startedAt;
    const last = from ? Date.parse(from) : NaN;
    if (!Number.isFinite(last)) {
      this.hooks?.update({ lastGoalCheckAt: new Date(this.now()).toISOString() });
      return;
    }
    if (this.now() - last < DRIFT_CHECK_INTERVAL_MS) return;
    if (!this.inject(DRIFT_TEXT, WATCHER_SENDER_ID)) return;
    const count = (rec.driftChecks ?? 0) + 1;
    this.hooks?.update({ driftChecks: count, lastGoalCheckAt: new Date(this.now()).toISOString() });
    this.log.info("asked the model to check itself against the goal", {
      check: count,
      since: formatDuration(this.now() - last),
    });
  }

  private checkStall(rec: AutopilotRecord): void {
    const quiet = this.now() - this.lastActivityAt;
    const sinceNudge = this.lastNudgeAt ? this.now() - this.lastNudgeAt : Infinity;
    let nudges = rec.nudgeCount ?? 0;
    if (nudges > 0 && sinceNudge > NUDGE_BACKOFF_RESET_MS) {
      nudges = 0;
      this.hooks?.update({ nudgeCount: 0 });
    }
    const wait = NUDGE_DELAYS_MS[Math.min(nudges, NUDGE_DELAYS_MS.length - 1)];
    if (quiet < wait || sinceNudge < wait) return;
    if (!this.inject(NUDGE_TEXT, WATCHER_SENDER_ID)) {
      this.log.info("nudge skipped — session not running");
      return;
    }
    this.lastNudgeAt = this.now();
    const count = nudges + 1;
    this.hooks?.update({ nudgeCount: count, lastNudgeAt: new Date(this.now()).toISOString() });
    this.log.info("nudged a stalled run", { nudge: count });
  }
}
