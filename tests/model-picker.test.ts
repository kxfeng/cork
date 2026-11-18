import { describe, it, expect } from "vitest";
import {
  parseModelPicker,
  chooseModelRow,
  formatPickerRows,
  switchConfirmYes,
  lastModelNotice,
} from "../src/session/model-picker.js";

/** Every frame claude draws spans exactly the pane's width. */
const W = 155;
const rule = (ch: string) => ch.repeat(W);

/**
 * The fixtures are pane text captured off a real session, not written by hand:
 * the column widths, the "✔" on the current row and the exact footer are the
 * things the parser keys on, and inventing them would test the invention.
 */
const PICKER = `
${rule("▔")}
   Select model
   Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names, specify with --model.

     1. Default (recommended)  Opus 5 with 1M context · Best for everyday, complex tasks
     2. Opus (1M context)      Opus 5 with 1M context · Best for everyday, complex tasks
     3. Fable                  Fable 5.1 · Most capable for your hardest and longest-running tasks
   ❯ 4. Sonnet ✔               Sonnet 5 · Efficient for routine tasks
     5. Haiku                  Haiku 4.5 · Fastest for quick answers

   ● High effort (default) ←/→ to adjust

   Use /fast to turn on Fast mode (Opus 5).

   Enter to set as default · s to use this session only · Esc to cancel
`;

/** claude 2.1.327: a reworded footer, and an unnumbered row that is not a model. */
const PICKER_2_1_327 = `
${rule("▔")}
  Select model
  Your pick is the default for new sessions. For other models, use --model.

    1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks
  ❯ 2.  Opus 5.5 ✔             For complex work and everyday tasks
    3.  Fable 5.2              For your toughest challenges
    4.  Sonnet 5.5             Most efficient for simpler tasks
    5.  Haiku 5.5              Fastest for quick answers
    ▸   More models

  ◐ Medium effort (default)

  Use /fast to turn on fast mode (Opus 5.5).

  ←/→ to adjust · s to use this session only · Enter to save · Esc to cancel
`;

const CONFIRM = `
${rule("▔")}
   Switch model?
   Your next response will be slower and use more tokens

   This conversation is cached for the current model. Switching to Sonnet 5 means the full history gets re-read on your next message.

   ❯ 1. Yes, switch to Sonnet 5
     2. No, go back
`;

const IDLE = `
❯ /model sonnet
${rule("─")}
❯
${rule("─")}
  Fable 5.1 | Context: ▒▒▒▒▒ 24K/1M 2%
  ⏸ manual mode on · ← for agents
`;

describe("reading the picker", () => {
  it("reads claude 2.1.327's picker, leaving out the unnumbered More models row", () => {
    const v = parseModelPicker(PICKER_2_1_327, W)!;
    expect(v.rows.map((r) => r.label)).toEqual([
      "Default (recommended)",
      "Opus 5.5",
      "Fable 5.2",
      "Sonnet 5.5",
      "Haiku 5.5",
    ]);
    expect(v.rows.map((r) => r.n)).toEqual([1, 2, 3, 4, 5]);
    expect(v.cursor).toBe(1);
    expect(v.rows[1].current).toBe(true);
  });

  it("finds every row, the cursor and the current model", () => {
    const v = parseModelPicker(PICKER, W)!;
    expect(v.rows.map((r) => r.label)).toEqual([
      "Default (recommended)",
      "Opus (1M context)",
      "Fable",
      "Sonnet",
      "Haiku",
    ]);
    expect(v.cursor).toBe(3);
    expect(v.rows[3].current).toBe(true);
    expect(v.rows[2].modelName).toBe("Fable 5.1");
  });

  it("is not fooled by the other numbered list on screen", () => {
    // The confirmation is also "❯ 1. …", and pressing `s` into it would answer
    // a question nobody read. Only the picker's own footer admits a picker.
    expect(parseModelPicker(CONFIRM, W)).toBeNull();
    expect(parseModelPicker(IDLE, W)).toBeNull();
  });

  it("says nothing rather than half a view while the frame is drawing", () => {
    const footerOnly =
      "   Enter to set as default · s to use this session only · Esc to cancel";
    expect(parseModelPicker(footerOnly)).toBeNull();
  });
});

describe("choosing a row", () => {
  const rows = parseModelPicker(PICKER, W)!.rows;

  it("takes a family word", () => {
    const c = chooseModelRow(rows, "fable");
    expect(c.ok && c.row.label).toBe("Fable");
    expect(c.ok && c.index).toBe(2);
  });

  it("is case- and space-insensitive", () => {
    expect(chooseModelRow(rows, "  HAIKU ").ok).toBe(true);
  });

  it("takes the label in full, so a model cork has never heard of still works", () => {
    const c = chooseModelRow(rows, "Opus (1M context)");
    expect(c.ok && c.index).toBe(1);
  });

  it("takes the concrete model name too", () => {
    const c = chooseModelRow(rows, "Fable 5.1");
    expect(c.ok && c.index).toBe(2);
  });

  it("prefers an exact label over a family word that also matches", () => {
    // Both "Opus" and "Opus (1M context)" can be on screen at once.
    const both = parseModelPicker(
      PICKER.replace(
        "     5. Haiku                  Haiku 4.5",
        "     5. Opus                   Opus 5 · Best for everyday, complex tasks\n     6. Haiku                  Haiku 4.5"
      ),
      W
    )!.rows;
    const c = chooseModelRow(both, "opus");
    expect(c.ok && c.row.label).toBe("Opus");
  });

  it("refuses an ambiguous family word instead of picking one", () => {
    // Neither row is called plain "Fable", so the family word is all there is
    // to go on and it reaches both. Position is not a tiebreak.
    const twoFables = [
      { ...rows[2], n: 3, label: "Fable (1M context)", modelName: "Fable 5.1" },
      { ...rows[2], n: 4, label: "Fable (fast)", modelName: "Fable 5.1" },
    ];
    const c = chooseModelRow(twoFables, "fable");
    expect(c.ok).toBe(false);
    if (!c.ok) {
      // The numbers claude printed, so the refusal can be answered with one.
      expect(c.reason).toBe('"fable" matches 3 and 4');
      expect(c.matched).toEqual([3, 4]);
    }
  });

  it("refuses an unknown name", () => {
    const c = chooseModelRow(rows, "gpt");
    expect(c.ok).toBe(false);
    if (!c.ok) {
      expect(c.reason).toMatch(/no model here is called/);
      expect(c.matched).toEqual([]);
    }
  });

  it("takes the number claude printed", () => {
    const c = chooseModelRow(rows, "3");
    expect(c.ok && c.row.label).toBe("Fable");
  });

  it("reaches Default by number, though a family word must not", () => {
    // The list showed row 1, so refusing to select it would be refusing what
    // was offered. Only a NAME has to stay off it.
    expect(chooseModelRow(rows, "1").ok && chooseModelRow(rows, "1")).toMatchObject({
      row: { label: "Default (recommended)" },
    });
  });

  it("refuses a number that is not on the list", () => {
    const c = chooseModelRow(rows, "9");
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.reason).toBe("there is no option 9 here");
  });

  it("never lands a family request on the Default row", () => {
    // Default renders as Opus here; asking for "opus" must reach the real
    // Opus row, and asking for a family Default happens to show must not be
    // answered by a row that only follows the settings file.
    const c = chooseModelRow(rows, "opus");
    expect(c.ok && c.row.label).toBe("Opus (1M context)");
  });

  it("reaches Default only by name", () => {
    const c = chooseModelRow(rows, "default");
    expect(c.ok && c.row.label).toBe("Default (recommended)");
  });
});

describe("printing the rows", () => {
  const rows = parseModelPicker(PICKER, W)!.rows;

  it("numbers them as claude did, ticks the current one, lines the columns up", () => {
    expect(formatPickerRows(rows)).toBe(
      [
        "  1  Default (recommended)  Opus 5 with 1M context",
        "  2  Opus (1M context)      Opus 5 with 1M context",
        "  3  Fable                  Fable 5.1",
        "✔ 4  Sonnet                 Sonnet 5",
        "  5  Haiku                  Haiku 4.5",
      ].join("\n")
    );
  });

  it("keeps both columns, because neither names the model on its own", () => {
    // The label says "Opus (1M context)" with no version in it and the right
    // column is the only place "5.5" appears; on the old row it is the other
    // way round. Dropping either column would invite picking the wrong one.
    const opus55 = [
      { n: 2, label: "Opus (1M context)", description: "Opus 5.5 with 1M context · Best", modelName: "Opus 5.5 with 1M context", current: false },
      { n: 6, label: "Opus 5 (1M context)", description: "Newer version available · select Opus", modelName: "Newer version available", current: true },
    ];
    expect(formatPickerRows(opus55)).toBe(
      [
        "  2  Opus (1M context)    Opus 5.5 with 1M context",
        "✔ 6  Opus 5 (1M context)  Newer version available",
      ].join("\n")
    );
  });
});

describe("the confirmation and what claude says it did", () => {
  it("finds which option says Yes", () => {
    // An index, not a key: the answer is given by walking the cursor there,
    // the same way every other dialog is answered.
    expect(switchConfirmYes(CONFIRM, W)).toBe(0);
  });

  it("is absent when no confirmation is up", () => {
    expect(switchConfirmYes(PICKER, W)).toBeNull();
    expect(switchConfirmYes(IDLE, W)).toBeNull();
  });

  it("takes claude's own word for what a /model did", () => {
    // The three shapes, captured off a real pane. The name is taken whole:
    // "(1M context)" and a trailing "(default)" are part of what claude calls
    // the model, and trimming either would name a different row.
    const pane = [
      "❯ /model",
      "  \u23BF  Kept model as Opus 5 (1M context)",
      "❯ /model",
      "  \u23BF  Set model to Fable 5.1 for this session only",
      "❯ /model",
      "  \u23BF  Set model to Opus 5 (1M context) (default) for this session only",
    ].join("\n");
    expect(lastModelNotice(pane)).toMatchObject({
      kind: "set",
      model: "Opus 5 (1M context) (default)",
    });
  });

  it("reads the one that did not switch as such", () => {
    const pane = "  \u23BF  Kept model as Opus 5 (1M context)";
    expect(lastModelNotice(pane)).toMatchObject({
      kind: "kept",
      model: "Opus 5 (1M context)",
    });
  });

  it("does not read prose in the conversation as a result line", () => {
    // cork's own messages are drawn in the same pane. Only the "⎿" claude puts
    // under a command's result makes a line a result.
    const pane = [
      "● I would say: Set model to Fable 5.1 for this session only",
      "  Kept model as Opus 5 (1M context) is the other shape.",
    ].join("\n");
    expect(lastModelNotice(pane)).toBeNull();
  });

  it("has nothing to say about a pane where no /model has run", () => {
    expect(lastModelNotice(IDLE)).toBeNull();
  });
});

describe("parseModelPicker drawn under a slash command's echo", () => {
  // Captured off a real cork session on claude 2.1.310, 156 wide: the rule
  // follows the previous command's echo with no blank line between.
  const UNDER_ECHO = `
❯ /artifacts
  ⎿  Artifacts panel closed
▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔
   Select model
   Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names, specify with --model.

     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks
   ❯ 2.  Opus 5.5 ✔             For complex work and everyday tasks
     3.  Fable 5.1              For your toughest challenges
     4.  Sonnet 5.5             Most efficient for simpler tasks
     5.  Haiku 5.5              Fastest for quick answers
     6.  Haiku 4.5              Fastest for quick answers
     7.  Sonnet 5               Efficient for routine tasks
     8.  Opus 5                 Best for everyday, complex tasks
     9.  Fable 5                Most capable for your hardest and longest-running tasks
   ↓ 10. Opus 4.8               Best for everyday, complex tasks
      … +3 models

   ◐ Medium effort (default) ←/→ to adjust

   Use /fast to turn on Fast mode (Opus 5.5).

   Enter to set as default · s to use this session only · Esc to cancel
`;

  it("is not taken for the input box", () => {
    const view = parseModelPicker(UNDER_ECHO, 156);
    expect(view).not.toBeNull();
    expect(view!.cursor).toBe(1);
    expect(view!.rows[1].label).toBe("Opus 5.5");
  });

  it("takes no model name from a description without a ·", () => {
    // The label is the model here; the right column is prose. Read as a name,
    // "Already on" said "For complex work and everyday tasks".
    const rows = parseModelPicker(UNDER_ECHO, 156)!.rows;
    expect(rows[0].modelName).toBe("Opus 5.5");
    expect(rows[1].modelName).toBe("");
    expect(formatPickerRows(rows.slice(0, 3))).toBe(
      [
        "  1  Default (recommended)  Opus 5.5",
        "✔ 2  Opus 5.5",
        "  3  Fable 5.1",
      ].join("\n")
    );
  });
});

describe("parseModelPicker with a notice on its rule", () => {
  // Captured off claude 2.1.310, 156 wide: a picker opened within ten seconds
  // of the last one closing carries "◐ medium · /effort" on its rule.
  const NOTICE_ON_RULE = `


▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔ ◐ medium · /effort ▔
   Select model
   Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names, specify with --model.

     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks
   ❯ 2.  Opus 5.5 ✔             For complex work and everyday tasks
     3.  Fable 5.1              For your toughest challenges
     4.  Sonnet 5.5             Most efficient for simpler tasks
     5.  Haiku 5.5              Fastest for quick answers
     6.  Haiku 4.5              Fastest for quick answers
     7.  Sonnet 5               Efficient for routine tasks
     8.  Opus 5                 Best for everyday, complex tasks
     9.  Fable 5                Most capable for your hardest and longest-running tasks
   ↓ 10. Opus 4.8               Best for everyday, complex tasks
      … +3 models

   ◐ Medium effort (default) ←/→ to adjust

   Use /fast to turn on Fast mode (Opus 5.5).

   Enter to set as default · s to use this session only · Esc to cancel
`;

  it("still reads the picker", () => {
    const view = parseModelPicker(NOTICE_ON_RULE, 156);
    expect(view).not.toBeNull();
    expect(view!.cursor).toBe(1);
    expect(view!.rows[1].label).toBe("Opus 5.5");
  });
});
