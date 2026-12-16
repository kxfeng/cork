/**
 * Deciding when a session has been left alone long enough to stop its agent.
 *
 * Every agent cork keeps up holds memory whether anyone talks to it or not,
 * and a chat that went quiet yesterday still has its process sitting there.
 * Stopping it keeps the record, so the next message resumes the same
 * conversation — and after hours of silence that costs nothing extra: the
 * prompt cache would have gone cold anyway.
 *
 * Each of these keeps a session up on its own:
 *
 *   the agent's state  busy (mid-turn) or waiting (a request wants a person).
 *   autopilot          a running task; the watcher would bring it straight back.
 *   recent activity    a message, a finished turn, or a deliberate start.
 *
 * A local session is swept on a much longer limit (LOCAL_IDLE_STOP_MS): it
 * has no message to bring it back.
 *
 * Pure, so the rules can be tested without an agent or a clock.
 */

/**
 * How long a local session may go without an exchange before it is stopped,
 * and past which the daemon no longer brings it back on start.
 */
export const LOCAL_IDLE_STOP_MS = 7 * 24 * 3_600_000;

/** How often the sweep runs. The error on the limit is at most this. */
export const IDLE_STOP_CHECK_MS = 10 * 60_000;

/** What the sweep knows about one running session. */
export interface IdleFacts {
  /** "idle", "busy" or "waiting". */
  status: string;
  /** Whether an autopilot run is in progress here. */
  autopilot: boolean;
  /** The latest exchange or deliberate start, in ms. */
  lastInteractionAt: number;
}

export type IdleVerdict = { stop: true } | { stop: false; why: string };

export function idleVerdict(f: IdleFacts, now: number, limitMs: number): IdleVerdict {
  if (f.status !== "idle") return { stop: false, why: `the agent is ${f.status}` };
  if (f.autopilot) return { stop: false, why: "autopilot is running" };
  if (now - f.lastInteractionAt < limitMs) return { stop: false, why: "recent activity" };
  return { stop: true };
}

/** `idleStopHours` as milliseconds, or null when the sweep is off. */
export function idleLimitMs(hours: number | undefined): number | null {
  if (hours === undefined || !Number.isFinite(hours) || hours <= 0) return null;
  return hours * 3_600_000;
}
