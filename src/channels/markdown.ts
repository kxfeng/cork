import fs from "node:fs";

/** A local image the model referenced, and where in the text it sat. */
export interface ImageRef {
  /** Absolute path on disk. */
  path: string;
  alt: string;
  /** String offsets of the whole `![...](path)` token. */
  start: number;
  end: number;
}

/**
 * Half-open ranges covering fenced blocks and inline code. Anything inside is
 * illustrative — a model explaining `![](x.png)` must not have that turn into a
 * real upload — so image extraction skips these entirely.
 */
export function scanCodeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  // Fenced blocks: ``` or ~~~, closed by a matching fence or by end of text.
  const fence = /^[ \t]*(`{3,}|~{3,})/gm;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text))) {
    const marker = m[1][0];
    const len = m[1].length;
    const open = m.index;
    const closer = new RegExp(`^[ \\t]*${marker === "`" ? "`" : "~"}{${len},}[ \\t]*$`, "gm");
    closer.lastIndex = fence.lastIndex;
    const close = closer.exec(text);
    const end = close ? close.index + close[0].length : text.length;
    ranges.push([open, end]);
    fence.lastIndex = end;
  }

  // Inline code spans, ignoring any that fall inside a fenced block above.
  const inline = /`+[^`\n]*`+/g;
  while ((m = inline.exec(text))) {
    const at = m.index;
    if (!ranges.some(([s, e]) => at >= s && at < e)) {
      ranges.push([at, at + m[0].length]);
    }
  }

  return ranges;
}

const IMAGE_TOKEN = /!\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]+)\s*\)/g;

/**
 * Local images referenced as `![](path)`, in document order.
 *
 * Deliberately conservative — a reference is only returned when it is outside
 * code AND names a file that exists. That drops URLs and illustrative paths
 * without needing to reason about intent, and means a miss degrades to plain
 * text rather than to a failed send.
 */
/** Why a reference outside code was not turned into an upload. */
export type SkipReason = "remote" | "relative" | "missing";

export interface ImageScan {
  refs: ImageRef[];
  /** Skipped references, so a reply that silently lost an image can be traced. */
  skipped: Array<{ path: string; alt: string; reason: SkipReason; start: number; end: number }>;
}

export function scanImages(text: string): ImageScan {
  const code = scanCodeRanges(text);
  const refs: ImageRef[] = [];
  const skipped: ImageScan["skipped"] = [];

  IMAGE_TOKEN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMAGE_TOKEN.exec(text))) {
    const start = m.index;
    if (code.some(([s, e]) => start >= s && start < e)) continue; // illustrative
    let before = start;
    while (before > 0 && text[before - 1] === "\\") before--;
    if ((start - before) % 2) continue; // escaped `!`

    // `![](<path with spaces>)` is legal markdown; strip the angle brackets.
    const alt = m[1];
    let path = m[2];
    if (path.startsWith("<") && path.endsWith(">")) path = path.slice(1, -1);

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
      skipped.push({ path, alt, reason: "remote", start, end: start + m[0].length });
      continue;
    }

    // Absolute only. A relative path would resolve against the daemon's cwd
    // ("/" under launchd), not the session's workspace where the model wrote
    // the file — so it would either silently miss or, worse, match an unrelated
    // file of the same name. Leaving it as text is the honest outcome.
    if (!path.startsWith("/")) {
      skipped.push({ path, alt, reason: "relative", start, end: start + m[0].length });
      continue;
    }

    try {
      if (!fs.statSync(path).isFile()) {
        skipped.push({ path, alt, reason: "missing", start, end: start + m[0].length });
        continue;
      }
    } catch {
      skipped.push({ path, alt, reason: "missing", start, end: start + m[0].length });
      continue;
    }

    refs.push({ path, alt, start, end: start + m[0].length });
  }

  return { refs, skipped };
}

export function extractImageRefs(text: string): ImageRef[] {
  return scanImages(text).refs;
}
