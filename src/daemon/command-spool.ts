import fs from "node:fs";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { paths } from "../config/paths.js";
import { getLogger } from "../logger.js";

const logger = getLogger("command-spool");

/** One queued command. `cmd` selects the handler; `args` is its payload. */
export interface SpoolCommand {
  cmd: string;
  args: Record<string, unknown>;
}

export type CommandHandler = (command: SpoolCommand) => void | Promise<void>;

/**
 * Enqueue a command for the running daemon.
 *
 * Writes `<id>.json.tmp` then renames it to `<id>.json`; rename is atomic within
 * a directory, so the daemon's watcher never observes a half-written file. This
 * is deliberately fire-and-forget: a short-lived CLI process enqueues and exits
 * immediately, without waiting for — or even requiring — the daemon to be up.
 *
 * A command left on disk while the daemon is DOWN is treated as stale and
 * discarded at next startup (see CommandSpool.discardStale). So "enqueue while
 * down" means "dropped", by design — these commands are immediate intent, not
 * durable work.
 */
export function enqueueCommand(
  cmd: string,
  args: Record<string, unknown> = {},
  dir: string = paths.spoolDir
): string {
  fs.mkdirSync(dir, { recursive: true });
  const id = uuidv4();
  const finalPath = path.join(dir, `${id}.json`);
  fs.writeFileSync(`${finalPath}.tmp`, JSON.stringify({ cmd, args }));
  fs.renameSync(`${finalPath}.tmp`, finalPath);
  return id;
}

/**
 * Directory-as-queue: one file per command under ~/.cork/spool. The daemon
 * owns a single CommandSpool; a CLI enqueues with `enqueueCommand` above.
 *
 * Consume order is not guaranteed (fs.watch/readdir impose none), which is fine
 * — commands are independent. Delivery is at-most-once: a file is unlinked
 * before its handler runs, so a handler that throws (or a crash mid-handle)
 * drops that command rather than replaying it. That matches the semantics of
 * what travels here (prepare a session, send one message), where a duplicate is
 * worse than a miss.
 */
export class CommandSpool {
  private watcher?: fs.FSWatcher;
  // Filenames currently being consumed — fs.watch may fire several events for
  // one file, and this keeps a later event from double-handling it.
  private inFlight = new Set<string>();

  constructor(
    private handler: CommandHandler,
    private dir: string = paths.spoolDir
  ) {}

  start(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    this.discardStale();
    this.watcher = fs.watch(this.dir, (_event, filename) => {
      if (!filename) return;
      // Only top-level <id>.json files are commands; .tmp is a write in
      // progress.
      if (filename.includes(path.sep) || !filename.endsWith(".json")) return;
      void this.consume(filename);
    });
    logger.info("command spool watching", { dir: this.dir });
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  /**
   * Drop anything left in the queue from a previous run. A command enqueued
   * while the daemon was down is stale by the time it restarts — the group may
   * be abandoned, a queued message long overdue — and replaying it could warm a
   * session for a dead chat or post something out of date. So the backlog (plus
   * any half-written .tmp files) is discarded, never executed.
   */
  private discardStale(): void {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    const stale = entries.filter(
      (f) => f.endsWith(".json") || f.endsWith(".tmp")
    );
    if (stale.length === 0) return;
    logger.warn("discarding stale commands from a previous run", {
      count: stale.length,
      files: stale,
    });
    for (const f of stale) {
      try {
        fs.unlinkSync(path.join(this.dir, f));
      } catch {
        /* already gone */
      }
    }
  }

  private async consume(filename: string): Promise<void> {
    if (this.inFlight.has(filename)) return;
    this.inFlight.add(filename);
    const full = path.join(this.dir, filename);

    let raw: string;
    try {
      raw = fs.readFileSync(full, "utf8");
    } catch {
      // Consumed by an earlier event, or we caught the rename mid-flight.
      this.inFlight.delete(filename);
      return;
    }

    const command = parseCommand(raw);
    if (!command) {
      // Log the content and drop it. Keeping it would either re-fire on the
      // next event or need a quarantine corner nobody reads; what is worth
      // recovering is in the log.
      logger.warn("dropping unparseable command file", { filename, raw });
      try {
        fs.unlinkSync(full);
      } catch {
        /* already gone */
      }
      this.inFlight.delete(filename);
      return;
    }

    // Remove before handling: a handler that throws must not leave a file the
    // next event would re-process.
    try {
      fs.unlinkSync(full);
    } catch {
      /* already gone */
    }
    this.inFlight.delete(filename);

    try {
      await this.handler(command);
    } catch (err) {
      logger.error("command handler failed", { cmd: command.cmd, err });
    }
  }

}

function parseCommand(raw: string): SpoolCommand | undefined {
  try {
    const parsed = JSON.parse(raw) as { cmd?: unknown; args?: unknown };
    if (typeof parsed.cmd !== "string" || !parsed.cmd) return undefined;
    const args =
      parsed.args && typeof parsed.args === "object"
        ? (parsed.args as Record<string, unknown>)
        : {};
    return { cmd: parsed.cmd, args };
  } catch {
    return undefined;
  }
}

/**
 * An answer to one command, for a CLI that waits on it.
 *
 * The spool runs one way, so a command whose caller needs the outcome — the
 * model running `cork link` must know why it was refused — names a result id,
 * and the daemon leaves its answer in `results/<id>.json` for the caller to
 * pick up. The directory sits under the spool, where the watcher, which reads
 * only top-level files, does not see it. The id is a uuid and nothing else,
 * so a command cannot point the daemon at a path of its choosing.
 */
const RESULT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function resultPath(id: string, dir: string): string {
  return path.join(dir, "results", `${id}.json`);
}

export function newResultId(): string {
  return uuidv4();
}

export function writeCommandResult(
  id: unknown,
  result: { ok: boolean; error?: string },
  dir: string = paths.spoolDir
): void {
  if (typeof id !== "string" || !RESULT_ID_RE.test(id)) return;
  try {
    const file = resultPath(id, dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(result));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    logger.warn("could not write command result", { id, err });
  }
}

/** The daemon's answer, once there is one; removed as it is read. */
export function takeCommandResult(
  id: string,
  dir: string = paths.spoolDir
): { ok: boolean; error?: string } | undefined {
  const file = resultPath(id, dir);
  try {
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.rmSync(file, { force: true });
    return result;
  } catch {
    return undefined;
  }
}
