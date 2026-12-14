import { Resolver } from "node:dns/promises";
import type { getLogger } from "../logger.js";

type Logger = ReturnType<typeof getLogger>;

const INTERVAL_MS = 30_000;
const SLEEP_SKEW_THRESHOLD_MS = 60_000;
const RESTART_THROTTLE_MS = 60_000;
const DNS_PROBE_TIMEOUT_MS = 3_000;

export type ConnectionWatchdogOptions = {
  /** Host whose DNS resolution marks the network as up, e.g. the IM's API host. */
  probeHost: string;
  /** Whether the long-lived connection is currently open. */
  isOpen: () => boolean;
  /** Tear the connection down and open a fresh one. May throw; the error is logged. */
  reconnect: () => Promise<void>;
  logger: Logger;
  /** Label for log lines, e.g. "lark ws". */
  label: string;
};

/**
 * Watches an IM's long-lived connection and rebuilds it when the SDK's own
 * reconnect cannot be trusted: after the machine wakes from sleep, when the
 * SDK has given up and left the connection closed, and when the network comes
 * back after an outage (the old socket is then likely a zombie).
 */
export class ConnectionWatchdog {
  private timer?: NodeJS.Timeout;
  private running = false;
  private lastTick = Date.now();
  private lastRestartAt = 0;
  private netState: "ok" | "down" = "ok";
  private readonly resolver = new Resolver();

  constructor(private readonly options: ConnectionWatchdogOptions) {}

  start(): void {
    this.running = true;
    this.lastTick = Date.now();
    this.scheduleNextTick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNextTick(): void {
    if (!this.running) return;
    this.timer = setTimeout(async () => {
      try {
        await this.tick();
      } catch (err) {
        this.options.logger.warn("watchdog tick error", { err });
      }
      this.scheduleNextTick();
    }, INTERVAL_MS);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    const now = Date.now();
    const skew = now - this.lastTick;
    this.lastTick = now;

    // 1. Wall-clock skew → likely just woke from sleep
    if (skew > SLEEP_SKEW_THRESHOLD_MS) {
      await this.restart("skew", { skewMs: skew });
      return;
    }

    // 2. SDK gave up on its internal reconnect loop
    if (!this.options.isOpen()) {
      await this.restart("not-open");
      return;
    }

    // 3. Network state edge: down → ok (zombie socket likely)
    const dnsOk = await this.probeDns();
    if (this.netState === "down" && dnsOk) {
      this.netState = "ok";
      await this.restart("net-recovered");
      return;
    }
    this.netState = dnsOk ? "ok" : "down";
  }

  private async probeDns(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.resolver.resolve4(this.options.probeHost),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("dns timeout")), DNS_PROBE_TIMEOUT_MS);
        }),
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async restart(reason: string, extra: Record<string, unknown> = {}): Promise<void> {
    const { logger, label } = this.options;
    const now = Date.now();
    if (now - this.lastRestartAt < RESTART_THROTTLE_MS) {
      logger.warn(`${label} restart suppressed by throttle`, { reason, ...extra });
      return;
    }
    this.lastRestartAt = now;
    logger.warn(`restarting ${label}`, { reason, ...extra });
    try {
      await this.options.reconnect();
      logger.info(`${label} restarted`, { reason });
    } catch (err) {
      logger.error(`${label} restart failed`, { reason, err });
    }
  }
}
