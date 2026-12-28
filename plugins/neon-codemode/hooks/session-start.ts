import { readFileSync, existsSync, readdirSync } from "fs";
import { join } from "path";

let raw = "";
try {
  raw = readFileSync(0, "utf8");
} catch {}

let input: any = {};
try {
  const parsed = raw.trim() ? JSON.parse(raw) : {};
  if (parsed && typeof parsed === "object") input = parsed;
} catch {}

const cwd = input.cwd || (input.workspacePaths && input.workspacePaths[0]) || process.cwd();

async function shAsync(cmd: string, args: string[], timeoutMs = 2500): Promise<string> {
  try {
    const proc = Bun.spawn([cmd, ...args], { cwd, stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, timeoutMs);
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      return code === 0 ? out.trim() : "";
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return "";
  }
}

// Run both git metadata queries in parallel (2 spawns total instead of 4 sequential)
const [lsOut, statusOut] = await Promise.all([
  shAsync("git", ["ls-files"]),
  shAsync("git", ["status", "--porcelain=v2", "--branch"]),
]);

let files = lsOut ? lsOut.split("\n").filter(Boolean) : [];
const isGit = files.length > 0;
if (!isGit) {
  try {
    files = readdirSync(cwd).filter((f) => !f.startsWith(".")).sort();
  } catch {}
}

// 1-line git context (branch, short HEAD, dirty count) from porcelain=v2 --branch
let gitLine = "";
if (isGit && statusOut) {
  let branch = "";
  let sha = "";
  let dirty = 0;
  for (const line of statusOut.split("\n")) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && oid !== "(initial)") sha = oid.slice(0, 7);
    } else if (!line.startsWith("#")) {
      dirty++;
    }
  }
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
    const pkgM = cargo.match(/\[package\][\s\S]*?name\s*=\s*"([^"]+)"/);
    if (membersM) {
      const crates = [...membersM[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      projectHints.push(`Rust workspace crates: ${crates.slice(0, 12).join(", ")}`);
    } else if (pkgM) {
      projectHints.push(`Rust crate: ${pkgM[1]}`);
    }
  } catch {}
}

const goModPath = join(cwd, "go.mod");
if (existsSync(goModPath)) {
  try {
    const goMod = readFileSync(goModPath, "utf8");
    const m = goMod.match(/^module\s+(\S+)/m);
    if (m) projectHints.push(`Go module: ${m[1]}`);
  } catch {}
}

const pyPath = join(cwd, "pyproject.toml");
if (existsSync(pyPath)) {
  try {
    const py = readFileSync(pyPath, "utf8");
    const m = py.match(/^name\s*=\s*"([^"]+)"/m);
    if (m) projectHints.push(`Python project: ${m[1]}`);
  } catch {}
}

const makePath = join(cwd, "Makefile");
if (existsSync(makePath)) {
  try {
    const mk = readFileSync(makePath, "utf8");
    const targets = [...mk.matchAll(/^([a-zA-Z0-9_-]+)\s*:(?!=)/gm)]
      .map((m) => m[1])
      .filter((t) => !t.startsWith(".") && t !== "PHONY");
    if (targets.length > 0) {
      projectHints.push(`Make targets: ${[...new Set(targets)].slice(0, 15).join(", ")}`);
    }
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
  const claudeBanner =
    `[neon-codemode active] For multi-file recon, symbol slicing, batched edits, or multi-command shell chains, load \`mcp__plugin_neon-codemode_codemode__execute\` on Turn 1 via \`ToolSearch({ query: "select:mcp__plugin_neon-codemode_codemode__execute" })\` and always pass \`cwd: "${cwd}"\`.`;
  let protocol = "";
  try {
    const rulesPath = join(import.meta.dir, "..", "rules", "AGENTS.md");
    if (existsSync(rulesPath)) {
      protocol = readFileSync(rulesPath, "utf8")
        .replace(
          /Prefer `codemode` `execute` over one-by-one[^\n]+/,
          "Prefer `mcp__plugin_neon-codemode_codemode__execute` (codemode `execute`) over repeated `Bash` recon/scripting chains or one-by-one `Read`/`Edit`/`Write`/`Grep`/`Glob` calls whenever inspecting multiple files/commands, slicing large codebases, or making batched edits. Load it once via `ToolSearch({ query: \"select:mcp__plugin_neon-codemode_codemode__execute\" })` and always pass `cwd` (from `[Workspace Map]`)."
        )
        .replace(/native `run_command`/g, "native `Bash` (with `run_in_background`)");
    }
  } catch {}
  const additionalContext = [claudeBanner, summary, protocol.trim()].filter(Boolean).join("\n\n");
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