import type { ImageRef, ImageScan } from "../markdown.js";
export { extractImageRefs, scanCodeRanges, scanImages, type ImageRef, type ImageScan, type SkipReason } from "../markdown.js";

/**
 * Wrap skipped references in backticks so Lark leaves them alone.
 *
 * A post's `md` element is rendered by Lark, which parses markdown image syntax
 * itself — so a reference we declined to upload does not survive as text, it
 * becomes "<Image data error>" and the reader learns nothing. Inline code is the
 * one form Lark does not touch (proven by the fenced and inline examples that do
 * survive), so it keeps the path visible and debuggable.
 */
export function escapeSkipped(text: string, scan: ImageScan): string {
  if (scan.skipped.length === 0) return text;
  let out = text;
  // Back to front: earlier offsets stay valid as later ones are rewritten.
  for (const s of [...scan.skipped].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, s.start) + "`" + out.slice(s.start, s.end) + "`" + out.slice(s.end);
  }
  return out;
}

/** One piece of a post message: markdown prose, or an uploaded image. */
export type PostSegment =
  | { kind: "md"; text: string }
  | { kind: "img"; imageKey: string };

/**
 * Split text at the given image references, pairing each with its uploaded key.
 * `keys[i]` corresponds to `refs[i]`; a null key means the upload failed, in
 * which case the original markdown token is kept as text so the reply still
 * carries the reference.
 */
export function buildSegments(
  text: string,
  refs: ImageRef[],
  keys: Array<string | null>
): PostSegment[] {
  const segments: PostSegment[] = [];
  let cursor = 0;

  // Prose either side of a skipped image belongs to one paragraph — appending
  // keeps it that way instead of introducing a paragraph break the model never
  // wrote.
  const addText = (raw: string): void => {
    if (!raw.trim()) return;
    const last = segments[segments.length - 1];
    if (last?.kind === "md") last.text += raw;
    else segments.push({ kind: "md", text: raw });
  };

  refs.forEach((ref, i) => {
    const key = keys[i];
    if (key) {
      addText(text.slice(cursor, ref.start));
      segments.push({ kind: "img", imageKey: key });
    } else {
      // Keep the failed reference inline rather than silently dropping it.
      addText(text.slice(cursor, ref.end));
    }
    cursor = ref.end;
  });

  addText(text.slice(cursor));

  // Trim only at the paragraph edges, so interior spacing survives.
  return segments.map((s) =>
    s.kind === "md" ? { kind: "md" as const, text: s.text.trim() } : s
  );
}
