import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { listSessions, loadSession } from "../session/store.js";
import type { SessionManager } from "../session/manager.js";
import { paths } from "../config/paths.js";
import type { WebConfig } from "../config/schema.js";
import { collectStatus } from "../session/status.js";
import { linkedInto } from "../session/links.js";
import { getLogger } from "../logger.js";
import { readHistoryPage } from "./history.js";
import { transcriptPath } from "../session/transcript.js";
import { isAgentKind, type PermissionMode, type RequestAnswer } from "../agent/types.js";

const logger = getLogger("web");
const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Talking to a cork session is equivalent to a shell on this machine, so what
 * gates this server is worth stating plainly.
 *
 * THE TOKEN IS THE GATE. Everything else is defence in depth.
 *
 * It is tempting to argue that a loopback-bound server needs no secret — a peer
 * on 127.0.0.1 is a local process, and a local process could just drive the
 * agent itself anyway. That argument is false, because "reached us on loopback"
 * does not mean "is local": any reverse proxy (nginx, ngrok, cloudflared,
 * ssh -R) can republish this port to the world, and the request that then
 * arrives carries whatever headers the proxy and its client chose. `Host` is
 * routinely rewritten to 127.0.0.1 by proxy configs, and a non-browser caller
 * can simply assert `Origin: http://127.0.0.1:<port>`. So the token is checked
 * on every request, whatever we are bound to.
 *
 * The provenance headers below still earn their place: they are what stops a page
 * the user merely *visits* from driving this server through their browser — a
 * cross-site form POST needs no CORS preflight. Unlike a proxied request,
 * these are set by the browser itself and script cannot forge them (both are
 * forbidden header names):
 *
 *   Origin           — present on every non-GET fetch; ours is
 *                      http://127.0.0.1:<port>, an attacker's is their site.
 *   Sec-Fetch-Site   — none (user typed/bookmarked) | same-origin (our page's
 *                      own request) | cross-site (someone else started it).
 *
 * Host being loopback additionally defeats DNS rebinding: the attacker's name
 * resolves to 127.0.0.1, but the Host header still says evil.com.
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * After the first visit the token is NOT kept in a cookie. Cookies are not
 * isolated by port (RFC 6265 §8.5) — a cookie set for 127.0.0.1 is sent to every
 * server on 127.0.0.1 regardless of port — so two cork servers reached on the same
 * host (say a local one on :6780 and another republished by
 * `ssh -L 6781:localhost:6780`) would each receive the OTHER's token in the Cookie
 * header. That leaks one service's key to another, which we refuse to do.
 *
 * Instead the page keeps the token in localStorage, which IS isolated by origin
 * (port included), and presents it explicitly:
 *   - HTTP APIs: an `Authorization: Bearer <token>` header the page sets from
 *     localStorage. A custom header is never sent cross-origin without CORS, and
 *     localStorage is per-origin, so the token only ever reaches its own server.
 *   - The URL `cork status` prints carries it once as `?token=`, for the page to
 *     store; the page drops it from the address bar.
 * The HTML shell and its assets carry no secrets and are served without a token,
 * so a reload or a bookmark of http://127.0.0.1:<port>/ loads the shell, which
 * then authenticates from localStorage.
 */

/** The port the browser reached us on, read from its Host header. Under an
 *  `ssh -L`/reverse-proxy remap this is the external port, which is exactly what
 *  the Origin the browser sends will carry — not necessarily our listen port. */
function browserPort(hostHeader: string | undefined, fallback: number): number {
  const m = hostHeader?.match(/:(\d+)$/);
  return m ? Number(m[1]) : fallback;
}

/** Read the persisted token, minting one on first use. Kept 0600 — it is a key. */
export function readOrCreateToken(): string {
  const file = path.join(paths.corkDir, "web-token");
  try {
    const existing = fs.readFileSync(file, "utf-8").trim();
    if (existing) return existing;
  } catch {
    /* not created yet */
  }
  const token = crypto.randomBytes(24).toString("hex");
  fs.mkdirSync(paths.corkDir, { recursive: true });
  fs.writeFileSync(file, token + "\n", { encoding: "utf-8", mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return token;
}

/** Constant-time compare so the token cannot be recovered by timing the response. */
function tokenMatches(given: string | null, expected: string): boolean {
  if (!given || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

function hostIsLoopback(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "");
  return LOOPBACK_HOSTS.has(host);
}

/** Pull the token out of an `Authorization: Bearer <token>` header, if present. */
function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1] : null;
}

/**
 * Whether the browser says this request came from our own page (or from the user
 * typing the URL) rather than from another site's script. See LOOPBACK_HOSTS.
 */
function sameOrigin(headers: http.IncomingHttpHeaders, port: number): boolean {
  const origin = headers.origin;
  if (origin) {
    let u: URL;
    try {
      u = new URL(origin);
    } catch {
      return false;
    }
    if (!LOOPBACK_HOSTS.has(u.hostname) || u.port !== String(port)) return false;
  }

  // Sent by every current browser. Absent for curl and friends, which is fine:
  // a local process needs no exploit, it can just run an agent itself.
  const site = headers["sec-fetch-site"];
  if (site && site !== "none" && site !== "same-origin") return false;

  return true;
}

const ASSETS: Record<string, { file: string; type: string }> = {
  "/assets/marked.js": { file: "marked/lib/marked.umd.js", type: "text/javascript" },
};

/** Resolve a bundled asset out of node_modules, wherever cork is installed. */
function assetPath(rel: string): string | null {
  // dist/web/ -> package root is two levels up; also try the source layout.
  for (const root of [path.join(here, "..", ".."), path.join(here, "..", "..", "..")]) {
    const p = path.join(root, "node_modules", rel);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export class WebServer {
  private server: http.Server | null = null;
  private readonly host: string;
  private readonly token: string;

  constructor(
    private config: WebConfig,
    /** Absent in tests that only exercise the HTTP surface; status then reads disk. */
    private sessions?: SessionManager
  ) {
    this.host = config.host ?? "127.0.0.1";
    this.token = readOrCreateToken();
  }

  /** The URL to open once; the page then stashes the token in localStorage. */
  url(): string {
    return `http://${this.host}:${this.config.port}/?token=${this.token}`;
  }

  /** Browser provenance + loopback Host. Defence in depth, not the gate. */
  private originOk(headers: http.IncomingHttpHeaders): boolean {
    // Host is only meaningful as a rebinding defence while we are loopback-bound.
    if (LOOPBACK_HOSTS.has(this.host) && !hostIsLoopback(headers.host)) {
      return false;
    }
    // Same-origin is judged against the port the browser actually used (its Host
    // header), not the port we listen on. Under `ssh -L 6781:localhost:6780` the
    // page lives at 127.0.0.1:6781 and its every fetch carries
    // `Origin: http://127.0.0.1:6781`; comparing that to our listen port (6780)
    // would refuse every call. Host is already required loopback above, so
    // "Origin's port equals Host's port" is a true same-origin test.
    return sameOrigin(headers, browserPort(headers.host, this.config.port));
  }

  /**
   * The gate: a valid token. The page sends it as `Authorization: Bearer <token>`
   * on API calls, read from its localStorage, so a token never leaves its origin.
   * A first visit carries it as `?token=`.
   */
  private tokenOk(url: URL, headers: http.IncomingHttpHeaders): boolean {
    if (tokenMatches(bearerToken(headers.authorization), this.token)) return true;
    return tokenMatches(url.searchParams.get("token"), this.token);
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.config.port, this.host, () => resolve());
    });

    // Logged without the token — a log is no place for a key. `cork status`
    // prints the full URL; the token itself lives in ~/.cork/web-token (0600).
    logger.info("web view listening", {
      url: `http://${this.host}:${this.config.port}/`,
    });
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      // close() only stops accepting — it then waits for every open connection
      // to end. A browser sitting on the page holds a keep-alive socket, so
      // without this `cork restart` stalls until the 5s keepAliveTimeout.
      this.server.closeAllConnections();
    });
    this.server = null;
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (!this.originOk(req.headers)) {
      res.writeHead(403).end("forbidden");
      return;
    }

    // Assets carry no secrets and the page needs them before it can talk to the
    // API at all.
    const asset = ASSETS[url.pathname];
    if (asset) {
      const p = assetPath(asset.file);
      if (!p) {
        res.writeHead(404).end("asset not found");
        return;
      }
      res.writeHead(200, { "content-type": asset.type });
      fs.createReadStream(p).pipe(res);
      return;
    }

    // The HTML shell carries no secrets and must load before any auth can happen:
    // the token lives in the page's localStorage, which only its own JS can read.
    // So it is served without a token, and a reload or bookmark of / just works —
    // the page then authenticates every API call from there.
    if (url.pathname === "/") {
      const html = path.join(here, "public", "index.html");
      if (!fs.existsSync(html)) {
        res.writeHead(500).end("index.html missing from the build");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      fs.createReadStream(html).pipe(res);
      return;
    }

    if (!this.tokenOk(url, req.headers)) {
      res
        .writeHead(401)
        .end("unauthorized — open the URL printed by `cork status`");
      return;
    }

    if (url.pathname === "/api/sessions") {
      const all = listSessions();
      const sessions = all
        // A linked chat's record runs no Claude — there is nothing to open or
        // start. Its conversation is in the session it is linked to, which
        // carries the list so the page can show it has them.
        .filter(({ meta }) => !meta.linkTo)
        .map(({ key, meta }) => ({
          linked: linkedInto(all, key)
            .map((r) => ({ chatId: r.meta.chatId, chatName: r.meta.chatName || r.meta.chatId }))
            .sort((a, b) => a.chatName.localeCompare(b.chatName)),
          key,
          channel: meta.channel ?? "lark",
          chatName: meta.chatName,
          chatType: meta.chatType,
          workspace: meta.workspace,
          lastActiveAt: meta.lastActiveAt,
          isThread: !!meta.threadId,
          agent: meta.agent ?? "claude",
          ...this.liveState(key),
        }))
        .sort((a, b) => {
          if (a.alive !== b.alive) return a.alive ? -1 : 1;
          return (b.lastActiveAt || "").localeCompare(a.lastActiveAt || "");
        });
      res.writeHead(200, { "content-type": "application/json" });
      // defaultWorkspace rides along so the create dialog can prefill it
      // without a second round trip; the page refreshes this list anyway.
      res.end(
        JSON.stringify({
          sessions,
          defaultWorkspace: this.sessions?.defaultWorkspace() ?? "",
        })
      );
      return;
    }

    // What `/status` reports in a chat, as JSON. Falls back to the record on
    // disk when the daemon has not loaded this session: unlike the chat command,
    // the Info button is reachable for a session that is not running, and
    // answering "no session" for one the user can see in the list would be a lie.
    if (url.pathname === "/api/session/status") {
      const key = url.searchParams.get("session") || "";
      const meta = this.sessions?.getSessionByKey(key)?.meta ?? loadSession(key);
      if (!meta) {
        res.writeHead(404).end("no such session");
        return;
      }
      const sessions = this.sessions;
      (sessions ? sessions.conversationInfo(key, meta) : Promise.resolve({ usage: undefined, transcript: undefined }))
        .then((info) => ({ ...collectStatus(key, meta, info.usage), transcript: info.transcript }))
        .then((status) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(status));
        })
        .catch((err) => {
          logger.error("failed to collect status", { key, err });
          res.writeHead(500).end("failed to read session status");
        });
      return;
    }

    // One page of the conversation for the chat view, newest last. `before` is
    // the byte offset the previous page answered with; absent, the page ends at
    // the end of the transcript. Read straight from the agent's own log — Claude's
    // transcript, or the Codex rollout the app-server names (thread/read) —
    // nothing is kept for this by cork, so it works for a session whether or
    // not it is running.
    // What the open session's agent is doing, pushed as it changes (Server-Sent
    // Events): "state" — off / starting / idle / busy / waiting — and "output" when its log grew (a message
    // taken in, text, a tool call), so the page re-reads the history at once. Read with fetch, not EventSource, so the
    // token goes in the Authorization header like every other call.
    if (url.pathname === "/api/session/events") {
      const key = url.searchParams.get("session") || "";
      const sessions = this.sessions;
      if (!sessions) {
        res.writeHead(404).end("no session manager");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      });
      const send = (ev: Record<string, unknown>) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
      send({ type: "state", ...sessions.liveActivity(key) });
      const sendTasks = () => send({ type: "tasks", ...sessions.backgroundTasks(key), now: Date.now() });
      sendTasks();
      // Claude tells a command's output only when asked: ask while someone looks.
      const refresh = () => void sessions.refreshTasks(key).catch(() => {});
      refresh();
      const refreshing = setInterval(refresh, TASK_REFRESH_MS);
      const onActivity = (k: string, kind: "state" | "output" | "tasks") => {
        if (k !== key) return;
        if (kind === "tasks") return sendTasks();
        // An agent that went away takes its tasks along.
        if (kind === "state") sendTasks();
        send(kind === "output" ? { type: "output" } : { type: "state", ...sessions.liveActivity(key) });
      };
      sessions.on("activity", onActivity);
      // The log itself, watched while someone looks: an agent writes a message
      // there well before it says anything about it (Claude: ~0.1s against
      // ~1-2s for its echo, which waits for the model's first reply).
      let watcher: fs.FSWatcher | undefined;
      let watching = "";
      let debounce: NodeJS.Timeout | undefined;
      const watchLog = () => {
        const meta = sessions.getSessionByKey(key)?.meta ?? loadSession(key);
        if (!meta) return;
        sessions
          .transcriptOf(key, meta)
          .then((file) => {
            if (closed || !file || file === watching || !fs.existsSync(file)) return;
            watcher?.close();
            watching = file;
            watcher = fs.watch(file, () => {
              clearTimeout(debounce);
              debounce = setTimeout(() => send({ type: "output" }), 50);
            });
            watcher.on("error", () => {
              watcher?.close();
              watcher = undefined;
              watching = "";
            });
          })
          .catch(() => {});
      };
      let closed = false;
      watchLog();
      // A new session has no log until its first message: look again as it changes.
      const onState = (k: string, kind: string) => {
        if (k === key && kind === "state" && !watching) watchLog();
      };
      sessions.on("activity", onState);
      // Proxies and idle timers drop a silent stream.
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      req.on("close", () => {
        closed = true;
        sessions.off("activity", onActivity);
        sessions.off("activity", onState);
        clearInterval(ping);
        clearInterval(refreshing);
        clearTimeout(debounce);
        watcher?.close();
      });
      return;
    }

    // The end of one background task's output, for its opened row.
    if (url.pathname === "/api/session/task") {
      (this.sessions?.taskOutput(url.searchParams.get("session") || "", url.searchParams.get("id") || "") ?? Promise.resolve(null))
        .then((output) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(output));
        })
        .catch(() => res.writeHead(500).end("failed to read the task's output"));
      return;
    }

    // A local image the conversation names — ![](/abs.png) in the agent's text,
    // a file it sent the user — for the page to show. Images only: what the
    // page asks for comes from a model's words, so nothing else is handed out.
    if (url.pathname === "/api/image" && req.method === "GET") {
      const want = url.searchParams.get("path") || "";
      const type = IMAGE_EXTENSIONS[path.extname(want).toLowerCase()];
      if (!path.isAbsolute(want) || !type) {
        res.writeHead(400).end("not an image path");
        return;
      }
      fs.stat(want, (err, st) => {
        if (err || !st.isFile()) return void res.writeHead(404).end("no such image");
        if (st.size > UPLOAD_MAX_BYTES) return void res.writeHead(413).end("too large");
        res.writeHead(200, { "content-type": type, "cache-control": "private, max-age=3600" });
        fs.createReadStream(want).pipe(res);
      });
      return;
    }

    // An image pasted or dropped into the composer, saved where the channels
    // save theirs; the page puts its path into the message as ![](path), the
    // same form a Lark or Slack image reaches the agent in.
    if (url.pathname === "/api/upload" && req.method === "POST") {
      const ext = IMAGE_TYPES[(req.headers["content-type"] || "").split(";")[0].trim()];
      if (!ext) {
        res.writeHead(415).end("not an image");
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > UPLOAD_MAX_BYTES) {
          res.writeHead(413).end("too large");
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (res.headersSent) return;
        try {
          fs.mkdirSync(MEDIA_DIR, { recursive: true });
          const file = path.join(MEDIA_DIR, `web_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`);
          fs.writeFileSync(file, Buffer.concat(chunks));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ path: file }));
        } catch (err) {
          logger.error("upload failed", { err });
          res.writeHead(500).end("could not save the image");
        }
      });
      return;
    }

    // The settings bar under the composer: model, effort and permission mode of
    // a running session. GET reads them; POST changes any of them, model first
    // (an effort is checked against the model it lands on).
    if (url.pathname === "/api/session/settings") {
      const sessions = this.sessions;
      if (!sessions) {
        res.writeHead(404).end("no session manager");
        return;
      }
      const reply = (key: string, error?: string) =>
        sessions
          .sessionSettings(key)
          .then((settings) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ settings, ...(error ? { error } : {}) }));
          })
          .catch((err) => {
            logger.error("failed to read settings", { key, err });
            res.writeHead(500).end("failed to read settings");
          });
      if (req.method !== "POST") {
        reply(url.searchParams.get("session") || "");
        return;
      }
      readJson<{ session?: string; model?: string; effort?: string; permissionMode?: string }>(req, res, async (msg) => {
        const key = msg.session || "";
        const errors: string[] = [];
        if (msg.model) {
          const r = await sessions.switchModel(key, msg.model);
          if (!r.ok) errors.push(r.reason);
        }
        if (msg.effort) {
          const r = await sessions.setEffort(key, msg.effort);
          if (!r.ok) errors.push(r.reason);
        }
        if (msg.permissionMode) {
          const r = await sessions.setPermissionMode(key, msg.permissionMode as PermissionMode);
          if (!r.ok) errors.push(r.reason);
        }
        reply(key, errors.join("; ") || undefined);
      });
      return;
    }

    if (url.pathname === "/api/session/history") {
      const key = url.searchParams.get("session") || "";
      const meta = this.sessions?.getSessionByKey(key)?.meta ?? loadSession(key);
      if (!meta) {
        res.writeHead(404).end("no such session");
        return;
      }
      const num = (name: string) => {
        const v = url.searchParams.get(name);
        const n = v === null ? NaN : Number(v);
        return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
      };
      const sessions = this.sessions;
      const history = sessions ? sessions.historyOf(key, meta) : Promise.resolve({ file: "", parse: () => [] });
      history
        .then(({ file, parse }) => {
          const page = readHistoryPage(file, parse, {
            before: num("before"),
            limit: Math.min(num("limit") ?? 40, 200),
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(page));
        })
        .catch((err) => {
          logger.error("failed to read history", { key, err });
          res.writeHead(500).end("failed to read the transcript");
        });
      return;
    }

    // Open a session that belongs to no chat. Separate from the
    // lifecycle arm below because it takes a body rather than a key, and
    // answers with the key it minted so the page can select it straight away.
    if (url.pathname === "/api/session/create" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on("end", () => {
        let msg: { name?: string; workspace?: string; agent?: string };
        try {
          msg = JSON.parse(body || "{}");
        } catch {
          res.writeHead(400).end("bad json");
          return;
        }
        if (!this.sessions) {
          res.writeHead(503).end("no session manager");
          return;
        }
        try {
          const { key } = this.sessions.createLocalSession({
            name: msg.name,
            workspace: msg.workspace,
            ...(isAgentKind(msg.agent) ? { agent: msg.agent } : {}),
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ key }));
        } catch (err) {
          logger.error("failed to create local session", { err });
          res.writeHead(500).end(String((err as Error).message || err));
        }
      });
      return;
    }

    // What the agent is waiting on a person for, oldest first.
    if (url.pathname === "/api/session/requests") {
      const key = url.searchParams.get("session") || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ requests: this.sessions?.pendingRequests(key) ?? [] }));
      return;
    }

    // Text typed in the page, and answers to requests: the same calls a chat
    // command makes, so the page needs no rules of its own.
    const typed =
      req.method === "POST" ? url.pathname.match(/^\/api\/session\/(send|answer)$/)?.[1] : undefined;
    if (typed) {
      readJson(req, res, (msg: { session?: string; text?: string; id?: string; answer?: RequestAnswer }) => {
        if (!this.sessions) return void res.writeHead(503).end("no session manager");
        if (!msg.session) return void res.writeHead(400).end("session is required");
        let ok: boolean;
        if (typed === "send") {
          const text = typeof msg.text === "string" ? msg.text.trim() : "";
          if (!text) return void res.writeHead(400).end("text is required");
          ok = this.sessions.sendTyped(msg.session, text);
        } else {
          if (!msg.id || !isAnswer(msg.answer)) return void res.writeHead(400).end("id and answer are required");
          ok = this.sessions.answerRequest(msg.session, msg.id, msg.answer);
        }
        logger.info("web session input", { kind: typed, key: msg.session, ok });
        res.writeHead(ok ? 204 : 409).end(ok ? undefined : typed === "send" ? "no such session" : "no longer waiting");
      });
      return;
    }

    if (url.pathname === "/api/session/agent" && req.method === "POST") {
      readJson<{ session?: string; agent?: string; ifSessionId?: string }>(req, res, async (msg) => {
        if (typeof msg?.session !== "string" || !msg.session || !isAgentKind(msg.agent)) {
          res.writeHead(400).end("A session and valid agent are required.");
          return;
        }
        if (!this.sessions) {
          res.writeHead(503).end("Session manager unavailable.");
          return;
        }
        try {
          if (msg.ifSessionId !== undefined && this.sessions.getSessionByKey(msg.session)?.meta.sessionId !== msg.ifSessionId) {
            res.writeHead(409).end("Conversation changed. Refresh and try again.");
            return;
          }
          const error = await this.sessions.switchAgent(msg.session, msg.agent);
          if (error) res.writeHead(409).end(error);
          else res.writeHead(204).end();
        } catch (err) {
          logger.error("agent switch failed", { err });
          res.writeHead(500).end("Could not switch agents.");
        }
      });
      return;
    }

    // Actions on one session, keyed by name. They differ only in which manager
    // call they make: start brings the agent up (resuming the same
    // conversation), stop ends it but keeps the record, delete ends it and
    // forgets the pairing, rename retitles a local one. None of them touch the
    // chat, and none delete the agent's own record of the conversation.
    const action =
      req.method === "POST"
        ? url.pathname.match(/^\/api\/session\/(start|stop|delete|rename)$/)?.[1]
        : undefined;
    if (action) {
      let body = "";
      req.on("data", (c) => {
        body += c;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on("end", () => {
        let msg: { session?: string; name?: string };
        try {
          msg = JSON.parse(body);
        } catch {
          res.writeHead(400).end("bad json");
          return;
        }
        if (!msg.session) {
          res.writeHead(400).end("session is required");
          return;
        }
        if (action === "rename" && !msg.name?.trim()) {
          res.writeHead(400).end("name is required");
          return;
        }
        if (!this.sessions) {
          res.writeHead(503).end("no session manager");
          return;
        }
        const key = msg.session;
        const ok =
          action === "start"
            ? this.sessions.startSessionByKey(key, { byUser: true })
            : action === "stop"
              ? this.sessions.stopSessionByKey(key)
              : action === "rename"
                ? this.sessions.renameSessionByKey(key, msg.name as string)
                : this.sessions.forgetSessionByKey(key);
        logger.info("web session action", { action, key, ok });
        if (!ok) {
          // Rename also refuses a chat session, whose title the platform owns
          // and overwrites — a distinct answer from "no such session", and one
          // the page cannot get around by hiding its own button.
          res
            .writeHead(action === "rename" ? 409 : 404)
            .end(
              action === "rename"
                ? "only a local session can be renamed"
                : "no such session"
            );
          return;
        }
        res.writeHead(204).end();
      });
      return;
    }

    res.writeHead(404).end("not found");
  }

  /** Whether a session's agent is up, and what it is doing. */
  private liveState(key: string): { alive: boolean; activity?: string } {
    const s = this.sessions?.getSessionByKey(key);
    if (!s || s.state === "inactive") return { alive: false };
    return { alive: true, activity: s.state === "starting" ? "starting" : this.sessions!.sessionActivity(key) };
  }
}

const MEDIA_DIR = path.join(os.tmpdir(), "cork-media");
/** How often a watched session is asked what its running commands have written. */
const TASK_REFRESH_MS = 3_000;

const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

/** What /api/image serves, by extension. */
const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** Read a small JSON body and hand it on; answers 400 itself when it is not JSON. */
function readJson<T>(req: http.IncomingMessage, res: http.ServerResponse, then: (msg: T) => void): void {
  let body = "";
  req.on("data", (c) => {
    body += c;
    if (body.length > 256 * 1024) req.destroy();
  });
  req.on("end", () => {
    let msg: T;
    try {
      msg = JSON.parse(body || "{}") as T;
    } catch {
      res.writeHead(400).end("bad json");
      return;
    }
    then(msg);
  });
}

/** A RequestAnswer from the page, checked for shape. */
function isAnswer(a: unknown): a is RequestAnswer {
  if (!a || typeof a !== "object") return false;
  if ((a as { cancel?: unknown }).cancel === true) return true;
  const answers = (a as { answers?: unknown }).answers;
  return (
    Array.isArray(answers) &&
    answers.every(
      (x) =>
        x &&
        typeof x === "object" &&
        (typeof (x as { text?: unknown }).text === "string" ||
          (Array.isArray((x as { choices?: unknown }).choices) &&
            (x as { choices: unknown[] }).choices.every((c) => Number.isInteger(c) && (c as number) >= 0)))
    )
  );
}
