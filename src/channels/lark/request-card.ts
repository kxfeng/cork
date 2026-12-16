import type { AgentRequest, RequestAnswer } from "../../agent/types.js";
import type { Menu } from "../types.js";

/**
 * An AgentRequest as a Lark interactive card (schema 2.0), and the card's
 * callback back into a RequestAnswer.
 *
 * A single question with at most BUTTONS_MAX options is laid out flat: a
 * single-select one as a button per option, one click answers it (with an
 * input and Submit below when text is allowed); a multi-select one as a
 * checkbox per option and Submit. Anything else is a form: a select per
 * single-select question, a multi-select per multi-select one, an input where
 * text is allowed, and Submit. Cancel sits outside the form.
 * `/pick` still answers it, but the card does not spell that out.
 *
 * Every control carries `{cork: "req", k: <session key>, r: <request id>}` so
 * the callback finds the request without any state of cork's own.
 */

export interface RequestCallbackValue {
  cork: "req";
  /** Session key. */
  k: string;
  /** Request id. */
  r: string;
  /** pick: a button for one option (`c`); submit: the form; cancel. */
  a: "pick" | "submit" | "cancel";
  c?: number;
}

const DETAIL_MAX = 1500;

const text = (content: string) => ({ tag: "plain_text", content });

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** The most options a single question shows flat, not in a select. */
export const BUTTONS_MAX = 3;

/** How a request's controls are laid out. */
export function layout(r: AgentRequest): "buttons" | "checkboxes" | "selects" {
  const q = r.questions[0];
  if (r.questions.length !== 1 || q.options.length === 0 || q.options.length > BUTTONS_MAX) return "selects";
  return q.multiSelect ? "checkboxes" : "buttons";
}

/** The name of option `j`'s checkbox in question `i`. */
const checkboxName = (i: number, j: number) => `q${i}_${j}`;

export function requestCard(r: AgentRequest, key: string): Record<string, unknown> {
  const value = (a: RequestCallbackValue["a"], c?: number): RequestCallbackValue => ({
    cork: "req",
    k: key,
    r: r.id,
    a,
    ...(c !== undefined ? { c } : {}),
  });
  const callback = (a: RequestCallbackValue["a"], c?: number) => [{ type: "callback", value: value(a, c) }];
  const elements: Record<string, unknown>[] = [];
  const detail = r.detail.trim();
  if (detail) elements.push({ tag: "markdown", content: "```\n" + clip(detail, DETAIL_MAX).replace(/```/g, "ˋˋˋ") + "\n```" });

  const submit = {
    tag: "button",
    name: "submit",
    text: text("Submit"),
    type: "primary",
    form_action_type: "submit",
    behaviors: callback("submit"),
  };
  const input = (i: number, hasOptions: boolean) => ({
    tag: "input",
    name: `t${i}`,
    placeholder: text(hasOptions ? "Or type your own answer" : "Type your answer"),
    width: "fill",
  });
  const shape = layout(r);
  if (shape === "buttons") {
    const q = r.questions[0];
    if (q.prompt !== r.title) elements.push({ tag: "markdown", content: `**${q.prompt}**` });
    q.options.forEach((o, i) =>
      elements.push({
        tag: "button",
        text: text(o.label),
        // Laid out flat, an option is its label; a hint shows on hover (PC).
        ...(o.hint ? { hover_tips: text(o.hint) } : {}),
        // All alike: a highlighted first option reads as already chosen.
        type: "default",
        width: "fill",
        behaviors: callback("pick", i),
      })
    );
    if (q.allowsText) elements.push({ tag: "form", name: "answer", elements: [input(0, true), submit] });
  } else if (shape === "checkboxes") {
    const q = r.questions[0];
    const fields: Record<string, unknown>[] = [{ tag: "markdown", content: `**${q.prompt}**` }];
    q.options.forEach((o, j) =>
      fields.push({
        tag: "checker",
        name: checkboxName(0, j),
        checked: false,
        text: text(o.label),
        ...(o.hint ? { hover_tips: text(o.hint) } : {}),
      })
    );
    if (q.allowsText) fields.push(input(0, true));
    fields.push(submit);
    elements.push({ tag: "form", name: "answer", elements: fields });
  } else {
    const fields: Record<string, unknown>[] = [];
    r.questions.forEach((q, i) => {
      const n = r.questions.length > 1 ? `${i + 1}. ` : "";
      fields.push({ tag: "markdown", content: `**${n}${q.prompt}**` });
      if (q.options.length) {
        fields.push({
          tag: q.multiSelect ? "multi_select_static" : "select_static",
          name: `q${i}`,
          placeholder: text(q.multiSelect ? "Pick one or more" : "Pick one"),
          width: "fill",
          options: q.options.map((o, j) => ({ text: text(o.hint ? `${o.label} — ${o.hint}` : o.label), value: String(j) })),
        });
      }
      if (q.allowsText) fields.push(input(i, q.options.length > 0));
    });
    fields.push(submit);
    elements.push({ tag: "form", name: "answer", elements: fields });
  }
  elements.push({ tag: "button", text: text("Cancel"), type: "default", behaviors: callback("cancel") });

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: text(r.title), template: "orange" },
    body: { elements },
  };
}

/**
 * A used card when the card itself is no longer known (or Lark refuses the
 * frozen one): its title, greyed, over the outcome.
 */
export function settledCard(title: string, note: string): Record<string, unknown> {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: text(title), template: "grey" },
    body: { elements: [{ tag: "markdown", content: note }] },
  };
}

/** What was chosen on a card: form values by control name, and/or the button clicked. */
export interface Chosen {
  values?: Record<string, unknown>;
  /** True for the callback value of the button that was clicked. */
  button?: (value: Record<string, unknown>) => boolean;
}

/**
 * A card once it has been used — the one look for requests and menus: the
 * same card with every control disabled, showing what was chosen, under a
 * greyed title, with the outcome on a last line.
 */
export function frozenCard(card: Record<string, unknown>, chosen: Chosen, note: string): Record<string, unknown> {
  const freeze = (e: Record<string, any>): Record<string, any> => {
    if (e.tag === "form") return { ...e, elements: e.elements.map(freeze) };
    const v = e.name !== undefined ? chosen.values?.[e.name] : undefined;
    if (e.tag === "select_static") {
      // What was submitted; without a submission (Cancel) what it showed.
      const { initial_option: shown, ...rest } = e;
      const keep = chosen.values ? (typeof v === "string" && v ? v : undefined) : shown;
      return { ...rest, disabled: true, ...(keep ? { initial_option: keep } : {}) };
    }
    if (e.tag === "multi_select_static") {
      return { ...e, disabled: true, ...(Array.isArray(v) && v.length ? { selected_values: v } : {}) };
    }
    if (e.tag === "checker") {
      return { ...e, disabled: true, checked: v === true };
    }
    if (e.tag === "input") {
      return { ...e, disabled: true, ...(typeof v === "string" && v ? { default_value: v } : {}) };
    }
    if (e.tag === "button") {
      const { behaviors, ...rest } = e;
      const value = behaviors?.[0]?.value;
      // In a form the submit is what was pressed; elsewhere the clicked button.
      const picked = e.form_action_type === "submit" ? !!chosen.values : !!value && !!chosen.button?.(value);
      // Disabled, a filled button keeps a solid grey background and an outlined
      // one goes hollow: the pick stays visible with every control dead.
      return { ...rest, disabled: true, type: picked ? "primary_filled" : "default" };
    }
    return e;
  };
  const body = card.body as { elements: Record<string, any>[] };
  const header = card.header as Record<string, unknown>;
  return {
    ...card,
    header: { ...header, template: "grey" },
    body: { ...body, elements: [...body.elements.map(freeze), { tag: "markdown", content: note }] },
  };
}

/** What was chosen on a request's card, from its answer. */
export function chosenFromAnswer(r: AgentRequest, a: RequestAnswer): Chosen {
  if ("cancel" in a) return { button: (v) => v.a === "cancel" };
  const shape = layout(r);
  const x = a.answers[0];
  if (shape === "buttons" && x && "choices" in x) {
    const c = x.choices[0];
    return { button: (v) => v.a === "pick" && v.c === c };
  }
  if (shape === "checkboxes" && x && "choices" in x) {
    return { values: Object.fromEntries(x.choices.map((j) => [checkboxName(0, j), true])) };
  }
  const values: Record<string, unknown> = {};
  a.answers.forEach((x, i) => {
    if ("text" in x) values[`t${i}`] = x.text;
    else if (r.questions[i]?.multiSelect) values[`q${i}`] = x.choices.map(String);
    else if (x.choices.length) values[`q${i}`] = String(x.choices[0]);
  });
  return { values };
}

/** A callback's value, when it is one of cork's request controls. */
export function requestCallbackValue(value: unknown): RequestCallbackValue | null {
  const v = value as Partial<RequestCallbackValue> | null;
  if (!v || v.cork !== "req" || typeof v.k !== "string" || typeof v.r !== "string") return null;
  if (v.a !== "pick" && v.a !== "submit" && v.a !== "cancel") return null;
  return v as RequestCallbackValue;
}

/** A RequestAnswer from a click or a submitted form, or what is missing. */
export function answerFromCallback(
  r: AgentRequest,
  v: RequestCallbackValue,
  form: Record<string, unknown> | undefined
): RequestAnswer | { error: string } {
  if (v.a === "cancel") return { cancel: true };
  if (v.a === "pick") {
    if (layout(r) !== "buttons" || v.c === undefined || !r.questions[0].options[v.c]) return { error: "That option is no longer offered." };
    return { answers: [{ choices: [v.c] }] };
  }
  const answers: Array<{ choices: number[] } | { text: string }> = [];
  for (const [i, q] of r.questions.entries()) {
    const typed = typeof form?.[`t${i}`] === "string" ? (form[`t${i}`] as string).trim() : "";
    const raw = form?.[`q${i}`];
    const boxes = q.options.map((_, j) => j).filter((j) => form?.[checkboxName(i, j)] === true);
    const picked = (boxes.length ? boxes : Array.isArray(raw) ? raw : raw === undefined || raw === "" ? [] : [raw])
      .map((x) => Number(x))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length);
    const which = r.questions.length > 1 ? `Question ${i + 1}: ` : "";
    if (typed && q.allowsText) answers.push({ text: typed });
    else if (picked.length) answers.push({ choices: q.multiSelect ? [...new Set(picked)] : [picked[0]] });
    else return { error: `${which}nothing chosen yet.` };
  }
  return { answers };
}

/**
 * The value on a menu control: the command it runs, or for a form the
 * command with `{field}` placeholders filled from what was chosen.
 */
export interface MenuCallbackValue {
  cork: "cmd";
  cmd: string;
  /** What the button said, for the toast. */
  label: string;
  /** The menu's title, for the card it turns into. */
  title?: string;
  /** `cmd` is a template, filled from the form. */
  form?: boolean;
  /** The menu's Cancel: runs nothing, and `cmd` is empty. */
  cancel?: boolean;
}

export function menuCallbackValue(value: unknown): MenuCallbackValue | null {
  const v = value as Partial<MenuCallbackValue> | null;
  if (v?.cork === "cmd" && v.cancel) {
    return { cork: "cmd", cmd: "", label: "Cancel", cancel: true, ...(typeof v.title === "string" ? { title: v.title } : {}) };
  }
  if (!v || v.cork !== "cmd" || typeof v.cmd !== "string" || !v.cmd.startsWith("/")) return null;
  return { cork: "cmd", cmd: v.cmd, label: typeof v.label === "string" ? v.label : v.cmd, ...(typeof v.title === "string" ? { title: v.title } : {}), ...(v.form ? { form: true } : {}) };
}

/** A form's command: each `{name}` replaced by its chosen value, unchosen ones dropped. */
export function fillCommand(template: string, form: Record<string, unknown> | undefined): string {
  return template
    .replace(/\{(\w+)\}/g, (_m, name: string) => {
      const v = form?.[name];
      return typeof v === "string" ? v.replace(/\s+/g, "") : "";
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** A menu as a card: a button per option, the current one marked. */
export function menuCard(menu: Menu): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [];
  if (menu.text) elements.push({ tag: "markdown", content: menu.text });
  if (menu.form) {
    const fields: Record<string, unknown>[] = menu.form.fields.map((f) => {
      const initial = f.options.find((o) => o.value === f.initial);
      return {
        tag: "select_static",
        name: f.name,
        placeholder: text(f.label),
        width: "fill",
        ...(initial ? { initial_option: initial.value } : {}),
        options: f.options.map((o) => ({ text: text(o.hint ? `${o.label} — ${o.hint}` : o.label), value: o.value })),
      };
    });
    const value: MenuCallbackValue = { cork: "cmd", cmd: menu.form.command, label: menu.form.submit, title: menu.title, form: true };
    fields.push({
      tag: "button",
      name: "submit",
      text: text(menu.form.submit),
      type: "primary",
      form_action_type: "submit",
      behaviors: [{ type: "callback", value }],
    });
    elements.push({ tag: "form", name: "menu", elements: fields });
  }
  for (const o of menu.options ?? []) {
    const value: MenuCallbackValue = { cork: "cmd", cmd: o.command, label: o.label, title: menu.title };
    elements.push({
      tag: "button",
      text: text(`${o.current ? "✔ " : ""}${o.label}`),
      ...(o.hint ? { hover_tips: text(o.hint) } : {}),
      type: o.current ? "primary" : "default",
      width: "fill",
      behaviors: [{ type: "callback", value }],
    });
  }
  const cancel: MenuCallbackValue = { cork: "cmd", cmd: "", label: "Cancel", title: menu.title, cancel: true };
  elements.push({ tag: "button", text: text("Cancel"), type: "default", behaviors: [{ type: "callback", value: cancel }] });
  if (menu.footer) elements.push({ tag: "markdown", content: menu.footer, text_size: "notation" });
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: text(menu.title), template: "blue" },
    body: { elements },
  };
}
