import { readFileSync, existsSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { spawnSync } from "child_process";

const raw = readFileSync(0, "utf8");
const input = raw.trim() ? JSON.parse(raw) : {};
const cwd = input.cwd || (input.workspacePaths && input.workspacePaths[0]) || process.cwd();

function sh(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? (r.stdout || "").trim() : "";
}

let files = sh("git", ["ls-files"]).split("\n").filter(Boolean);
let isGit = files.length > 0;
if (!isGit) {
  try {
    files = readdirSync(cwd).filter((f) => !f.startsWith(".")).sort();
  } catch {}
}

let scriptsLine = "";
const pkgPath = join(cwd, "package.json");
if (existsSync(pkgPath)) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (pkg.scripts && typeof pkg.scripts === "object") {
      scriptsLine =
        "Scripts: " +
        Object.entries(pkg.scripts)
          .slice(0, 15)
          .map(([k, v]) => `${k}=\`${String(v).replace(/\s+/g, " ").slice(0, 80)}\``)
          .join(", ");
    }
  } catch {}
}

let mapLine = "";
if (!isGit) {
  mapLine = `Top-level entries (${files.length}): ${files.slice(0, 60).join(", ")}`;
} else if (files.length <= 65) {
  mapLine = `Tracked files (${files.length}): ${files.join(", ")}`;
} else {
  // Compact directory tree summary for large repos / monorepos
  const rootFiles = files.filter((f) => !f.includes("/")).slice(0, 20);
  const dirCounts = new Map<string, number>();
  for (const f of files) {
    if (!f.includes("/")) continue;
    const parts = f.split("/");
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

const summary = [`[Workspace Map] cwd=${cwd}`, scriptsLine, mapLine].filter(Boolean).join("\n");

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
