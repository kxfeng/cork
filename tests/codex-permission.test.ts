import { describe, it, expect } from "vitest";
import { codexPolicy, CODEX_PERMISSION_MODES } from "../src/agent/codex.js";
import { CLAUDE_PERMISSION_MODES } from "../src/agent/claude.js";

describe("each agent's own permission modes", () => {
  it("Codex has its three, under its own names", () => {
    expect(CODEX_PERMISSION_MODES.map((m) => [m.mode, m.label])).toEqual([
      ["askForApproval", "Ask for approval"],
      ["approveForMe", "Approve for me"],
      ["fullAccess", "Full access"],
    ]);
  });

  it("Claude has the Agent SDK's, labelled as its apps do", () => {
    expect(CLAUDE_PERMISSION_MODES.map((m) => [m.mode, m.label])).toEqual([
      ["auto", "Auto"],
      ["default", "Manual"],
      ["acceptEdits", "Accept edits"],
      ["plan", "Plan"],
      ["bypassPermissions", "Bypass permissions"],
    ]);
  });

  it("a Codex mode says when to ask, who approves and what the sandbox is", () => {
    expect(codexPolicy("askForApproval")).toEqual({ approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" });
    expect(codexPolicy("approveForMe")).toEqual({ approvalPolicy: "on-request", approvalsReviewer: "auto_review", sandbox: "workspace-write" });
    expect(codexPolicy("fullAccess")).toEqual({ approvalPolicy: "never", approvalsReviewer: "user", sandbox: "danger-full-access" });
  });
});
