import fs from "node:fs";
import type { HistoryItem } from "../agent/history.js";

/**
 * A page of a session's conversation, read back out of the agent's own log.
 * What a row of that log means is the agent's to say (AgentBackend.historyItems);
 * this only pages through the file.
 */
export type RowParser = (row: Record<string, unknown>) => HistoryItem[];

export interface HistoryPage {
  /** Oldest first, as they are to be drawn. */
  items: HistoryItem[];
  /** Byte offset to pass back as `before` for the page above this one. */
  before: number;
  /** Nothing older is left. */
  done: boolean;
}

/** Bytes read from the file per step backwards. */
const CHUNK = 512 * 1024;
/**
 * Bytes one request may scan before answering with what it found. A stretch of
 * a long run can be megabytes of tool output with no message in it; the page
 * then comes back short and the view asks again, instead of one request
 * reading half the file.
 */
const MAX_SCAN = 8 * 1024 * 1024;

/**
 * The `limit` newest items older than byte offset `before` (the end of the
 * file when absent), each row read by `parse`.
 *
 * Reads backwards from `before` in chunks and stops as soon as it has enough,
 * so opening a session costs the size of its last page, not of its history: a
 * transcript runs to a hundred megabytes on a session a few weeks old, and
 * reading that from the top on every open would be the delay itself.
 */
export function readHistoryPage(
  file: string,
  parse: RowParser,
  opts: { before?: number; limit?: number; maxScan?: number; chunk?: number } = {}
): HistoryPage {
  const limit = Math.max(1, opts.limit ?? 40);
  const maxScan = opts.maxScan ?? MAX_SCAN;
  const chunkSize = Math.max(1, opts.chunk ?? CHUNK);

  let fd: number;
  let size: number;
  try {
    fd = fs.openSync(file, "r");
    size = fs.fstatSync(fd).size;
  } catch {
    return { items: [], before: 0, done: true };
  }

  try {
    let pos = Math.min(opts.before ?? size, size);
    const end = pos;
    // Newest first while collecting; reversed once at the end.
    const found: HistoryItem[] = [];
    // The head of a line whose start is in a chunk not read yet.
    let carry = Buffer.alloc(0);
    // Start offset of the oldest whole line consumed: where the next page
    // begins. Stays at `end` until a line is consumed.
    let cursor = end;

    while (pos > 0 && found.length < limit && end - pos < maxScan) {
      const start = Math.max(0, pos - chunkSize);
      const chunk = Buffer.alloc(pos - start);
      fs.readSync(fd, chunk, 0, chunk.length, start);
      const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;

      // Every newline in buf ends a line we now hold in full; the bytes before
      // the first one are only whole when this chunk reaches the file's start.
      let lineEnd = buf.length;
      for (let i = buf.length - 1; i >= -1; i--) {
        if (i >= 0 && buf[i] !== 0x0a) continue;
        if (i < 0 && start > 0) break; // partial head: carried into the next chunk
        const lineStart = i + 1;
        if (lineEnd > lineStart) {
          const items = rowItems(buf.subarray(lineStart, lineEnd), parse);
          for (let k = items.length - 1; k >= 0; k--) found.push(items[k]);
        }
        cursor = start + lineStart;
        lineEnd = i;
        if (found.length >= limit) break;
      }

      if (found.length >= limit) break;
      carry = start > 0 ? Buffer.from(buf.subarray(0, Math.max(0, lineEnd))) : Buffer.alloc(0);
      pos = start;
    }

    return { items: found.reverse(), before: cursor, done: cursor === 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/** The items one row contributes, in order. Unparseable rows give none. */
export function rowItems(raw: Buffer | string, parse: RowParser): HistoryItem[] {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(raw.toString()) as Record<string, unknown>;
  } catch {
    return []; // a row still being written, or not JSON at all
  }
  if (!row || typeof row !== "object") return [];
  return parse(row);
}
