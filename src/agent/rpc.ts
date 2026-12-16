/**
 * A JSON-RPC connection to Codex app-server: the managed daemon's control
 * socket (WebSocket over a Unix socket) or a child process on stdio. The wire
 * format is the same on both — JSON-RPC 2.0 without the "jsonrpc" field.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import WebSocket from "ws";

export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export interface RpcEvents {
  /** A notification from the server. */
  notification: [method: string, params: Record<string, unknown>];
  /** A request from the server that wants a response. */
  request: [id: number | string, method: string, params: Record<string, unknown>];
  close: [reason: string];
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number
  ) {
    super(message);
  }
}

export abstract class RpcConnection extends EventEmitter<RpcEvents> {
  private seq = 0;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  protected closed = false;

  protected abstract write(line: string): void;
  abstract close(): void;

  isOpen(): boolean {
    return !this.closed;
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError("connection closed"));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.write(JSON.stringify({ id, method, params }));
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.closed) this.write(JSON.stringify({ method, ...(params === undefined ? {} : { params }) }));
  }

  respond(id: number | string, result: unknown): void {
    if (!this.closed) this.write(JSON.stringify({ id, result }));
  }

  respondError(id: number | string, message: string): void {
    if (!this.closed) this.write(JSON.stringify({ id, error: { code: -32601, message } }));
  }

  protected receive(line: string): void {
    let m: RpcMessage;
    try {
      m = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (m.method !== undefined && m.id !== undefined) {
      this.emit("request", m.id, m.method, m.params ?? {});
    } else if (m.method !== undefined) {
      this.emit("notification", m.method, m.params ?? {});
    } else if (typeof m.id === "number" && this.waiting.has(m.id)) {
      const w = this.waiting.get(m.id)!;
      this.waiting.delete(m.id);
      if (m.error) w.reject(new RpcError(m.error.message ?? "request failed", m.error.code));
      else w.resolve(m.result);
    }
  }

  protected onClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiting.values()) w.reject(new RpcError(`connection closed: ${reason}`));
    this.waiting.clear();
    this.emit("close", reason);
  }
}

/** The managed daemon's control socket. */
export class SocketRpc extends RpcConnection {
  private constructor(private ws: WebSocket) {
    super();
    ws.on("message", (data) => this.receive(String(data)));
    ws.on("close", () => this.onClosed("socket closed"));
    ws.on("error", (err) => this.onClosed(err.message));
  }

  static connect(socketPath: string, timeoutMs = 5000): Promise<SocketRpc> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws+unix://${socketPath}:/`);
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("timed out connecting to the Codex daemon"));
      }, timeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve(new SocketRpc(ws));
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  protected write(line: string): void {
    this.ws.send(line);
  }

  close(): void {
    this.ws.close();
    this.onClosed("closed");
  }
}

/** `codex app-server` as a child process on stdio. */
export class StdioRpc extends RpcConnection {
  private child: ChildProcess;

  constructor(bin: string, args: string[], env?: NodeJS.ProcessEnv) {
    super();
    this.child = spawn(bin, args, { stdio: ["pipe", "pipe", "ignore"], env });
    readline.createInterface({ input: this.child.stdout! }).on("line", (l) => this.receive(l));
    this.child.on("exit", (code) => this.onClosed(`exited (${code})`));
    this.child.on("error", (err) => this.onClosed(err.message));
  }

  protected write(line: string): void {
    this.child.stdin?.write(line + "\n");
  }

  close(): void {
    this.child.kill();
    this.onClosed("closed");
  }
}
