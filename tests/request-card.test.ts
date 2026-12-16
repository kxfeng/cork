import { describe, it, expect, vi } from "vitest";
import {
  requestCard,
  answerFromCallback,
  requestCallbackValue,
  layout,
} from "../src/channels/lark/request-card.js";
import { handleRequestCallback } from "../src/channels/lark/events.js";
import type { AgentRequest } from "../src/agent/types.js";

/**
 * What an agent asks, as a Lark card whose controls answer it, and a click
 * back into the same RequestAnswer `/pick` would build.
 */

const perm: AgentRequest = {
  id: "r1-abc",
  title: "Allow Bash?",
  detail: "rm -rf build",
  questions: [{ prompt: "Run Bash?", options: [{ label: "Allow" }, { label: "Deny" }], multiSelect: false, allowsText: false }],
};
const form: AgentRequest = {
  id: "r2-def",
  title: "Two questions",
  detail: "",
  questions: [
    { prompt: "Color", options: [{ label: "Red" }, { label: "Blue" }], multiSelect: false, allowsText: true },
    { prompt: "Toppings", options: [{ label: "Cheese" }, { label: "Ham" }, { label: "Olives" }], multiSelect: true, allowsText: false },
  ],
};

function elements(card: Record<string, unknown>): any[] {
  return (card.body as { elements: any[] }).elements;
}

describe("requestCard", () => {
  it("is one button per option for a single choice, each carrying what it answers", () => {
    expect(layout(perm)).toBe("buttons");
    const buttons = elements(requestCard(perm, "key-1")).filter((e) => e.tag === "button");
    expect(buttons.map((b) => b.text.content)).toEqual(["Allow", "Deny", "Cancel"]);
    expect(buttons[1].behaviors[0]).toEqual({ type: "callback", value: { cork: "req", k: "key-1", r: "r1-abc", a: "pick", c: 1 } });
    expect(buttons[2].behaviors[0].value.a).toBe("cancel");
  });

  it("is a form otherwise: a select, a multi-select, an input where text is allowed, and Submit", () => {
    expect(layout(form)).toBe("selects");
    const f = elements(requestCard(form, "key-1")).find((e) => e.tag === "form");
    const fields = f.elements.map((e: any) => `${e.tag}:${e.name ?? ""}`);
    expect(fields).toEqual(["markdown:", "select_static:q0", "input:t0", "markdown:", "multi_select_static:q1", "button:submit"]);
    expect(f.elements.at(-1).form_action_type).toBe("submit");
  });

  const one = (q: Partial<AgentRequest["questions"][number]>, n = 3): AgentRequest => ({
    id: "r3",
    title: "Pick",
    detail: "",
    questions: [{ prompt: "Which?", options: ["A", "B", "C", "D"].slice(0, n).map((label) => ({ label })), multiSelect: false, allowsText: false, ...q }],
  });

  it("puts a single question's options flat when there are three or fewer: buttons, then an input and Submit when text is allowed", () => {
    const card = requestCard(one({ allowsText: true }), "k");
    expect(elements(card).filter((e) => e.tag === "button").map((b) => b.text.content)).toEqual(["A", "B", "C", "Cancel"]);
    const f = elements(card).find((e) => e.tag === "form");
    expect(f.elements.map((e: any) => `${e.tag}:${e.name}`)).toEqual(["input:t0", "button:submit"]);
    expect(answerFromCallback(one({ allowsText: true }), { cork: "req", k: "k", r: "r3", a: "pick", c: 2 }, undefined)).toEqual({ answers: [{ choices: [2] }] });
    expect(answerFromCallback(one({ allowsText: true }), { cork: "req", k: "k", r: "r3", a: "submit" }, { t0: " mine " })).toEqual({ answers: [{ text: "mine" }] });
  });

  it("lists a multi-select's options as checkboxes, read back on Submit", () => {
    const r = one({ multiSelect: true });
    expect(layout(r)).toBe("checkboxes");
    const f = elements(requestCard(r, "k")).find((e) => e.tag === "form");
    expect(f.elements.map((e: any) => `${e.tag}:${e.name ?? ""}`)).toEqual(["markdown:", "checker:q0_0", "checker:q0_1", "checker:q0_2", "button:submit"]);
    expect(answerFromCallback(r, { cork: "req", k: "k", r: "r3", a: "submit" }, { q0_0: true, q0_1: false, q0_2: true })).toEqual({
      answers: [{ choices: [0, 2] }],
    });
    expect(answerFromCallback(r, { cork: "req", k: "k", r: "r3", a: "submit" }, { q0_0: false })).toEqual({ error: "nothing chosen yet." });
  });

  it("keeps selects past three options, and for more than one question", () => {
    expect(layout(one({}, 4))).toBe("selects");
    expect(layout(one({ multiSelect: true }, 4))).toBe("selects");
    expect(elements(requestCard(one({}, 4), "k")).find((e) => e.tag === "form").elements[1].tag).toBe("select_static");
  });

  it("spells out no /pick line, and can be updated in place", () => {
    const card = requestCard(perm, "k");
    expect(elements(card).some((e) => String(e.content ?? "").includes("/pick"))).toBe(false);
    expect((card.config as any).update_multi).toBe(true);
  });
});

describe("a used card", () => {
  it("keeps a request's buttons, disabled, the clicked one marked, the outcome last", async () => {
    const { frozenCard, chosenFromAnswer } = await import("../src/channels/lark/request-card.js");
    const card = frozenCard(requestCard(perm, "k"), chosenFromAnswer(perm, { answers: [{ choices: [1] }] }), "✅ Deny");
    const buttons = elements(card).filter((e) => e.tag === "button");
    expect(buttons.map((b) => [b.text.content, b.type, b.disabled, b.behaviors])).toEqual([
      ["Allow", "default", true, undefined],
      ["Deny", "primary_filled", true, undefined],
      ["Cancel", "default", true, undefined],
    ]);
    expect((card.header as any).template).toBe("grey");
    expect(elements(card).at(-1).content).toBe("✅ Deny");
  });

  it("keeps the ticked checkboxes ticked, and disabled", async () => {
    const { frozenCard, chosenFromAnswer } = await import("../src/channels/lark/request-card.js");
    const r: AgentRequest = { id: "r4", title: "T", detail: "", questions: [{ prompt: "P", options: [{ label: "A" }, { label: "B" }], multiSelect: true, allowsText: false }] };
    const f = elements(frozenCard(requestCard(r, "k"), chosenFromAnswer(r, { answers: [{ choices: [1] }] }), "✅ Answered")).find((e) => e.tag === "form");
    const boxes = f.elements.filter((e: any) => e.tag === "checker");
    expect(boxes.map((b: any) => [b.checked, b.disabled])).toEqual([[false, true], [true, true]]);
  });

  it("marks Cancel when the request was cancelled", async () => {
    const { frozenCard, chosenFromAnswer } = await import("../src/channels/lark/request-card.js");
    const buttons = elements(frozenCard(requestCard(perm, "k"), chosenFromAnswer(perm, { cancel: true }), "Cancelled")).filter((e) => e.tag === "button");
    expect(buttons.map((b) => b.type)).toEqual(["default", "default", "primary_filled"]);
  });

  it("keeps a form's answers in its disabled controls", async () => {
    const { frozenCard, chosenFromAnswer } = await import("../src/channels/lark/request-card.js");
    const chosen = chosenFromAnswer(form, { answers: [{ text: "Teal" }, { choices: [0, 2] }] });
    const f = elements(frozenCard(requestCard(form, "k"), chosen, "done")).find((e) => e.tag === "form");
    const by = (name: string) => f.elements.find((e: any) => e.name === name);
    expect(by("t0")).toMatchObject({ disabled: true, default_value: "Teal" });
    expect(by("q0").disabled).toBe(true);
    expect(by("q0").initial_option).toBeUndefined();
    expect(by("q1")).toMatchObject({ disabled: true, selected_values: ["0", "2"] });
    expect(by("submit")).toMatchObject({ disabled: true, type: "primary_filled" });
    expect(by("submit").behaviors).toBeUndefined();
  });

  it("shows a menu form with what was submitted, not what it opened on", async () => {
    const { frozenCard, menuCard } = await import("../src/channels/lark/request-card.js");
    const menu = menuCard({
      title: "Model",
      form: {
        fields: [{ name: "model", label: "Model", options: [{ label: "opus", value: "opus" }, { label: "fable", value: "fable" }], initial: "opus" }],
        submit: "Apply",
        command: "/model {model}",
      },
    });
    const f = elements(frozenCard(menu, { values: { model: "fable" } }, "Switched")).find((e) => e.tag === "form");
    expect(f.elements[0]).toMatchObject({ disabled: true, initial_option: "fable" });
    // Cancelled: nothing submitted, so it keeps what it showed.
    const c = elements(frozenCard(menu, { button: (v) => !!v.cancel }, "⏹ Cancelled")).find((e) => e.tag === "form");
    expect(c.elements[0]).toMatchObject({ disabled: true, initial_option: "opus" });
  });
});

describe("answerFromCallback", () => {
  const v = (a: "pick" | "submit" | "cancel", c?: number) => ({ cork: "req" as const, k: "k", r: "r", a, ...(c !== undefined ? { c } : {}) });

  it("turns a button into its option, and Cancel into a cancel", () => {
    expect(answerFromCallback(perm, v("pick", 1), undefined)).toEqual({ answers: [{ choices: [1] }] });
    expect(answerFromCallback(perm, v("cancel"), undefined)).toEqual({ cancel: true });
    expect(answerFromCallback(perm, v("pick", 5), undefined)).toHaveProperty("error");
  });

  it("reads a form: typed text wins over a pick, multi-select keeps all, every question needs something", () => {
    expect(answerFromCallback(form, v("submit"), { q0: "1", q1: ["0", "2"] })).toEqual({ answers: [{ choices: [1] }, { choices: [0, 2] }] });
    expect(answerFromCallback(form, v("submit"), { q0: "0", t0: " teal ", q1: ["1"] })).toEqual({ answers: [{ text: "teal" }, { choices: [1] }] });
    expect(answerFromCallback(form, v("submit"), { q0: "1" })).toEqual({ error: "Question 2: nothing chosen yet." });
  });
});

describe("requestCallbackValue", () => {
  it("knows cork's own controls and nothing else", () => {
    expect(requestCallbackValue({ cork: "req", k: "k", r: "r", a: "pick", c: 0 })).not.toBeNull();
    expect(requestCallbackValue({ foo: 1 })).toBeNull();
    expect(requestCallbackValue({ cork: "req", k: "k", r: "r", a: "delete" })).toBeNull();
  });
});

describe("a click on a request card", () => {
  function ctx(pending: AgentRequest | null, answered = true) {
    const answerRequest = vi.fn(() => answered);
    return {
      answerRequest,
      ctx: {
        config: { owners: ["ou_owner"] },
        channel: { markEventReceived: () => {} },
        dispatcher: { pendingRequest: () => pending, answerRequest },
      } as any,
    };
  }
  const click = (operator: string, value: unknown, form?: unknown) => ({
    operator: { open_id: operator },
    action: { value, ...(form ? { form_value: form } : {}) },
  });
  const pick1 = { cork: "req", k: "key-1", r: "r1-abc", a: "pick", c: 0 };

  it("answers for an owner; the daemon settles the card when the answer lands", () => {
    const { ctx: c, answerRequest } = ctx(perm);
    const res = handleRequestCallback(c, click("ou_owner", pick1)) as any;
    expect(answerRequest).toHaveBeenCalledWith("key-1", "r1-abc", { answers: [{ choices: [0] }] });
    expect(res).toEqual({ toast: { type: "success", content: "Answered" } });
  });

  it("refuses anyone but an owner, and touches nothing", () => {
    const { ctx: c, answerRequest } = ctx(perm);
    expect((handleRequestCallback(c, click("ou_guest", pick1)) as any).toast.type).toBe("error");
    expect(answerRequest).not.toHaveBeenCalled();
  });

  it("says so when the request is gone", () => {
    const { ctx: c } = ctx(null);
    expect((handleRequestCallback(c, click("ou_owner", pick1)) as any).toast.content).toContain("no longer waiting");
  });

  it("ignores callbacks that are not cork's", () => {
    const { ctx: c } = ctx(perm);
    expect(handleRequestCallback(c, click("ou_owner", { something: "else" }))).toBeUndefined();
  });
});

describe("menu cards", () => {
  it("is a button per option, the current one marked, each running its command", async () => {
    const { menuCard } = await import("../src/channels/lark/request-card.js");
    const card = menuCard({
      title: "🧠 On Opus",
      options: [
        { label: "Opus", current: true, command: "/model opus" },
        { label: "Fable", hint: "Hard problems", command: "/model fable" },
      ],
      footer: "Or type: `/model <n>`",
    });
    const buttons = (card.body as any).elements.filter((e: any) => e.tag === "button");
    expect(buttons.map((b: any) => b.text.content)).toEqual(["✔ Opus", "Fable", "Cancel"]);
    expect(buttons[1].behaviors[0].value).toEqual({ cork: "cmd", cmd: "/model fable", label: "Fable", title: "🧠 On Opus" });
    expect(buttons[1].hover_tips.content).toBe("Hard problems");
  });

  it("runs an owner's choice as their command in that chat, and settles the card", async () => {
    const { handleMenuCallback } = await import("../src/channels/lark/events.js");
    const handleMessage = vi.fn(async () => ({ syncReplied: true }));
    const ctx = { config: { owners: ["ou_owner"] }, channel: { name: "lark" }, dispatcher: { handleMessage } } as any;
    const data = {
      operator: { open_id: "ou_owner" },
      context: { open_chat_id: "oc_1", open_message_id: "om_card" },
      action: { value: { cork: "cmd", cmd: "/model fable", label: "Fable", title: "Model" } },
    };
    const res = handleMenuCallback(ctx, data) as any;
    expect(handleMessage).toHaveBeenCalledWith(ctx.channel, expect.objectContaining({
      chatId: "oc_1", senderId: "ou_owner", text: "/model fable", commandText: "/model fable", fromOwner: true,
      menu: { messageId: "om_card", title: "Model", command: "/model fable" },
    }));
    // The command's reply replaces the card; the callback only toasts.
    expect(res).toEqual({ toast: { type: "success", content: "Fable" } });
  });

  it("is a form of selects with a submit that fills the command from them", async () => {
    const { menuCard } = await import("../src/channels/lark/request-card.js");
    const card = menuCard({
      title: "🧠 On Opus",
      form: {
        fields: [
          { name: "model", label: "Model", options: [{ label: "Opus", value: "opus" }, { label: "Fable", value: "fable" }], initial: "opus" },
          { name: "effort", label: "Effort", options: [{ label: "high", value: "high" }] },
        ],
        submit: "Apply",
        command: "/model {model} {effort}",
      },
    });
    const form = (card.body as any).elements.find((e: any) => e.tag === "form");
    const selects = form.elements.filter((e: any) => e.tag === "select_static");
    expect(selects.map((e: any) => e.name)).toEqual(["model", "effort"]);
    expect(selects[0].initial_option).toBe("opus");
    expect(selects[1].initial_option).toBeUndefined();
    const submit = form.elements.find((e: any) => e.tag === "button");
    expect(submit.form_action_type).toBe("submit");
    expect(submit.behaviors[0].value).toMatchObject({ cork: "cmd", cmd: "/model {model} {effort}", form: true });
  });

  it("fills a template from form values, dropping what was not chosen", async () => {
    const { fillCommand } = await import("../src/channels/lark/request-card.js");
    expect(fillCommand("/model {model} {effort}", { model: "opus", effort: "high" })).toBe("/model opus high");
    expect(fillCommand("/model {model} {effort}", { model: "opus" })).toBe("/model opus");
    expect(fillCommand("/model {model} {effort}", { model: "a b", effort: 3 })).toBe("/model ab");
    expect(fillCommand("/model {model}", undefined)).toBe("/model");
  });

  it("runs a submitted form as the filled command", async () => {
    const { handleMenuCallback } = await import("../src/channels/lark/events.js");
    const handleMessage = vi.fn(async () => ({ syncReplied: true }));
    const ctx = { config: { owners: ["ou_owner"] }, channel: { name: "lark" }, dispatcher: { handleMessage } } as any;
    const res = handleMenuCallback(ctx, {
      operator: { open_id: "ou_owner" },
      context: { open_chat_id: "oc_1", open_message_id: "om_card" },
      action: { value: { cork: "cmd", cmd: "/model {model} {effort}", label: "Apply", form: true }, form_value: { model: "fable", effort: "max" } },
    }) as any;
    expect(handleMessage).toHaveBeenCalledWith(ctx.channel, expect.objectContaining({ text: "/model fable max" }));
    expect(res.card).toBeUndefined();
  });

  it("has a Cancel that runs nothing and settles the card", async () => {
    const { menuCard } = await import("../src/channels/lark/request-card.js");
    const { handleMenuCallback } = await import("../src/channels/lark/events.js");
    const card = menuCard({ title: "Model", options: [{ label: "Opus", command: "/model opus" }] });
    const cancel = (card.body as any).elements.find((e: any) => e.tag === "button" && e.text.content === "Cancel");
    const handleMessage = vi.fn();
    const settleMenu = vi.fn(async () => {});
    const ctx = { config: { owners: ["ou_owner"] }, channel: { settleMenu }, dispatcher: { handleMessage } } as any;
    const res = handleMenuCallback(ctx, {
      operator: { open_id: "ou_owner" },
      context: { open_chat_id: "oc_1", open_message_id: "om_card" },
      action: { value: cancel.behaviors[0].value },
    }) as any;
    expect(res.toast.content).toBe("Cancelled");
    expect(handleMessage).not.toHaveBeenCalled();
    expect(settleMenu).toHaveBeenCalledWith("om_card", "Model", "⏹ Cancelled", { command: "" });
  });

  it("runs nothing for anyone else, and ignores values that are not menus", async () => {
    const { handleMenuCallback } = await import("../src/channels/lark/events.js");
    const handleMessage = vi.fn();
    const ctx = { config: { owners: ["ou_owner"] }, channel: {}, dispatcher: { handleMessage } } as any;
    const value = { cork: "cmd", cmd: "/model fable", label: "Fable" };
    const res = handleMenuCallback(ctx, { operator: { open_id: "ou_guest" }, context: { open_chat_id: "oc_1" }, action: { value } }) as any;
    expect(res.toast.type).toBe("error");
    expect(handleMessage).not.toHaveBeenCalled();
    expect(handleMenuCallback(ctx, { action: { value: { cork: "req" } } })).toBeUndefined();
  });
});
