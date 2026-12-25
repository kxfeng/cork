import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface TranscriptUsage {
  model: string | null;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/**
 * Path to claude code's per-session JSONL transcript, under
 * ~/.claude/projects/<slug>/<sessionId>.jsonl.
 *
 * The slug must match how Claude Code itself names that directory, which is:
 * take the process's working directory and replace EVERY non-alphanumeric
 * character with `-`. Two things this has to get right, both of which the old
 * `/`-only replace got wrong and which only bite on some machines:
 *
 *   1. Real path, not the symlinked one. cork launches claude with
 *      `cd '<workspace>'`, and Claude derives the slug from `process.cwd()`,
 *      which node resolves through symlinks. So a workspace reached via a
 *      symlinked HOME (e.g. /home/<user> → /data00/home/<user>) is slugged from
 *      the resolved target, and we must resolve it too.
 *   2. Every non-alphanumeric, not just `/`. A `.` in the path — a username like
 *      `first.last`, say — becomes `-` as well.
 *
 * Miss either and the path points at a directory that never exists, so every
 * transcript lookup silently misses: `/status` shows "(no claude session yet)",
 * the reply watcher never fires, and resolveResume decides the session was
 * auto-cleaned and starts a fresh one, losing the conversation.
 */
export function transcriptPath(workspace: string, sessionId: string): string {
  let real = workspace;
  try {
    real = fs.realpathSync(workspace);
  } catch {
    // Workspace not on disk yet (warmed before its dir exists) — the unresolved
    // path is the best guess, and matches whenever there is no symlink involved.
  }
  const slug = real.replace(/[^a-zA-Z0-9]/g, "-");
  return path.join(os.homedir(), ".claude", "projects", slug, `${sessionId}.jsonl`);
}

/**
 * The last `maxBytes` of a transcript, as whole lines. Used to check what claude
 * code recorded in the last moment or two — whether a slash command cork typed
 * into the pane actually registered, most of all.
 *
 * Returns [] when the file is missing: a session whose transcript does not exist
 * yet has recorded nothing, which is the answer callers want.
 */
export function readTranscriptTail(
  workspace: string,
  sessionId: string,
  maxBytes = 256 * 1024
): unknown[] {
  const file = transcriptPath(workspace, sessionId);
  let text: string;
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf-8");
    } finally {
      fs.closeSync(fd);
    }
    // The first line is partial (and possibly mid-UTF8) when we did not start
    // at the beginning of the file.
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
  } catch {
    return [];
  }

  const rows: unknown[] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      // A row still being written. Skipping it is right: the caller is looking
      // for something that will be complete by the next poll anyway.
    }
  }
  return rows;
}

/** What a `/compact` came to, read back from the transcript. */
export type CompactOutcome =
  | { compacted: true; preTokens: number; postTokens: number; durationMs: number }
  /** The command ran and answered, but nothing was compacted — its words. */
  | { compacted: false; said: string };

/**
 * The outcome of a `/compact` typed at `sinceMs` or later, or null while there
 * is none yet.
 *
 * Two records settle it, both measured on a real run. Success writes a
 * `compact_boundary` row carrying the numbers:
 *
 *   {"type":"system","subtype":"compact_boundary",
 *    "compactMetadata":{"trigger":"manual","preTokens":46807,
 *                       "postTokens":2866,"durationMs":6444}, …}
 *
 * and every run, compacted or not, writes the command and then what it said:
 * `<command-name>/compact</command-name>` followed by a
 * `<local-command-stdout>` row. So the boundary answers "it worked", and the
 * output with no boundary before it answers "it ran and said this instead".
 *
 * Read in file order, not by timestamp: the command row carries the time it
 * was typed but is written after the boundary.
 *
 * `trigger: "manual"` keeps an automatic compaction that happens to land in
 * the same window from being reported as the one asked for.
 */
export function readCompactOutcome(
  workspace: string,
  sessionId: string,
  sinceMs: number
): CompactOutcome | null {
  let boundary: { preTokens: number; postTokens: number; durationMs: number } | null = null;
  let sawCommand = false;
  let said: string | null = null;

  for (const raw of readTranscriptTail(workspace, sessionId)) {
    const row = raw as {
      type?: string;
      subtype?: string;
      timestamp?: string;
      compactMetadata?: {
        trigger?: string;
        preTokens?: number;
        postTokens?: number;
        durationMs?: number;
      };
      message?: { content?: unknown };
    };
    if ((Date.parse(row.timestamp ?? "") || 0) < sinceMs) continue;

    if (row.type === "system" && row.subtype === "compact_boundary") {
      const m = row.compactMetadata;
      if (m?.trigger === "manual") {
        boundary = {
          preTokens: m.preTokens ?? 0,
          postTokens: m.postTokens ?? 0,
          durationMs: m.durationMs ?? 0,
        };
      }
      continue;
    }

    if (row.type !== "user") continue;
    const text = rowText(row.message?.content);
    if (text.includes("<command-name>/compact</command-name>")) {
      sawCommand = true;
      continue;
    }
    if (sawCommand && said === null) {
      const out = /<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/.exec(text);
      if (out) said = out[1].replace(/\x1b\[[0-9;]*m/g, "").trim();
    }
  }

  if (boundary) return { compacted: true, ...boundary };
  if (said !== null) return { compacted: false, said };
  return null;
}

/** A user row's text, whether claude stored it as a string or as blocks. */
function rowText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : ""))
    .join("\n");
}

/**
 * The model that served this session's most recent turn, as claude wrote it.
 *
 * An API id — "claude-opus-5", "claude-fable-5-1" — not the name the picker
 * shows, and it does not carry the long-context variant: a session on
 * "Opus 5 (1M context)" records plain "claude-opus-5" (measured). So this is
 * the fallback, used when the pane has no `/model` result to read; putting an
 * id in front of a person is worse than claude's own label but better than
 * "could not tell", and translating one to the other would mean a table of
 * model names that goes stale with every release.
 *
 * `<synthetic>` rows are claude's own filler, not a turn any model served.
 */
export function lastTranscriptModel(
  workspace: string,
  sessionId: string
): string | null {
  return findLastTranscriptRow<string>(workspace, sessionId, (row) => {
    const r = row as { type?: string; message?: { model?: unknown } };
    if (r?.type !== "assistant") return null;
    const model = r.message?.model;
    if (typeof model !== "string" || !model || model.startsWith("<")) return null;
    return model;
  });
}

/**
 * The LAST assistant message that carried a `message.usage` block. That row
 * reflects the tokens actually loaded into context for the most recent model
 * turn — which is what Claude Code's `/context` view shows. Returns null if the
 * file is missing or has no usage.
 *
 * Read from the end, not streamed from the start: a long-running session's
 * transcript reaches hundreds of MB (265MB measured), and parsing every line
 * of it made the status call take 1.7s for one number near the bottom.
 */
export async function readLatestUsage(
  workspace: string,
  sessionId: string
): Promise<TranscriptUsage | null> {
  return findLastTranscriptRow<TranscriptUsage>(workspace, sessionId, (row) => {
    const msg = (row as { message?: unknown })?.message as
      | { usage?: unknown; model?: unknown }
      | undefined;
    if (!msg || typeof msg !== "object") return null;
    const usage = msg.usage as Record<string, number> | undefined;
    if (!usage || typeof usage !== "object") return null;
    // Claude Code synthesizes assistant rows for API errors and they carry a
    // usage block too. Taking one as "latest" would report `<synthetic>` as the
    // model and size the context window off a name that isn't a model.
    if (msg.model === "<synthetic>") return null;
    return {
      model: typeof msg.model === "string" ? msg.model : null,
      inputTokens: usage.input_tokens || 0,
      cacheCreationTokens: usage.cache_creation_input_tokens || 0,
      cacheReadTokens: usage.cache_read_input_tokens || 0,
    };
  });
}

/**
 * Parse a modern model id into family and version. Handles both the two-part
 * form (`claude-opus-4-7`) and the one-part form the 5 series uses
 * (`claude-opus-5`), and tolerates the `[1m]` suffix and date suffixes.
 * Returns null for pre-4 ids like `claude-3-5-sonnet-20241022`, whose family
 * and version are swapped.
 */
function parseModelId(
  modelId: string
): { family: string; major: number; minor: number } | null {
  const m = modelId.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/i);
  if (!m) return null;
  return {
    family: m[1].toLowerCase(),
    major: Number(m[2]),
    minor: m[3] ? Number(m[3]) : 0,
  };
}

/** A model's series and its version within it: `claude-opus-5-5` → opus 5.5, `gpt-6.2-sol` → sol 6.2. */
export function modelSeries(modelId: string): { family: string; major: number; minor: number } | null {
  const gpt = modelId.match(/^gpt-(\d+)(?:\.(\d+))?-([a-z].*)$/i);
  if (gpt) return { family: `gpt-${gpt[3].toLowerCase()}`, major: Number(gpt[1]), minor: Number(gpt[2] ?? 0) };
  return parseModelId(modelId);
}

/** Pretty model id (`claude-opus-4-7` → `Opus 4.7`, `claude-opus-5` → `Opus 5`, `gpt-6.3-astra` → `GPT-6.3-Astra`). */
export function formatModelName(modelId: string | null): string {
  if (!modelId) return "(unknown)";
  // `gpt-6.3-astra` → `GPT-6.3-Astra`
  if (/^gpt-/i.test(modelId)) {
    return modelId
      .split("-")
      .map((w, i) => (i === 0 ? "GPT" : w.charAt(0).toUpperCase() + w.slice(1)))
      .join("-");
  }
  const parsed = parseModelId(modelId);
  if (!parsed) return modelId;
  const { family, major, minor } = parsed;
  const name = family.charAt(0).toUpperCase() + family.slice(1);
  return minor > 0 ? `${name} ${major}.${minor}` : `${name} ${major}`;
}

/**
 * Default context window in tokens, guessed from the model id.
 *
 * 1M is the default because that is where models have been heading; the 200K
 * cases are listed instead, so a model newer than this code reads as 1M rather
 * than as the smallest window we know of.
 *
 * This is a guess, and knowingly so. Claude Code runs a model in either a base
 * or a `[1m]` variant, but strips that suffix before writing `message.model`
 * to the transcript — the two are indistinguishable by the time we read them.
 * The authoritative number is `context_window.context_window_size` in the
 * statusLine hook payload, which cork does not subscribe to. Being off on a
 * percentage in a status line is not worth that plumbing.
 */
export function contextWindowFor(modelId: string | null): number {
  if (!modelId) return 200_000;
  const parsed = parseModelId(modelId);
  if (!parsed) return 200_000; // pre-4 ids: `claude-3-5-sonnet-…`
  const { family, major } = parsed;
  if (major >= 5) return 1_000_000;
  // Within the 4 series only opus is 1M — sonnet tops out at 4.6, which is not,
  // and no haiku is.
  if (family === "opus") return 1_000_000;
  return 200_000;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    return n % 1_000_000 === 0 ? `${n / 1_000_000}M` : `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}


/**
 * The newest row `pick` accepts, searching backwards from the end of the
 * transcript.
 *
 * This is how claude itself recovers a goal on resume — its own restore reads
 * the whole conversation and walks it from the last message back, stopping at
 * the first `goal_status` it finds. Cork has to answer the same question after
 * a daemon restart, and reading a fixed window from the end does not: measured
 * across the real transcripts on this machine, the gap between two
 * `goal_status` rows runs to 5.6MB and a single row can be 780KB, so the
 * answer is routinely nowhere near the last 256KB.
 *
 * Reading backwards in chunks costs what it has to and no more — a session
 * whose last row is a `goal_status` reads one chunk. Only rows are parsed, and
 * only until one is accepted, so the usual case parses a handful of lines
 * rather than a file. Measured on a 3.9MB transcript whose answer was 700KB
 * from the end: 0.6ms.
 *
 * Returns null when the file is missing, unreadable, or holds no such row.
 */
export function findLastTranscriptRow<T>(
  workspace: string,
  sessionId: string,
  pick: (row: unknown) => T | null,
  chunkBytes = 1024 * 1024
): T | null {
  const file = transcriptPath(workspace, sessionId);
  let size: number;
  let fd: number;
  try {
    size = fs.statSync(file).size;
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }

  try {
    let end = size;
    // The first line of a chunk is cut in half by the chunk boundary; it
    // belongs to the block being read next, which sits before it in the file.
    // Carried as bytes rather than text, so a split multi-byte character is
    // rejoined rather than decoded twice into replacement characters.
    let carry = Buffer.alloc(0);

    while (end > 0) {
      const start = Math.max(0, end - chunkBytes);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const block = Buffer.concat([buf, carry]);

      let body = block;
      if (start > 0) {
        const nl = block.indexOf(0x0a);
        if (nl < 0) {
          // No line break in the whole block: it is the middle of one very
          // long row. Keep it and widen the window.
          carry = block;
          end = start;
          continue;
        }
        carry = block.subarray(0, nl);
        body = block.subarray(nl + 1);
      }

      const lines = body.toString("utf-8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let row: unknown;
        try {
          row = JSON.parse(line);
        } catch {
          continue; // a row claude was still writing, or not JSON at all
        }
        const hit = pick(row);
        if (hit !== null && hit !== undefined) return hit;
      }
      end = start;
    }
  } catch {
    return null; // a read that fails mid-way answers nothing, not "no goal"
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

/**
 * When the session last took part in the conversation: the newest `user` or
 * `assistant` row with a timestamp — every model output and tool call, every
 * tool result, message and notification is one. Not the file's mtime: claude
 * writes bookkeeping rows as it exits (`last-prompt`, `cost-state`,
 * `bridge-session`…), so a restart that ends an idle session freshens every
 * live transcript, and every session used to be woken.
 */
export function lastConversationAt(workspace: string, sessionId: string): number {
  return (
    findLastTranscriptRow(workspace, sessionId, (row) => {
      const r = row as { type?: unknown; timestamp?: unknown };
      if (r.type !== "user" && r.type !== "assistant") return null;
      const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
      return Number.isFinite(at) ? at : null;
    }) ?? 0
  );
}
