import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ resolve4: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  Resolver: class {
    resolve4 = dns.resolve4;
  },
}));

import { ConnectionWatchdog } from "../src/channels/watchdog.js";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function watchdog(open = true) {
  const state = { open };
  const reconnect = vi.fn(async () => {});
  const dog = new ConnectionWatchdog({
    probeHost: "example.com",
    isOpen: () => state.open,
    reconnect,
    logger: logger as never,
    label: "test socket",
  });
  return { dog, state, reconnect };
}

beforeEach(() => {
  vi.useFakeTimers();
  dns.resolve4.mockReset().mockResolvedValue(["1.2.3.4"]);
});
afterEach(() => vi.useRealTimers());

describe("ConnectionWatchdog", () => {
  it("leaves a healthy connection alone", async () => {
    const { dog, reconnect } = watchdog();
    await dog.tick();
    await dog.tick();
    expect(reconnect).not.toHaveBeenCalled();
  });

  it("reconnects when the connection is not open, throttled to once a minute", async () => {
    const { dog, reconnect } = watchdog(false);
    await dog.tick();
    await dog.tick();
    expect(reconnect).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    await dog.tick();
    vi.advanceTimersByTime(31_000);
    await dog.tick();
    expect(reconnect).toHaveBeenCalledTimes(2);
  });

  it("reconnects after the clock jumps, as after sleep", async () => {
    const { dog, reconnect } = watchdog();
    vi.advanceTimersByTime(5 * 60_000);
    await dog.tick();
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it("reconnects once when DNS comes back after an outage", async () => {
    const { dog, reconnect } = watchdog();
    dns.resolve4.mockRejectedValue(new Error("EAI_AGAIN"));
    await dog.tick();
    await dog.tick();
    expect(reconnect).not.toHaveBeenCalled();
    dns.resolve4.mockResolvedValue(["1.2.3.4"]);
    await dog.tick();
    await dog.tick();
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it("logs a failed reconnect and keeps going", async () => {
    const { dog, reconnect } = watchdog(false);
    reconnect.mockRejectedValueOnce(new Error("offline"));
    await dog.tick();
    expect(logger.error).toHaveBeenCalledWith("test socket restart failed", expect.anything());
  });
});
