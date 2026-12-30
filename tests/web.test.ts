import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { claudeHistoryItems } from "../src/agent/claude-history.js";
import { execSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The web page drives an agent that runs commands on this machine, so these
 * auth tests are load-bearing, not hygiene.
 *
 * The token is the gate, always — loopback is not an authentication story, since
 * a reverse proxy can republish the port and a proxied caller can assert any
 * Host/Origin it likes. The Origin / Sec-Fetch-Site checks are the second layer:
 * they stop a page the user merely *visits* from driving the server through their
 * browser.
 *
 * Runs against its own CORK_DIR and its own tmux server (CORK_TMUX_LABEL) so it
 * can never touch the user's live sessions.
 */
// An opaque session id, the way the store names one. The chat it serves is
// stated in the meta below, not in the id.
const KEY = "web-test-session";
/**
 * A fresh tmux server per test, for the same reason each gets a fresh port.
 *
 * `kill-server` in afterEach returns before the server is gone, so the next
 * test's `new-session` could reach a server on its way out and fail with
 * "server exited unexpectedly" — which surfaced as whichever test happened to
 * run next, and read as a bug in the code under test. A label nothing else has
 * used has no such server to race with.
 */
let labelSeq = 0;
let LABEL = "corktest-web-0";

/**
 * A fresh port per server, rather than one port rebound by every test.
 *
 * fetch() pools connections per origin and the pool outlives a test. Reusing
 * one port meant a socket opened against the server a previous test stopped
 * could be handed to the next test's request, which then died on the RST as
 * ECONNRESET — a failure that read as a bug in the code under test. A distinct
 * origin has an empty pool, so there is nothing stale to hand out.
 *
 * Measured, not assumed: roughly one full-suite run in seven failed this way
 * before, and one in thirty-five after. That is a real reduction and not a
 * cure — the surviving failure was never captured, so whether it shares this
 * cause is unknown.
 */
let PORT = 7788;
let SELF = `http://127.0.0.1:${PORT}`;

let dir: string;
let server: { start(): Promise<void>; stop(): Promise<void>; url(): string };

const api = (p: string) => `${SELF}${p}`;

/** Raw request so we can forge Host/Origin — fetch() ignores both. */
function rawGet(headers: Record<string, string>, pathQ: string): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(PORT, "127.0.0.1", () => {
      const h = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n");
      c.write(`GET ${pathQ} HTTP/1.1\r\n${h}\r\nConnection: close\r\n\r\n`);
    });
    let b = "";
    c.on("data", (d) => (b += d));
    c.on("end", () => resolve(b.split("\r\n")[0]));
    c.on("error", () => resolve("ERROR"));
  });
}

/** Like rawGet, but returns the whole response head so headers can be asserted. */
function rawFull(headers: Record<string, string>, pathQ: string): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(PORT, "127.0.0.1", () => {
      const h = Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n");
      c.write(`GET ${pathQ} HTTP/1.1\r\n${h}\r\nConnection: close\r\n\r\n`);
    });
    let b = "";
    c.on("data", (d) => (b += d));
    c.on("end", () => resolve(b));
    c.on("error", () => resolve("ERROR"));
  });
}

let token: string;

async function startServer(cfg: Record<string, unknown> = {}, sessions?: unknown) {
  vi.resetModules(); // paths.ts / tmux.ts read their env at import time
  PORT += 1;
  SELF = `http://127.0.0.1:${PORT}`;
  const { WebServer } = await import("../src/web/server.js");
  // No session manager: the routes under test read the store directly, which is
  // also the shape the daemon presents for a session it has not loaded.
  server = new WebServer({ port: PORT, ...cfg } as never, sessions as never);
  await server.start();
  token = new URL(server.url()).searchParams.get("token")!;
}

/** Headers a browser would send for our page's own fetch. */
const ours = (extra: Record<string, string> = {}) => ({
  Origin: SELF,
  "Sec-Fetch-Site": "same-origin",
  ...extra,
});

/** The Bearer header the page attaches to every API call, read from localStorage. */
const auth = (extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${token}`,
  ...extra,
});

describe("web terminal", () => {
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-web-test-"));
    process.env.CORK_DIR = dir;
    LABEL = `corktest-web-${++labelSeq}`;
    process.env.CORK_TMUX_LABEL = LABEL;
    fs.mkdirSync(path.join(dir, "sessions", KEY), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "sessions", KEY, "session.json"),
      JSON.stringify({
        sessionId: "s1",
        channel: "test",
        chatId: "web-chat",
        chatType: "p2p",
        chatName: "Web Chat",
        workspace: "/tmp",
        createdAt: new Date().toISOString(),
        lastActiveAt: new Date().toISOString(),
        lastMessagePreview: "",
        claudeSessionStarted: true,
        mentionRequired: false,
      })
    );
  });

  afterEach(async () => {
    await server?.stop();
    try {
      execSync(`tmux -L ${LABEL} kill-server 2>/dev/null`);
    } catch {
      /* no server */
    }
    delete process.env.CORK_DIR;
    delete process.env.CORK_TMUX_LABEL;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("authenticates, validates and reports conflicts when switching agents", async () => {
    const switchAgent = vi.fn().mockResolvedValueOnce("Busy").mockResolvedValueOnce(undefined);
    await startServer({}, { switchAgent });
    const post = (agent: string, headers = auth(ours())) => fetch(api("/api/session/agent"), {
      method: "POST", headers, body: JSON.stringify({ session: KEY, agent }),
    });
    expect((await post("codex", ours())).status).toBe(401);
    expect((await post("unknown")).status).toBe(400);
    expect(switchAgent).not.toHaveBeenCalled();
    expect((await post("codex")).status).toBe(409);
    expect((await post("codex")).status).toBe(204);
    expect(switchAgent).toHaveBeenCalledWith(KEY, "codex");
  });

  describe("images the conversation names", () => {
    it("serves a local image with the token, and nothing that is not an image", async () => {
      await startServer();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-img-"));
      const png = path.join(dir, "a.png");
      fs.writeFileSync(png, "PNGDATA");
      fs.writeFileSync(path.join(dir, "secret.txt"), "no");
      const get = (p: string, h = auth()) => fetch(`${SELF}/api/image?path=${encodeURIComponent(p)}`, { headers: h });
      expect((await fetch(`${SELF}/api/image?path=${encodeURIComponent(png)}`)).status).toBe(401);
      const ok = await get(png);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect(await ok.text()).toBe("PNGDATA");
      expect((await get(path.join(dir, "secret.txt"))).status).toBe(400);
      expect((await get("a.png")).status).toBe(400);
      expect((await get(path.join(dir, "none.png"))).status).toBe(404);
      fs.rmSync(dir, { recursive: true });
    });
  });

  describe("composer", () => {
    it("saves an uploaded image where the channels keep theirs, and only an image", async () => {
      await startServer();
      expect((await fetch(`${SELF}/api/upload`, { method: "POST", headers: { "content-type": "image/png" }, body: "x" })).status).toBe(401);
      const r = await fetch(`${SELF}/api/upload`, { method: "POST", headers: auth({ "content-type": "image/png" }), body: "PNGDATA" });
      expect(r.status).toBe(200);
      const { path: saved } = await r.json();
      expect(saved).toMatch(/cork-media\/web_\d+_[0-9a-f]{8}\.png$/);
      expect(fs.readFileSync(saved, "utf8")).toBe("PNGDATA");
      fs.rmSync(saved);
      const bad = await fetch(`${SELF}/api/upload`, { method: "POST", headers: auth({ "content-type": "text/plain" }), body: "x" });
      expect(bad.status).toBe(415);
    });

    it("reads and changes a session's model, effort and permission mode", async () => {
      const calls: string[] = [];
      const settings = { models: [{ id: "opus", label: "claude-opus" }], model: "opus", efforts: ["low", "high"], effort: "high", permissionModes: ["default", "plan"], permissionMode: "default" };
      const sessions = {
        getSessionByKey: () => undefined,
        sessionSettings: async () => settings,
        switchModel: async (_k: string, m: string) => (calls.push(`model ${m}`), { ok: true }),
        setEffort: async (_k: string, e: string) => (calls.push(`effort ${e}`), { ok: false, reason: "no such effort" }),
        setPermissionMode: async (_k: string, m: string) => (calls.push(`mode ${m}`), { ok: true }),
      };
      await startServer({}, sessions);
      const got = await (await fetch(`${SELF}/api/session/settings?session=${KEY}`, { headers: auth() })).json();
      expect(got.settings).toEqual(settings);
      const r = await fetch(`${SELF}/api/session/settings`, {
        method: "POST",
        headers: auth({ "content-type": "application/json" }),
        body: JSON.stringify({ session: KEY, model: "opus", effort: "max", permissionMode: "plan" }),
      });
      const body = await r.json();
      expect(calls).toEqual(["model opus", "effort max", "mode plan"]);
      expect(body.error).toBe("no such effort");
    });
  });

  describe("live events", () => {
    it("streams what the agent is doing, and when its log grew, behind the token", async () => {
      const { EventEmitter } = await import("node:events");
      const log = path.join(dir, "agent-log.jsonl");
      fs.writeFileSync(log, "");
      let tasks: unknown[] = [];
      const sessions = Object.assign(new EventEmitter(), {
        getSessionByKey: () => undefined,
        liveActivity: () => ({ state: "busy" }),
        transcriptOf: async () => log,
        backgroundTasks: () => ({ tasks }),
        refreshTasks: async () => {},
      });
      await startServer({}, sessions);
      expect((await fetch(`${SELF}/api/session/events?session=${KEY}`)).status).toBe(401);

      const ctl = new AbortController();
      const r = await fetch(`${SELF}/api/session/events?session=${KEY}`, { headers: auth(), signal: ctl.signal });
      expect(r.headers.get("content-type")).toBe("text/event-stream");
      const reader = r.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const next = async () => {
        while (!buf.includes("\n\n")) buf += dec.decode((await reader.read()).value, { stream: true });
        const i = buf.indexOf("\n\n");
        const ev = JSON.parse(buf.slice(6, i));
        buf = buf.slice(i + 2);
        return ev;
      };
      expect(await next()).toEqual({ type: "state", state: "busy" });
      expect(await next()).toEqual({ type: "tasks", tasks: [], now: expect.any(Number) });
      tasks = [{ id: "t1", kind: "command", name: "build" }];
      sessions.emit("activity", KEY, "tasks");
      expect(await next()).toMatchObject({ type: "tasks", tasks: [{ id: "t1" }] });
      sessions.emit("activity", "other-key", "output"); // not this session: nothing
      sessions.emit("activity", KEY, "output");
      expect(await next()).toEqual({ type: "output" });
      // The agent's log growing is news too, before the agent says anything.
      await new Promise((res) => setTimeout(res, 50));
      fs.appendFileSync(log, '{"type":"user"}\n');
      expect(await next()).toEqual({ type: "output" });
      ctl.abort();
      await new Promise((res) => setTimeout(res, 50));
      expect(sessions.listenerCount("activity")).toBe(0);
      fs.rmSync(log, { force: true });
    });
  });

  describe("chat history", () => {
    const realHome = process.env.HOME;
    afterEach(() => {
      process.env.HOME = realHome;
    });

    it("pages the session's transcript, newest last, behind the token", async () => {
      // transcriptPath() resolves under os.homedir(), which follows HOME.
      process.env.HOME = dir;
      const proj = path.join(dir, ".claude", "projects", fs.realpathSync("/tmp").replace(/[^a-zA-Z0-9]/g, "-"));
      fs.mkdirSync(proj, { recursive: true });
      const row = (text: string) =>
        JSON.stringify({ type: "user", message: { role: "user", content: text } });
      fs.writeFileSync(path.join(proj, "s1.jsonl"), ["one", "two", "three"].map(row).join("\n") + "\n");
      // The log's location and how a row reads are the agent's to say (SessionManager.historyOf).
      const file = path.join(proj, "s1.jsonl");
      await startServer({}, { transcriptOf: async () => file, historyOf: async () => ({ file, parse: claudeHistoryItems }), getSessionByKey: () => undefined } as never);

      expect((await fetch(`${SELF}/api/session/history?session=${KEY}`)).status).toBe(401);

      const r = await fetch(`${SELF}/api/session/history?session=${KEY}&limit=2`, { headers: auth() });
      expect(r.status).toBe(200);
      const page = await r.json();
      expect(page.items.map((i: { text: string }) => i.text)).toEqual(["two", "three"]);
      expect(page.done).toBe(false);

      const older = await fetch(
        `${SELF}/api/session/history?session=${KEY}&before=${page.before}`,
        { headers: auth() }
      ).then((x) => x.json());
      expect(older.items.map((i: { text: string }) => i.text)).toEqual(["one"]);
      expect(older.done).toBe(true);
    });

    it("answers 404 for a session it does not know", async () => {
      await startServer();
      const r = await fetch(`${SELF}/api/session/history?session=nope`, { headers: auth() });
      expect(r.status).toBe(404);
    });
  });

  describe("token gate", () => {
    it("puts the token in the URL for the first visit", async () => {
      await startServer();
      expect(new URL(server.url()).searchParams.get("token")).toBeTruthy();
    });

    it("rejects a request with no token", async () => {
      await startServer();
      const r = await fetch(api("/api/sessions"), { headers: ours() });
      expect(r.status).toBe(401);
    });

    it("rejects a wrong token", async () => {
      await startServer();
      const r = await fetch(api(`/api/sessions?token=${"0".repeat(48)}`), {
        headers: ours(),
      });
      expect(r.status).toBe(401);
    });

    it("accepts an Authorization: Bearer token and sets no cookie", async () => {
      await startServer();
      const r = await fetch(api("/api/sessions"), { headers: ours(auth()) });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { sessions: { key: string }[] };
      expect(body.sessions.map((s) => s.key)).toContain(KEY);
      // The whole point of dropping cookies: nothing is ever stored host-wide that
      // another cork on the same host, different port, would then receive.
      expect(r.headers.get("set-cookie")).toBeNull();
    });

    it("serves the HTML shell without a token, so a reload/bookmark loads", async () => {
      // The page authenticates from localStorage after it loads, so the shell
      // itself must be reachable with no credential at all.
      await startServer();
      const line = await rawGet(
        { Host: `127.0.0.1:${PORT}`, "Sec-Fetch-Site": "none" },
        "/"
      );
      expect(line).toContain("200");
    });

  });

  describe("browser provenance (second layer)", () => {
    it("blocks another site's script — hostile Origin", async () => {
      await startServer();
      const line = await rawGet(
        {
          Host: `127.0.0.1:${PORT}`,
          Origin: "http://evil.example.com",
          "Sec-Fetch-Site": "cross-site",
          Authorization: `Bearer ${token}`,
        },
        "/api/sessions"
      );
      expect(line).toContain("403");
    });

    it("blocks a cross-site request even with our Origin and a valid token", async () => {
      // Sec-Fetch-Site is a forbidden header: page script cannot set it, so a
      // cross-site value proves the request did not come from our page.
      await startServer();
      const line = await rawGet(
        {
          Host: `127.0.0.1:${PORT}`,
          Origin: SELF,
          "Sec-Fetch-Site": "cross-site",
          Authorization: `Bearer ${token}`,
        },
        "/api/sessions"
      );
      expect(line).toContain("403");
    });

    it("blocks a forged Host — DNS rebinding defence", async () => {
      await startServer();
      const line = await rawGet(
        { Host: "evil.example.com", "Sec-Fetch-Site": "none" },
        `/api/sessions?token=${token}`
      );
      expect(line).toContain("403");
    });
  });

  /**
   * `ssh -L 6781:localhost:6780` (or any reverse proxy) makes the browser reach
   * cork at one port while cork listens on another. The page then lives at the
   * external port and every fetch it makes carries that port in Host
   * and Origin — not cork's listen port. Two regressions live here:
   *   1. Same-origin must be judged against the browser's port (the Host header),
   *      or every API call from the page is rejected.
   *   2. No cookie is ever set, so a second cork reached at 127.0.0.1 on another
   *      port can never receive this one's token (cookies are not isolated by
   *      port; localStorage, where the page keeps the token, is).
   */
  describe("behind a port forward (ssh -L / reverse proxy)", () => {
    const EXT = 19999; // the external port the browser sees; PORT is what we listen on

    it("still rejects a request whose Origin and Host disagree", async () => {
      // Origin (listen port) ≠ Host (forwarded port): not same-origin, so a page
      // that is not ours cannot slip through just by being on some loopback port.
      await startServer();
      const line = await rawGet(
        {
          Host: `127.0.0.1:${EXT}`,
          Origin: SELF,
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        "/api/sessions"
      );
      expect(line).toContain("403");
    });

    it("accepts a Bearer API call under the forwarded Host, and sets no cookie", async () => {
      await startServer();
      const head = await rawFull(
        {
          Host: `127.0.0.1:${EXT}`,
          Origin: `http://127.0.0.1:${EXT}`,
          "Sec-Fetch-Site": "same-origin",
          Authorization: `Bearer ${token}`,
        },
        "/api/sessions"
      );
      expect(head.split("\r\n")[0]).toContain("200"); // origin judged Host↔Origin, not listen port
      expect(head.toLowerCase()).not.toContain("set-cookie");
    });

    it("ignores cookies entirely — a stray token cookie does not authenticate", async () => {
      // Whatever another cork on this host may have set, cork no longer reads any
      // cookie, so a request carrying one but no Bearer/query token is unauthorized.
      await startServer();
      const line = await rawGet(
        {
          Host: `127.0.0.1:${EXT}`,
          Origin: `http://127.0.0.1:${EXT}`,
          "Sec-Fetch-Site": "same-origin",
          Cookie: `cork_web_token=${token}; cork_web_token_${PORT}=${token}`,
        },
        "/api/sessions"
      );
      expect(line).toContain("401");
    });
  });

  describe("status (/api/session/status)", () => {
    const get = (qs: string, headers: Record<string, string> = {}) =>
      fetch(api(`/api/session/status${qs}`), {
        headers: ours(auth(headers)),
      });

    it("reports the transcript path and rejects a stale session id", async () => {
      const switchAgent = vi.fn();
      await startServer({}, {
        getSessionByKey: () => undefined,
        conversationInfo: async () => ({ transcript: "/tmp/test.jsonl" }),
        switchAgent,
      });
      expect(await (await get(`?session=${KEY}`)).json()).toMatchObject({ sessionId: "s1", transcript: "/tmp/test.jsonl" });
      const r = await fetch(api("/api/session/agent"), {
        method: "POST", headers: auth(ours()),
        body: JSON.stringify({ session: KEY, agent: "codex", ifSessionId: "old" }),
      });
      expect(r.status).toBe(409);
      expect(switchAgent).not.toHaveBeenCalled();
    });

    it("answers for a session the daemon never loaded", async () => {
      // The Info button is reachable for a stopped session, so this has to read
      // the record on disk rather than the manager's in-memory map — which is
      // empty here, exactly as it is after a daemon restart.
      await startServer();
      const r = await get(`?session=${KEY}`);
      expect(r.status).toBe(200);
      const s = await r.json();
      expect(s).toMatchObject({
        key: KEY,
        chatName: "Web Chat",
        channel: "test",
        workspace: "/tmp",
        sessionId: "s1",
      });
      expect(s.agent).toBe("claude");
    });

    it("404s for a key with no record anywhere", async () => {
      await startServer();
      expect((await get("?session=nope")).status).toBe(404);
      expect((await get("")).status).toBe(404);
    });

    it("rejects an unauthenticated read", async () => {
      await startServer();
      const r = await fetch(api(`/api/session/status?session=${KEY}`), {
        headers: ours(), // no token, no cookie
      });
      expect(r.status).toBe(401);
    });

    it("rejects a read from another site", async () => {
      await startServer();
      const r = await get(`?session=${KEY}`, {
        Origin: "http://evil.example.com",
        "Sec-Fetch-Site": "cross-site",
      });
      expect(r.status).toBe(403);
    });
  });
});
