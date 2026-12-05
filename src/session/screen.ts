import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import type { IBufferCell } from "@xterm/headless";
import { TMUX_PREFIX, tmuxLabel } from "./tmux.js";

const execFileAsync = promisify(execFile);
let useTrailingSpaces = true;
let canvasRuntime: Promise<typeof import("@napi-rs/canvas")> | undefined;

interface Screen {
  cols: number;
  rows: number;
  text: string;
  cursor?: { x: number; y: number };
}

export async function captureScreen(key: string): Promise<Screen | undefined> {
  const name = TMUX_PREFIX + key;
  // `=…:` excludes prefix matches. Read geometry and text in one tmux command
  // queue, without attaching a client or asking capture-pane for scrollback.
  const target = `=${name}:`;
  const capture = (keepSpaces: boolean) => execFileAsync("tmux", [
    "-L", tmuxLabel(), "display-message", "-p", "-t", target,
    "#{session_name} #{pane_width} #{pane_height} #{pane_dead} #{cursor_flag} #{cursor_x} #{cursor_y}",
    ";", "capture-pane", "-p", "-e", ...(keepSpaces ? ["-N"] : []), "-t", target,
  ], { encoding: "utf8", timeout: 3_000, maxBuffer: 2 * 1024 * 1024 });
  let stdout: string;
  try {
    const keepSpaces = useTrailingSpaces;
    ({ stdout } = await capture(keepSpaces).catch((err: { stderr?: string }) => {
      // Older tmux releases, including Ubuntu's 3.0a, do not accept -N.
      if (!keepSpaces || !/unknown (?:option -- N|flag -N)/.test(err.stderr ?? "")) throw err;
      useTrailingSpaces = false;
      return capture(false);
    }));
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? "";
    if (/no server running|failed to connect to server|error connecting to .+ \(No such file or directory\)|can't find (session|pane)/.test(stderr)) {
      return undefined;
    }
    throw err;
  }

  const newline = stdout.indexOf("\n");
  if (newline < 0) return undefined;
  const [session, cols, rows, dead, visible, x, y] = stdout.slice(0, newline).split(" ");
  if (session !== name || dead !== "0") return undefined;
  return {
    cols: Number(cols), rows: Number(rows), text: stdout.slice(newline + 1),
    cursor: visible === "1" ? { x: Number(x), y: Number(y) } : undefined,
  };
}

const BG = "#16161a";
const FG = "#d6d6dd";
const ANSI = [
  "#000000", "#cd0000", "#00cd00", "#cdcd00", "#5c5cff", "#cd00cd", "#00cdcd", "#e5e5e5",
  "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff",
];
const CELL_W = 10;
const CELL_H = 20;
const PAD = 8;

function palette(n: number): string {
  if (n < 16) return ANSI[n];
  if (n >= 232) {
    const gray = 8 + (n - 232) * 10;
    return `rgb(${gray},${gray},${gray})`;
  }
  const levels = [0, 95, 135, 175, 215, 255];
  const i = n - 16;
  return `rgb(${levels[Math.floor(i / 36)]},${levels[Math.floor(i / 6) % 6]},${levels[i % 6]})`;
}

function colors(cell: IBufferCell): [string, string] {
  const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
  const fg = cell.isFgRGB() ? hex(cell.getFgColor())
    : cell.isFgPalette() ? palette(cell.getFgColor()) : FG;
  const bg = cell.isBgRGB() ? hex(cell.getBgColor())
    : cell.isBgPalette() ? palette(cell.getBgColor()) : BG;
  return cell.isInverse() ? [bg, fg] : [fg, bg];
}

function loadCanvas(): Promise<typeof import("@napi-rs/canvas")> {
  return canvasRuntime ??= import("@napi-rs/canvas").then((runtime) => {
    // WSL's Linux font manager does not include the host's installed fonts.
    const windowsFonts = "/mnt/c/Windows/Fonts";
    if (process.platform === "linux" && existsSync(windowsFonts)) {
      runtime.GlobalFonts.loadFontsFromDir(windowsFonts);
    }
    runtime.setTextRenderer("system");
    return runtime;
  });
}

export async function renderScreen({ cols, rows, text, cursor }: Screen): Promise<Buffer> {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) ||
      cols < 1 || rows < 1 || cols > 500 || rows > 200 || cols * rows > 40_000) {
    throw new Error("Unsupported pane dimensions");
  }
  const [xterm, { createCanvas }] = await Promise.all([
    import("@xterm/headless"), loadCanvas(),
  ]);
  const { Terminal } = xterm.default ?? xterm;
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  try {
    // capture-pane already inserts physical line breaks, including wrapped rows.
    // Remove its final separator so the last row does not scroll off the image.
    await new Promise<void>((resolve) => term.write(text.replace(/\n$/, "").replaceAll("\n", "\r\n"), resolve));
    const canvas = createCanvas(cols * CELL_W + PAD * 2, rows * CELL_H + PAD * 2);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.textBaseline = "middle";

    const buffer = term.buffer.active;
    const cell = buffer.getNullCell();
    for (let row = 0; row < rows; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const y = PAD + row * CELL_H;
      for (let col = 0; col < cols; col++) {
        if (!line.getCell(col, cell) || !cell.getWidth()) continue;
        const x = PAD + col * CELL_W;
        const width = cell.getWidth() * CELL_W;
        const [fg, bg] = colors(cell);
        if (bg !== BG) {
          ctx.fillStyle = bg;
          ctx.fillRect(x, y, width, CELL_H);
        }
        if (cell.isInvisible()) continue;
        const chars = cell.getChars();
        ctx.fillStyle = fg;
        ctx.globalAlpha = cell.isDim() ? 0.6 : 1;
        if (chars && chars !== " ") {
          ctx.font = `${cell.isItalic() ? "italic " : ""}${cell.isBold() ? "bold " : ""}16px monospace`;
          ctx.fillText(chars, x, y + CELL_H / 2, width);
        }
        if (cell.isUnderline()) ctx.fillRect(x, y + CELL_H - 3, width, 1);
        if (cell.isStrikethrough()) ctx.fillRect(x, y + CELL_H / 2, width, 1);
        ctx.globalAlpha = 1;
      }
    }
    if (cursor && cursor.x >= 0 && cursor.x < cols && cursor.y >= 0 && cursor.y < rows) {
      ctx.strokeStyle = FG;
      ctx.strokeRect(PAD + cursor.x * CELL_W + 0.5, PAD + cursor.y * CELL_H + 0.5, CELL_W - 1, CELL_H - 1);
    }
    return await canvas.encode("png");
  } finally {
    term.dispose();
  }
}
