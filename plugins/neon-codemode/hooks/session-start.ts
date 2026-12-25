import { readFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";

const raw = readFileSync(0, "utf8");
const input = raw.trim() ? JSON.parse(raw) : {};
const cwd = input.cwd || (input.workspacePaths && input.workspacePaths[0]) || process.cwd();

function sh(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 2500 });
  return r.status === 0 ? (r.stdout || "").trim() : "";
}

let files = sh("git", ["ls-files"]).split("\n").filter(Boolean);
const isGit = files.length > 0;
if (!isGit) {
  try {
    files = readdirSync(cwd).filter((f) => !f.startsWith(".")).sort();
  } catch {}
}

// 1-line git context (branch, short HEAD, dirty count)
let gitLine = "";
if (isGit) {
  const branch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const sha = sh("git", ["rev-parse", "--short", "HEAD"]);
  const statusOut = sh("git", ["status", "--porcelain"]);
  const dirty = statusOut ? statusOut.split("\n").filter(Boolean).length : 0;
  if (branch || sha) {
    gitLine = `git=${branch}@${sha}${dirty > 0 ? ` (${dirty} dirty)` : " (clean)"}`;
  }
}

// Polyglot project & command hints
const projectHints: string[] = [];

const pkgPath = join(cwd, "package.json");
if (existsSync(pkgPath)) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg.scripts && typeof pkg.scripts === "object") {
      projectHints.push(
        "Scripts: " +
          Object.entries(pkg.scripts)
            .slice(0, 15)
            .map(([k, v]) => `${k}=\`${String(v).replace(/\s+/g, " ").slice(0, 80)}\``)
            .join(", ")
      );
    }
  } catch {}
}

const cargoPath = join(cwd, "Cargo.toml");
if (existsSync(cargoPath)) {
  try {
    const cargo = readFileSync(cargoPath, "utf8");
    const membersM = cargo.match(/members\s*=\s*\[([\s\S]*?)\]/);
    if (membersM) {
      const members = [...membersM[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).slice(0, 15);
      if (members.length) projectHints.push(`Rust workspace: ${members.join(", ")}`);
    } else {
      const nameM = cargo.match(/^\s*name\s*=\s*"([^"]+)"/m);
      if (nameM) projectHints.push(`Rust crate: ${nameM[1]}`);
    }
  } catch {}
}

const goModPath = join(cwd, "go.mod");
if (existsSync(goModPath)) {
  try {
    const modM = readFileSync(goModPath, "utf8").match(/^module\s+(\S+)/m);
    if (modM) projectHints.push(`Go module: ${modM[1]}`);
  } catch {}
}

const pyprojPath = join(cwd, "pyproject.toml");
if (existsSync(pyprojPath)) {
  try {
    const py = readFileSync(pyprojPath, "utf8");
    const nameM = py.match(/^\s*name\s*=\s*"([^"]+)"/m);
    if (nameM) projectHints.push(`Python project: ${nameM[1]}`);
  } catch {}
}

const makefilePath = join(cwd, "Makefile");
if (existsSync(makefilePath) && projectHints.length < 3) {
  try {
    const targets = [...readFileSync(makefilePath, "utf8").matchAll(/^([A-Za-z0-9_.-]+):(?!=)/gm)]
      .map((m) => m[1])
      .filter((t) => !t.startsWith("."))
      .slice(0, 12);
    if (targets.length) projectHints.push(`Make targets: ${targets.join(", ")}`);
  } catch {}
}

let mapLine = "";
if (!isGit) {
  mapLine = `Top-level entries (${files.length}): ${files.slice(0, 60).join(", ")}`;
} else if (files.length <= 65) {
  mapLine = `Tracked files (${files.length}): ${files.join(", ")}`;
} else {
  const rootFiles = files.filter((f) => !f.includes("/")).slice(0, 20);
  const dirCounts = new Map<string, number>();
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length === 1) continue;
    const key = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
    dirCounts.set(key, (dirCounts.get(key) || 0) + 1);
  }
  const topDirs = [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 35)
    .map(([d, n]) => `${d}(${n})`);
  mapLine = [
    `Tracked files: ${files.length}`,
    rootFiles.length ? `Root: ${rootFiles.join(", ")}` : "",
    `Dirs: ${topDirs.join(", ")}${dirCounts.size > 35 ? ` ... (+${dirCounts.size - 35} dirs)` : ""}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const header = `[Workspace Map] cwd=${cwd}${gitLine ? ` | ${gitLine}` : ""}`;
const summary = [header, ...projectHints, mapLine].filter(Boolean).join("\n");

const isClaude = Boolean(process.env.CLAUDE_PLUGIN_ROOT || input.hook_event_name === "SessionStart");

if (isClaude) {
  let protocol = "";
  try {
    const rulesPath = join(import.meta.dir, "..", "rules", "AGENTS.md");
    if (existsSync(rulesPath)) {
      protocol = readFileSync(rulesPath, "utf8")
        .replace(
          /Prefer `codemode` `execute` over one-by-one[^\n]+/,
          "Prefer `mcp__plugin_neon-codemode_codemode__execute` (codemode `execute`) over repeated `Bash` recon/scripting chains or one-by-one `Read`/`Edit`/`Write`/`Grep`/`Glob` calls whenever inspecting multiple files/commands, slicing large codebases, or making batched edits. If it is a deferred tool, load it once via `ToolSearch({ query: \"select:mcp__plugin_neon-codemode_codemode__execute\" })` before calling it. Always pass `cwd` (from `[Workspace Map]`)."
        )
        .replace(/native `run_command`/g, "native `Bash` (with `run_in_background`)");
    }
  } catch {}
  const additionalContext = protocol ? `${summary}\n\n${protocol.trim()}` : summary;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext,
      },
    })
  );
} else {
  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: summary,
          },
        },
      ],
    })
  );
}
