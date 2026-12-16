import { randomUUID } from "node:crypto";
import type { AgentRequest, RequestAnswer } from "./types.js";

/**
 * Requests waiting on a person, each with the function that hands the answer
 * back to the agent. Shared by the backends so `answer()` and `pending()`
 * behave the same everywhere.
 */
export class PendingRequests {
  private entries = new Map<string, { request: AgentRequest; settle: (a: RequestAnswer) => void }>();
  private seq = 0;

  /** Register a request; resolves with its answer. */
  add(request: Omit<AgentRequest, "id">, onAdded: (r: AgentRequest) => void): Promise<RequestAnswer> {
    // Unique beyond this process: a button on an old card must not answer a
    // newer request that happens to reuse its number.
    const full: AgentRequest = { ...request, id: `r${++this.seq}-${randomUUID().slice(0, 8)}` };
    return new Promise((resolve) => {
      this.entries.set(full.id, { request: full, settle: resolve });
      onAdded(full);
    });
  }

  answer(id: string, answer: RequestAnswer): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    this.entries.delete(id);
    e.settle(answer);
    return true;
  }

  /** Drop a request the agent no longer waits on; true when it was pending. */
  drop(id: string): boolean {
    return this.entries.delete(id);
  }

  list(): AgentRequest[] {
    return [...this.entries.values()].map((e) => e.request);
  }

  /** Cancel everything — the session is going away. */
  cancelAll(): void {
    for (const [id, e] of this.entries) {
      this.entries.delete(id);
      e.settle({ cancel: true });
    }
  }
}

/** An async iterable fed by push(); the Agent SDK reads user turns from it. */
export class InputQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | null = null;
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
    };
  }
}

/** A one-line summary of a tool call's input, for prompts and status lines. */
export function summarizeInput(input: Record<string, unknown>, max = 300): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? input.query;
  const s = typeof pick === "string" ? pick : JSON.stringify(input);
  return s.length > max ? s.slice(0, max) + "…" : s;
}
