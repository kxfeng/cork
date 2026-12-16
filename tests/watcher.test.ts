import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  SessionWatcher,
  WATCHER_CONSTANTS as W,
  AUTOPILOT_CONSTANTS as C,
  API_ERROR_NOTICE_COOLDOWN_MS,
  formatDuration,
  type AutopilotHooks,
  type NotifyOptions,
} from "../src/session/watcher.js";
import type { AutopilotRecord } from "../src/session/autopilot.js";
import type { TurnResult } from "../src/agent/types.js";

/**
 * The per-session supervisor, driven by the agent's events: the reply
 * reminder, the retry of a cut-off turn, the notice for an error only a person
 * can clear, and the rules that keep an autopilot run going. Events in,
 * decisions out, with a fake clock and fake hooks.
 *
 * Whether an autopilot goal is met is not decided here at all — the model says
 * so through the `cork` tool and the evaluator judges (manager.ts,
 * evaluator.ts).
 */

function makeWatcher(
  initial: Partial<AutopilotRecord> = { state: "idle" },
  opts: { window?: number; compactPct?: number; agentName?: string; noAutopilot?: boolean } = {}
) {
  let clock = 1_000_000;
  let rec: AutopilotRecord = { ...initial } as AutopilotRecord;

  const injected: Array<{ text: string; senderId: string }> = [];
  const notified: Array<{ text: string; endsTurn?: boolean }> = [];
  const calls = { restarts: 0 };
  let alive = true;
  let restartOk: boolean | undefined; // undefined ⇒ "came back iff the agent is up"
  let injectOk = true;

  const hooks: AutopilotHooks = {
    read: () => rec,
    update: (patch) => {
      rec = { ...rec, ...patch };
    },
    stop: (reason, detail) => {
      rec = { ...rec, state: "stopped", stopReason: reason, stopDetail: detail };
    },
    isAlive: () => alive,
    restart: () => {
      calls.restarts++;
      return restartOk ?? alive;
    },
    contextWindow: () => opts.window ?? 200_000,
    compactPercent: () => opts.compactPct ?? 75,
  };

  const w = new SessionWatcher({
    sessionKey: "key-1",
    agentName: opts.agentName ?? "Claude",
    inject: (text, senderId) => {
      injected.push({ text, senderId });
      return injectOk;
    },
    notify: (text: string, o?: NotifyOptions) => notified.push({ text, endsTurn: o?.endsTurn }),
    ...(opts.noAutopilot ? {} : { autopilot: hooks }),
    now: () => clock,
  });

  return {
    w,
    /** Texts injected, whether or not delivery succeeded. */
    get texts() {
      return injected.map((i) => i.text);
    },
    injected,
    notified,
    calls,
    get rec() {
      return rec;
    },
    /** Move the watcher's clock and any timers it set. */
    advance: (ms: number) => {
      clock += ms;
      vi.advanceTimersByTime(ms);
    },
    setRestartOk: (ok: boolean) => {
      restartOk = ok;
    },
    setAlive: (v: boolean) => {
      alive = v;
    },
    setInjectOk: (v: boolean) => {
      injectOk = v;
    },
    setRec: (patch: Partial<AutopilotRecord>) => {
      rec = { ...rec, ...patch } as AutopilotRecord;
    },
    done: (r: Partial<TurnResult> = {}) => w.turnCompleted({ outcome: "done", ...r }),
  };
}

const running = (extra: Partial<AutopilotRecord> = {}) => ({ state: "running" as const, ...extra });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

// --- the reply reminder -------------------------------------------------------

describe("a turn that took a chat message and said nothing", () => {
  it("is reminded once, as the watcher", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.done();
    expect(t.injected).toEqual([{ text: W.REMIND_TEXT, senderId: W.WATCHER_SENDER_ID }]);
    expect(t.notified).toEqual([]);
  });

  it("is not reminded when it replied", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.w.replied();
    t.done();
    expect(t.injected).toEqual([]);
    expect(t.notified).toEqual([]);
  });

  it("has its acks cleared when the reminder turn is silent too", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.done(); // reminded
    t.done(); // the reminder's own turn, still nothing sent
    expect(t.texts).toEqual([W.REMIND_TEXT]);
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);

    // And that is the end of it.
    t.done();
    expect(t.texts).toEqual([W.REMIND_TEXT]);
    expect(t.notified).toHaveLength(1);
  });

  it("needs nothing more once the reminder drew a reply", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.done();
    t.w.replied();
    t.done();
    expect(t.texts).toEqual([W.REMIND_TEXT]);
    expect(t.notified).toEqual([]);
  });

  it("is reminded again for the next chat message", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.done();
    t.done();
    t.w.chatMessage();
    t.done();
    expect(t.texts).toEqual([W.REMIND_TEXT, W.REMIND_TEXT]);
  });

  it("leaves a turn with no chat message in it alone", () => {
    // A nudge, a verdict, text typed in the web view: nobody in the chat is waiting.
    const t = makeWatcher();
    t.done();
    expect(t.injected).toEqual([]);
    expect(t.notified).toEqual([]);
  });

  it("clears the acks at once when the reminder cannot be delivered", () => {
    const t = makeWatcher();
    t.setInjectOk(false);
    t.w.chatMessage();
    t.done();
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);
  });

  it("clears the acks without a reminder when the turn was interrupted", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.w.turnCompleted({ outcome: "interrupted" });
    expect(t.injected).toEqual([]);
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);
  });

  it("is not reminded while autopilot runs, but its acks still come off", () => {
    // The stall check owns pushing a running model; a reminder would race it.
    const t = makeWatcher(running());
    t.w.chatMessage();
    t.done();
    expect(t.injected).toEqual([]);
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);
  });

  it("works the same for a session that can never run autopilot", () => {
    const t = makeWatcher({}, { noAutopilot: true });
    t.w.chatMessage();
    t.done();
    t.done();
    expect(t.texts).toEqual([W.REMIND_TEXT]);
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);
  });
});

// --- retrying a cut-off turn --------------------------------------------------

describe("a turn cut off by a transient fault", () => {
  const cutOff = (t: ReturnType<typeof makeWatcher>) =>
    t.w.turnCompleted({ outcome: "failed", cutOff: true, error: "Connection closed mid-response" });

  it("is asked to continue after the first backoff, as the watcher", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    cutOff(t);
    expect(t.injected).toHaveLength(0); // timer pending
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toEqual([{ text: W.RETRY_MESSAGE_TEXT, senderId: W.WATCHER_SENDER_ID }]);
  });

  it("is retried without telling the chat", () => {
    // From the chat this is indistinguishable from the model taking a moment.
    const t = makeWatcher();
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.notified).toEqual([]);
  });

  it("says nothing when the retry could not be delivered", () => {
    const t = makeWatcher();
    t.setInjectOk(false);
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toHaveLength(1);
    expect(t.notified).toEqual([]);
  });

  it("is not retried when the failure was not a cut-off", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    t.w.turnCompleted({ outcome: "failed", error: "API Error: 500" });
    t.advance(W.BACKOFF_START_MS * 10);
    expect(t.injected).toEqual([]);
    // The turn is over and no reply is coming: the acks come off.
    expect(t.notified).toEqual([{ text: "", endsTurn: true }]);
  });

  it("is not retried once a real chat message arrives, and the backoff starts over", () => {
    const t = makeWatcher();
    cutOff(t);
    t.advance(3000);
    t.w.chatMessage();
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toEqual([]);

    // A cut-off soon after starts from the first delay again.
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.texts).toEqual([W.RETRY_MESSAGE_TEXT]);
  });

  it("doubles the backoff for a second cut-off within five minutes", () => {
    const t = makeWatcher();
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toHaveLength(1);

    t.advance(60_000);
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toHaveLength(1);
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toHaveLength(2);
  });

  it("goes back to the first delay after five quiet minutes", () => {
    const t = makeWatcher();
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    t.advance(6 * 60_000);
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    expect(t.injected).toHaveLength(2);
  });

  it("caps the backoff however many cut-offs come in a row", () => {
    const t = makeWatcher();
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);
    for (let i = 0; i < 10; i++) {
      t.advance(1000);
      cutOff(t);
      t.advance(W.BACKOFF_MAX_MS);
    }
    expect(t.injected).toHaveLength(11);
  });

  it("does not count a retry that could not be delivered against the backoff", () => {
    const t = makeWatcher();
    t.setInjectOk(false);
    cutOff(t);
    t.advance(W.BACKOFF_START_MS);

    t.setInjectOk(true);
    t.advance(60_000);
    cutOff(t);
    t.advance(W.BACKOFF_START_MS); // the first delay, not a doubled one
    expect(t.injected).toHaveLength(2);
  });

  it("is not retried after stop()", () => {
    const t = makeWatcher();
    cutOff(t);
    t.w.stop();
    t.advance(W.BACKOFF_START_MS * 2);
    expect(t.injected).toEqual([]);
  });

  it("is left to the stall check while autopilot runs", () => {
    // Both would push the same model to keep going; the autopilot rules own it.
    const t = makeWatcher(running());
    cutOff(t);
    t.advance(W.BACKOFF_START_MS * 2);
    expect(t.injected).toEqual([]);
  });

  it("is retried when the run has stopped", () => {
    const t = makeWatcher({ state: "stopped" });
    cutOff(t);
    t.advance(W.BACKOFF_START_MS + 100);
    expect(t.texts).toEqual([W.RETRY_MESSAGE_TEXT]);
  });
});

// --- errors only a person can clear -------------------------------------------

describe("an error only a person can clear", () => {
  const OUT_OF_CREDITS =
    "You're out of usage credits. Run /usage-credits to keep using Fable 5.1 or /model to switch models.";
  const needsUser = (t: ReturnType<typeof makeWatcher>, error = OUT_OF_CREDITS) =>
    t.w.turnCompleted({ outcome: "failed", needsUser: true, error });

  it("is told to the chat in the agent's own words, and settles the turn", () => {
    const t = makeWatcher();
    t.w.chatMessage();
    needsUser(t);
    expect(t.notified).toEqual([{ text: `⚠️ Claude stopped: ${OUT_OF_CREDITS}`, endsTurn: true }]);
    expect(t.injected).toEqual([]); // no reminder, no retry
  });

  it("names the agent that stopped", () => {
    const t = makeWatcher({}, { agentName: "Codex" });
    needsUser(t, "Log in again");
    expect(t.notified[0].text).toBe("⚠️ Codex stopped: Log in again");
  });

  it("is said once per half hour however often it recurs, the acks still coming off", () => {
    const t = makeWatcher();
    needsUser(t);
    t.advance(10 * 60_000);
    t.w.chatMessage();
    needsUser(t);
    expect(t.notified).toEqual([
      { text: `⚠️ Claude stopped: ${OUT_OF_CREDITS}`, endsTurn: true },
      { text: "", endsTurn: true },
    ]);
    t.advance(API_ERROR_NOTICE_COOLDOWN_MS - 10 * 60_000 + 1000);
    needsUser(t);
    expect(t.notified.filter((n) => n.text)).toHaveLength(2);
  });

  it("is said for each different error", () => {
    const t = makeWatcher();
    needsUser(t, "Login expired");
    needsUser(t, "Billing problem");
    expect(t.notified.map((n) => n.text)).toEqual(["⚠️ Claude stopped: Login expired", "⚠️ Claude stopped: Billing problem"]);
  });

  it("quotes the first line only", () => {
    const t = makeWatcher();
    needsUser(t, "\nLogin expired\nstack trace…");
    expect(t.notified[0].text).toBe("⚠️ Claude stopped: Login expired");
  });

  it("is told even while autopilot runs", () => {
    const t = makeWatcher(running());
    needsUser(t);
    expect(t.notified[0].text).toContain("Claude stopped");
  });
});

// --- autopilot: compaction and context pressure -------------------------------

describe("compaction", () => {
  it("tells the model to restore itself from PROJECT.md, and counts it", () => {
    const t = makeWatcher(running());
    t.w.compacted();
    expect(t.rec.compactCount).toBe(1);
    expect(t.injected).toEqual([{ text: C.COMPACT_TEXT, senderId: W.WATCHER_SENDER_ID }]);
    t.w.compacted();
    expect(t.rec.compactCount).toBe(2);
  });

  it("does nothing when no run is going", () => {
    const t = makeWatcher({ state: "idle" });
    t.w.compacted();
    expect(t.injected).toEqual([]);
    expect(t.rec.compactCount).toBeUndefined();
  });

  it("points the model at EVIDENCE.md and away from editing GOAL.md", () => {
    expect(C.COMPACT_TEXT).toContain("EVIDENCE.md");
    expect(C.COMPACT_TEXT).toContain("not to be edited");
  });
});

describe("context pressure", () => {
  it("warns once as the window fills, and again after a compaction", () => {
    const t = makeWatcher(running());
    t.done({ contextTokens: 100_000 }); // 50% — quiet
    expect(t.texts).toEqual([]);

    t.done({ contextTokens: 145_000 }); // past 70%
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);

    t.done({ contextTokens: 150_000 }); // still past it — already said
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);

    t.w.compacted();
    t.done({ contextTokens: 145_000 }); // new window, warn again
    expect(t.texts).toEqual([C.CONTEXT_TEXT, C.COMPACT_TEXT, C.CONTEXT_TEXT]);
  });

  it("asks for PROJECT.md without telling the chat", () => {
    const t = makeWatcher(running());
    t.done({ contextTokens: 145_000 });
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);
    expect(t.notified).toEqual([]);
  });

  it("measures against the window of the model in use, from the turn", () => {
    // Assuming 200K for every session told a 1M-window model to write its
    // state down at 12%, and — once per window — stayed silent after.
    const t = makeWatcher(running(), { window: 0 });
    t.done({ contextTokens: 300_000, model: "claude-opus-5" }); // 30% of 1M
    expect(t.texts).toEqual([]);
    t.done({ contextTokens: 750_000, model: "claude-opus-5" }); // past 70% of 1M
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);
  });

  it("measures against the model the agent announced", () => {
    const t = makeWatcher(running(), { window: 0 });
    t.w.model("claude-sonnet-4-5"); // a 200K model
    t.done({ contextTokens: 145_000 });
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);
  });

  it("still honours an explicit window from configuration", () => {
    const t = makeWatcher(running(), { window: 200_000 });
    t.done({ contextTokens: 145_000, model: "claude-opus-5" });
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);
  });

  it("warns a few points before the percentage the agent compacts at", () => {
    const t = makeWatcher(running(), { window: 200_000, compactPct: 50 });
    t.done({ contextTokens: 85_000 }); // 42.5% — under 50 - 5
    expect(t.texts).toEqual([]);
    t.done({ contextTokens: 95_000 }); // 47.5% — past it
    expect(t.texts).toEqual([C.CONTEXT_TEXT]);
  });

  it("warns again for a second run in the same session", () => {
    // The watcher belongs to the session, so its "already warned" flag would
    // outlive a run without the run-change check.
    const t = makeWatcher(running({ startedAt: "2026-01-01T00:00:00.000Z" }));
    t.done({ contextTokens: 145_000 });
    t.setRec({ state: "stopped" });
    t.done({ contextTokens: 10_000 });
    t.setRec({ state: "running", startedAt: "2026-01-01T09:00:00.000Z" });
    t.done({ contextTokens: 145_000 });
    expect(t.texts).toEqual([C.CONTEXT_TEXT, C.CONTEXT_TEXT]);
  });

  it("is not watched when no run is going", () => {
    const t = makeWatcher({ state: "idle" });
    t.done({ contextTokens: 190_000 });
    expect(t.texts).toEqual([]);
  });
});

// --- autopilot: stalls and the hourly self-check ------------------------------

describe("stalls", () => {
  it("says nothing until the first window has passed", () => {
    const t = makeWatcher(running());
    t.advance(C.NUDGE_DELAYS_MS[0] - 1000);
    t.w.tick();
    expect(t.texts).toEqual([]);
  });

  it("pushes the model once the session goes quiet", () => {
    const t = makeWatcher(running());
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.injected).toEqual([{ text: C.NUDGE_TEXT, senderId: W.WATCHER_SENDER_ID }]);
    expect(t.rec.nudgeCount).toBe(1);
    expect(t.rec.lastNudgeAt).toBeTruthy();
  });

  it("ticks on its own once started", () => {
    const t = makeWatcher(running());
    t.w.start();
    t.advance(C.NUDGE_DELAYS_MS[0] + C.TICK_INTERVAL_MS);
    expect(t.texts).toEqual([C.NUDGE_TEXT]);
    t.w.stop();
  });

  it("does not count as quiet a session whose agent keeps working", () => {
    const t = makeWatcher(running());
    t.advance(C.NUDGE_DELAYS_MS[0] - 1000);
    t.w.activity();
    t.advance(2000);
    t.w.tick();
    expect(t.texts).toEqual([]);
  });

  it("tells the model where the exit is", () => {
    expect(C.NUDGE_TEXT).toContain("autopilot done");
  });

  it("waits longer before each further nudge", () => {
    const t = makeWatcher(running());
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();

    // The second nudge is on a 10-minute clock, not another 5.
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.texts).toHaveLength(1);

    t.advance(C.NUDGE_DELAYS_MS[1]);
    t.w.tick();
    expect(t.texts).toHaveLength(2);
  });

  it("does not restart the backoff just because the nudge woke the model up", () => {
    // A model that answers every nudge with one line is exactly the case the
    // backoff exists for.
    const t = makeWatcher(running());
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.rec.nudgeCount).toBe(1);

    t.w.activity(); // woken, writes something, stops again
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.texts).toHaveLength(1);

    t.advance(C.NUDGE_DELAYS_MS[1] - C.NUDGE_DELAYS_MS[0]);
    t.w.tick();
    expect(t.texts).toHaveLength(2);
    expect(t.rec.nudgeCount).toBe(2);
  });

  it("holds the intervals at 5 / 10 / 15 / 30 through a run of stalls", () => {
    const t = makeWatcher(running());
    const at: number[] = [];
    let clock = 0;
    // Half a minute at a time, as the real tick goes, for three hours.
    for (let i = 0; i < 360; i++) {
      t.advance(30_000);
      clock += 30_000;
      const before = t.texts.length;
      t.w.tick();
      // The hourly goal check lands in the same session; only nudges count here.
      if (t.texts.slice(before).includes(C.NUDGE_TEXT)) at.push(clock);
    }
    const gaps = at.map((v, i) => (i === 0 ? v : v - at[i - 1]));
    expect(gaps.slice(0, 4)).toEqual(C.NUDGE_DELAYS_MS);
    expect(gaps.slice(4).every((g) => g === C.NUDGE_DELAYS_MS[3])).toBe(true);
  });

  it("starts over after an hour of needing no nudge at all", () => {
    const t = makeWatcher(running({ nudgeCount: 3 }));
    t.advance(C.NUDGE_BACKOFF_RESET_MS + 60_000);
    t.w.tick();
    expect(t.rec.nudgeCount).toBe(1); // reset to 0, then this nudge
  });

  it("leaves a run alone while its goal is being evaluated", () => {
    const t = makeWatcher(running({ evaluatingSince: "2026-01-01T00:00:00.000Z" }));
    t.advance(C.NUDGE_DELAYS_MS[2] + 1000);
    t.w.tick();
    expect(t.texts).toEqual([]);

    // Verdict in (the manager clears the flag): nudging resumes on its clock.
    t.setRec({ evaluatingSince: undefined });
    t.w.tick();
    expect(t.texts).toEqual([C.NUDGE_TEXT]);
  });

  it("does not run the hourly self-check while the goal is being evaluated", () => {
    const t = makeWatcher(running({ evaluatingSince: "2026-01-01T00:00:00.000Z" }));
    t.w.tick();
    t.advance(C.DRIFT_CHECK_INTERVAL_MS + 60_000);
    t.w.tick();
    expect(t.texts).toEqual([]);
    expect(t.rec.driftChecks ?? 0).toBe(0);
  });

  it("asks the model to check itself against the goal every hour", () => {
    const t = makeWatcher(running());
    t.w.tick(); // stamps the clock on a run with no start time

    t.advance(C.DRIFT_CHECK_INTERVAL_MS - 1000);
    t.w.tick();
    expect(t.texts.filter((x) => x === C.DRIFT_TEXT)).toHaveLength(0);

    t.advance(2000);
    t.w.tick();
    expect(t.texts.filter((x) => x === C.DRIFT_TEXT)).toHaveLength(1);
    expect(t.rec.driftChecks).toBe(1);
    expect(t.notified).toEqual([]); // logged, not announced

    t.advance(C.DRIFT_CHECK_INTERVAL_MS - 1000);
    t.w.tick();
    expect(t.rec.driftChecks).toBe(1);

    t.advance(2000);
    t.w.tick();
    expect(t.rec.driftChecks).toBe(2);
  });

  it("counts the hour from the run's start", () => {
    const t = makeWatcher(running({ startedAt: new Date(1_000_000).toISOString() }));
    t.advance(C.DRIFT_CHECK_INTERVAL_MS + 1000);
    t.w.tick();
    expect(t.rec.driftChecks).toBe(1);
  });

  it("counts from the evaluator's verdict, not only from the last check", () => {
    const t = makeWatcher(running());
    t.w.tick();
    t.advance(C.DRIFT_CHECK_INTERVAL_MS - 60_000);
    t.setRec({ lastGoalCheckAt: new Date(1_000_000 + C.DRIFT_CHECK_INTERVAL_MS - 60_000).toISOString() });

    t.advance(120_000); // past the hour, but only 2 minutes since the verdict
    t.w.tick();
    expect(t.rec.driftChecks ?? 0).toBe(0);

    t.advance(C.DRIFT_CHECK_INTERVAL_MS);
    t.w.tick();
    expect(t.rec.driftChecks).toBe(1);
  });

  it("counts the hour on the record, so a daemon restart does not reset it", () => {
    const first = makeWatcher(running({ lastGoalCheckAt: new Date(1_000_000).toISOString() }));
    first.advance(C.DRIFT_CHECK_INTERVAL_MS - 1000);
    first.w.tick();
    expect(first.texts.filter((x) => x === C.DRIFT_TEXT)).toHaveLength(0);

    // A new watcher over the same record — what a daemon restart produces.
    const second = makeWatcher(first.rec);
    second.advance(C.DRIFT_CHECK_INTERVAL_MS - 1000 + 2000);
    second.w.tick();
    expect(second.texts.filter((x) => x === C.DRIFT_TEXT)).toHaveLength(1);
  });

  it("does not burn a check when the session is unreachable", () => {
    const t = makeWatcher(running());
    t.w.tick();
    t.setInjectOk(false);
    t.advance(C.DRIFT_CHECK_INTERVAL_MS + 1000);
    t.w.tick();
    expect(t.rec.driftChecks ?? 0).toBe(0);

    t.setInjectOk(true);
    t.w.tick();
    expect(t.rec.driftChecks).toBe(1);
  });

  it("nudges quietly, however long the silence", () => {
    const t = makeWatcher(running());
    for (let i = 0; i < 6; i++) {
      t.advance(C.NUDGE_DELAYS_MS[2] + 1000);
      t.w.tick();
    }
    expect(t.texts.filter((x) => x === C.NUDGE_TEXT).length).toBeGreaterThan(3);
    expect(t.notified).toEqual([]);
  });

  it("does not burn a nudge when the session is not reachable yet", () => {
    const t = makeWatcher(running());
    t.setInjectOk(false);
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.rec.nudgeCount ?? 0).toBe(0);
  });
});

// --- autopilot: an agent that went away ---------------------------------------

describe("an agent that went away", () => {
  it("is brought back rather than nudged", () => {
    const t = makeWatcher(running());
    t.setAlive(false);
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.calls.restarts).toBe(1);
    expect(t.injected).toEqual([]);
  });

  it("is retried after 1, 2 and 4 minutes, then the run stops as unreachable", () => {
    const t = makeWatcher(running());
    t.setAlive(false);

    t.w.tick(); // first attempt, fails
    expect(t.calls.restarts).toBe(1);
    expect(t.rec.restartCount).toBe(1);

    t.w.tick(); // too soon
    expect(t.calls.restarts).toBe(1);

    t.advance(C.RESTART_DELAYS_MS[1] - 1000);
    t.w.tick();
    expect(t.calls.restarts).toBe(1);
    t.advance(2000);
    t.w.tick();
    expect(t.calls.restarts).toBe(2);

    t.advance(C.RESTART_DELAYS_MS[2] + 1000);
    t.w.tick();
    expect(t.calls.restarts).toBe(3);
    expect(t.rec.restartCount).toBe(C.MAX_RESTART_ATTEMPTS);

    // Out of attempts: the run ends and says so, instead of restarting forever.
    t.advance(C.RESTART_DELAYS_MS[2] + 1000);
    t.w.tick();
    expect(t.rec.state).toBe("stopped");
    expect(t.rec.stopReason).toBe("unreachable");
    expect(t.notified).toHaveLength(1);
    expect(t.notified[0].text).toContain("stopped (unreachable)");
    expect(t.notified[0].text).toContain("could not bring the session back after 3 attempts");
    expect(t.calls.restarts).toBe(3);

    // Stopped runs are left alone.
    t.advance(C.RESTART_DELAYS_MS[2] + 1000);
    t.w.tick();
    expect(t.calls.restarts).toBe(3);
  });

  it("is brought back without announcing it", () => {
    const t = makeWatcher(running());
    t.setAlive(false);
    t.setRestartOk(true);
    t.w.tick();
    expect(t.calls.restarts).toBe(1);
    expect(t.rec.restartCount).toBe(0);
    expect(t.notified).toEqual([]);
  });

  it("gets a full window before it is nudged once back", () => {
    const t = makeWatcher(running());
    t.setAlive(false);
    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick(); // restart attempt

    t.setAlive(true);
    t.advance(C.RESTART_DELAYS_MS[1] + 1000);
    t.w.tick(); // back
    expect(t.injected).toEqual([]);
    expect(t.rec.restartCount).toBe(0);

    t.advance(C.NUDGE_DELAYS_MS[0] + 1000);
    t.w.tick();
    expect(t.texts).toEqual([C.NUDGE_TEXT]);
  });
});

describe("sessions with no run going", () => {
  it("does nothing at all for a session that never had a run", () => {
    const t = makeWatcher({ state: "idle" });
    t.setAlive(false);
    t.advance(60 * 60_000);
    t.w.tick();
    expect(t.calls.restarts).toBe(0);
    expect(t.injected).toEqual([]);
    expect(t.notified).toEqual([]);
  });

  it("does nothing for a session that is only drafting", () => {
    // Drafting is a conversation, not a run: nothing to nudge, restart or check.
    const t = makeWatcher({ state: "drafting" });
    t.setAlive(false);
    t.advance(60 * 60_000);
    t.w.tick();
    expect(t.calls.restarts).toBe(0);
    expect(t.injected).toEqual([]);
  });

  it("never ticks for a session that cannot run autopilot", () => {
    const t = makeWatcher({}, { noAutopilot: true });
    t.w.start();
    t.advance(2 * 60 * 60_000);
    expect(t.injected).toEqual([]);
    t.w.stop();
  });
});

describe("formatDuration", () => {
  it.each([
    [45_000, "45s"],
    [5 * 60_000 + 19_000, "5min19s"],
    [5 * 60_000, "5min"],
    [63 * 60_000, "1h3min"],
    [2 * 60 * 60_000, "2h"],
  ])("reads %i ms as %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});
