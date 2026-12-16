import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Skill injection has two halves that must agree, and nothing at runtime
 * complains when they stop agreeing: writeSkills puts SKILL.md somewhere, and
 * startOptions tells the agent where to look via `addDirs` (Claude's
 * additionalDirectories). If either side drifts, sessions still start,
 * messages still get answered — the model just silently never learns the
 * new-chat flow.
 *
 * What these tests can prove: cork passes the agent dir in addDirs, and the
 * file it writes lands at the layout claude scans under it. What they cannot
 * prove: that claude honours it at all. That is an external contract of the
 * claude binary, verified by hand with a probe skill, not here.
 */
const WS = "/tmp/cork-skill-injection-ws";

let dir: string;

async function load() {
  vi.resetModules(); // paths.ts reads CORK_DIR at import time
  const [{ SessionManager }, { paths }, skill, store] = await Promise.all([
    import("../src/session/manager.js"),
    import("../src/config/paths.js"),
    import("../src/skills/index.js"),
    import("../src/session/store.js"),
  ]);
  const mgr = new SessionManager({
    defaultWorkspace: WS,
    claude: { permissionMode: "default", extraArgs: [] },
    channels: {},
  } as never) as any;
  // Never read PATH from a login shell.
  vi.spyOn(mgr, "panePath").mockReturnValue(process.env.PATH ?? "");
  const addDirs = (resume = false, key = "sess-key"): string[] => mgr.startOptions(key, META, resume).addDirs ?? [];
  return { mgr, paths, addDirs, ...skill, sessionDir: store.sessionDir };
}

const META = { sessionId: "sess-1", channel: "lark", chatId: "oc_1", workspace: WS } as never;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cork-skill-inject-"));
  process.env.CORK_DIR = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CORK_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("addDirs skill injection", () => {
  it("passes the agent dir in addDirs", async () => {
    const { addDirs, paths } = await load();
    expect(addDirs()).toContain(paths.agentDir);
  });

  it("also passes it when resuming an existing claude session", async () => {
    // A resumed session takes a different branch (resume vs newId). The skill
    // has to load either way, or every pre-existing group loses new-chat.
    const { mgr, addDirs, paths } = await load();
    expect(mgr.startOptions("sess-key", META, true).resume).toBe("sess-1");
    expect(addDirs(true)).toContain(paths.agentDir);
  });

  it("writes the skill at the layout claude scans under an added dir", async () => {
    // claude looks for <added-dir>/.claude/skills/<name>/SKILL.md. This pins
    // the relative path so shortening it (a tempting ~/.cork/skills/cork
    // simplification) fails loudly instead of silently hiding the skill.
    const { paths, skillPath } = await load();
    expect(path.relative(paths.agentDir, skillPath("cork"))).toBe(
      path.join(".claude", "skills", "cork", "SKILL.md")
    );
  });

  it("writeSkills leaves a readable SKILL.md inside the dir that gets passed", async () => {
    const { addDirs, paths, writeSkills, SKILL_NAMES } = await load();
    writeSkills();

    const added = addDirs().find((d) => d === paths.agentDir)!;
    for (const name of SKILL_NAMES) {
      const file = path.join(added, ".claude", "skills", name, "SKILL.md");
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toContain(`name: ${name}`);
    }
  });

  it("adds the session's own dir, so the model can reach its autopilot files", async () => {
    // GOAL.md / PROJECT.md / AUTOPILOT.json live under ~/.cork/sessions/<id>,
    // which is outside the workspace and outside agentDir.
    const { addDirs, sessionDir } = await load();
    expect(addDirs(false, "sess-key")).toContain(sessionDir("sess-key"));
  });

  it("creates the dir even when the template is unreadable", async () => {
    // An added dir pointing at a nonexistent path can be fatal to the launch,
    // so a failed template must cost the skill, not every session.
    const { addDirs, paths, writeSkills } = await load();
    const readFileSync = vi
      .spyOn(fs, "readFileSync")
      .mockImplementation(() => {
        throw new Error("template missing");
      });
    try {
      expect(() => writeSkills()).not.toThrow();
    } finally {
      readFileSync.mockRestore();
    }

    expect(fs.existsSync(paths.agentDir)).toBe(true);
    expect(addDirs()).toContain(paths.agentDir);
  });
});
