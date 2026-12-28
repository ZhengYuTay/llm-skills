import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";

const PLUGIN_DIR = path.resolve(import.meta.dir, "../../plugins/neon-codemode");

describe("neon-codemode hooks", () => {
  test("session-start works in AGY mode, Claude mode, unborn repo, and handles malformed stdin", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-hook-"));
    try {
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: "bun test" } }));
      fs.writeFileSync(path.join(tmp, "untracked.ts"), "export const x = 1;\n");
      spawnSync("git", ["init"], { cwd: tmp });

      // Unborn repo with 0 tracked files must list top-level entries (not "Tracked files (0):")
      const unbornRes = spawnSync("bun", ["run", path.join(PLUGIN_DIR, "hooks/session-start.ts")], {
        input: JSON.stringify({ workspacePaths: [tmp] }),
        encoding: "utf8",
      });
      expect(unbornRes.status).toBe(0);
      const unbornMsg = JSON.parse(unbornRes.stdout).injectSteps[0].systemMessage.systemMessage;
      expect(unbornMsg).toContain("Top-level entries");
      expect(unbornMsg).toContain("untracked.ts");

      spawnSync("git", ["add", "package.json"], { cwd: tmp });

      const agyRes = spawnSync("bun", ["run", path.join(PLUGIN_DIR, "hooks/session-start.ts")], {
        input: JSON.stringify({ workspacePaths: [tmp] }),
        encoding: "utf8",
      });
      expect(agyRes.status).toBe(0);
      const agyJson = JSON.parse(agyRes.stdout);
      expect(agyJson.injectSteps[0].systemMessage.systemMessage).toContain(`[Workspace Map] cwd=${tmp}`);
      expect(agyJson.injectSteps[0].systemMessage.systemMessage).toContain("Scripts: test=");

      const claudeRes = spawnSync("bun", ["run", path.join(PLUGIN_DIR, "hooks/session-start.ts")], {
        input: JSON.stringify({ hook_event_name: "SessionStart", cwd: tmp }),
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_DIR },
        encoding: "utf8",
      });
      expect(claudeRes.status).toBe(0);
      const claudeJson = JSON.parse(claudeRes.stdout);
      const ctx = claudeJson.hookSpecificOutput.additionalContext;
      expect(ctx.startsWith("[neon-codemode active]")).toBe(true);
      expect(ctx).toContain("mcp__plugin_neon-codemode_codemode__execute");
      expect(ctx).not.toContain("native `run_command`");

      const badRes = spawnSync("bun", ["run", path.join(PLUGIN_DIR, "hooks/session-start.ts")], {
        input: "{not-json",
        encoding: "utf8",
      });
      expect(badRes.status).toBe(0);

      const nullRes = spawnSync("bun", ["run", path.join(PLUGIN_DIR, "hooks/session-start.ts")], {
        input: "null",
        encoding: "utf8",
      });
      expect(nullRes.status).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});