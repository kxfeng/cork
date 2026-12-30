/**
 * The work an agent runs beside its main turn — background commands,
 * sub-agents, monitors — kept as each backend's events describe it, for the
 * web page to show. What outlives the turn is the point: the agent reads as
 * idle while these still run.
 */

export type TaskKind = "command" | "agent" | "monitor" | "workflow" | "other";

/** One that is running: it leaves the list when it ends. */
export interface BackgroundTask {
  id: string;
  kind: TaskKind;
  name: string;
  /** Epoch ms. Absent: not known (a task found running on reconnect). */
  startedAt?: number;
  /** What it is on now, one line: its last line of output, a sub-agent's last step. */
  note?: string;
  /** When it last said something, epoch ms. Absent: not known. */
  lastOutputAt?: number;
}

export interface BackgroundTasks {
  tasks: BackgroundTask[];
  /** The agent could not say what else is running: `tasks` may miss some. */
  partial?: boolean;
}

export interface TaskOutput {
  /** The end of the output. */
  output: string;
  truncated: boolean;
}

/** Output can arrive line by line; a change is announced at most this often. */
const NOTIFY_EVERY_MS = 500;
const NOTE_MAX = 200;

const firstLine = (s: string) => s.trim().split("\n")[0].trim();

/** The last line of `text` with something in it, cut to a line's length. */
export function lastLine(text: string): string | undefined {
  // Colours and cursor moves mean nothing in a one-line note.
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).filter((l) => l.trim()).pop()?.trim();
  return line ? line.slice(0, NOTE_MAX) : undefined;
}

export class TaskList {
  private tasks = new Map<string, BackgroundTask>();
  private notifyTimer: NodeJS.Timeout | undefined;
  partial = false;

  constructor(private changed: () => void) {}

  get(id: string): BackgroundTask | undefined {
    return this.tasks.get(id);
  }

  list(): BackgroundTask[] {
    return [...this.tasks.values()];
  }

  start(task: BackgroundTask): void {
    this.tasks.set(task.id, { ...task, name: firstLine(task.name).slice(0, NOTE_MAX) || task.kind });
    this.notify();
  }

  update(id: string, patch: Partial<Pick<BackgroundTask, "note" | "lastOutputAt" | "kind">>): void {
    const task = this.tasks.get(id);
    if (!task) return;
    Object.assign(task, patch);
    this.notify();
  }

  end(id: string): void {
    if (this.tasks.delete(id)) this.notify();
  }

  clear(): void {
    this.tasks.clear();
    this.partial = false;
    this.notify();
  }

  setPartial(partial: boolean): void {
    if (this.partial === partial) return;
    this.partial = partial;
    this.notify();
  }

  snapshot(): BackgroundTasks {
    return { tasks: this.list().map((t) => ({ ...t })), ...(this.partial ? { partial: true } : {}) };
  }

  private notify(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      this.changed();
    }, NOTIFY_EVERY_MS);
    this.notifyTimer.unref?.();
  }
}
