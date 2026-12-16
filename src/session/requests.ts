import type { AgentRequest, RequestAnswer } from "../agent/types.js";

/**
 * An AgentRequest as chat text, and `/pick` back into a RequestAnswer.
 *
 * The text form is one renderer; a channel with buttons can render the same
 * request as a card and build the RequestAnswer from the clicks. Both end at
 * SessionManager.answerRequest, so neither knows what an option means.
 */

const DETAIL_MAX = 1500;

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export function formatRequest(r: AgentRequest): string {
  // Detail, questions and options in one code block: what the agent asked is
  // set apart from cork's own words, and the numbers line up.
  const block: string[] = [];
  const detail = r.detail.trim();
  if (detail) block.push(clip(detail, DETAIL_MAX), "");
  const many = r.questions.length > 1;
  r.questions.forEach((q, qi) => {
    if (qi > 0) block.push("");
    // A lone question that only repeats the title says nothing new.
    if (many || q.prompt !== r.title) block.push(many ? `${qi + 1}. ${q.prompt}` : q.prompt);
    q.options.forEach((o, oi) => block.push(`  [${oi + 1}] ${o.label}${o.hint ? ` — ${o.hint}` : ""}`));
    const notes = [
      q.multiSelect ? "pick one or more" : "",
      q.allowsText ? (q.options.length ? "or type your own answer" : "type your answer") : "",
    ].filter(Boolean);
    if (notes.length) block.push(`  (${notes.join(", ")})`);
  });
  while (block.length && !block[block.length - 1]) block.pop();
  const body = block.length ? ["```", ...block.map((l) => l.replace(/```/g, "ˋˋˋ")), "```"] : [];
  return [`🔔 ${r.title}`, ...body, pickHint(r)].join("\n");
}

/** How to answer `r` with `/pick`, as one line. */
export function pickHint(r: AgentRequest): string {
  const example = r.questions
    .map((q) => (q.options.length ? (q.multiSelect && q.options.length > 1 ? "1,2" : "1") : "text …"))
    .join("; ");
  const many = r.questions.length > 1 ? " — one answer per question, in order, separated by `;`" : "";
  return `Answer with \`/pick ${example}\`${many} · \`/pick esc\` to cancel`;
}

/** `/pick` arguments as an answer to `r`, or a message saying what is wrong. */
export function parsePick(args: string, r: AgentRequest): RequestAnswer | { error: string } {
  const text = args.trim();
  if (/^(esc|cancel)$/i.test(text)) return { cancel: true };
  if (!text) return { error: pickHint(r) };

  const parts = r.questions.length > 1 ? text.split(/\s*[;\n]\s*/).filter((p) => p.length > 0) : [text];
  if (parts.length !== r.questions.length) {
    return { error: `This needs ${r.questions.length} answers, one per question. ${pickHint(r)}` };
  }

  const answers: Array<{ choices: number[] } | { text: string }> = [];
  for (const [i, part] of parts.entries()) {
    const q = r.questions[i];
    const which = r.questions.length > 1 ? `Question ${i + 1}: ` : "";
    const free = /^text\s+([\s\S]+)$/i.exec(part);
    if (free) {
      if (!q.allowsText) return { error: `${which}pick one of the options.` };
      answers.push({ text: free[1].trim() });
      continue;
    }
    if (/^\d+(?:[\s,]+\d+)*$/.test(part)) {
      const picked = [...new Set(part.split(/[\s,]+/).map(Number))];
      const bad = picked.find((n) => n < 1 || n > q.options.length);
      if (bad !== undefined) return { error: `${which}there is no option ${bad}.` };
      if (!q.multiSelect && picked.length > 1) return { error: `${which}pick only one option.` };
      answers.push({ choices: picked.map((n) => n - 1) });
      continue;
    }
    if (q.allowsText) {
      answers.push({ text: part });
      continue;
    }
    return { error: `${which}answer with an option number. ${pickHint(r)}` };
  }
  return { answers };
}

/** One line on what was answered, for the reply to `/pick`. */
export function describeAnswer(r: AgentRequest, a: RequestAnswer): string {
  if ("cancel" in a) return `Cancelled: ${r.title}`;
  const parts = a.answers.map((x, i) =>
    "text" in x ? `"${clip(x.text, 80)}"` : x.choices.map((c) => r.questions[i]?.options[c]?.label ?? `#${c + 1}`).join(", ")
  );
  return `✅ ${r.title} → ${parts.join("; ")}`;
}
