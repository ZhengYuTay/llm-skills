#!/usr/bin/env bun
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";

const repoRoot = path.resolve(import.meta.dir, "..");
const pluginDir = path.join(repoRoot, "plugins", "neon-codemode");

function must(cmd: string, args: string[], cwd = repoRoot) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", stdio: "pipe" });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout;
}

// 1. Version parity check
const agyPkg = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
const claudePkg = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
const serverSrc = fs.readFileSync(path.join(pluginDir, "server.ts"), "utf8");
const srvVer = serverSrc.match(/const VERSION = "([^"]+)"/)?.[1];
if (!srvVer || agyPkg.version !== claudePkg.version || agyPkg.version !== srvVer) {
  throw new Error(`Version mismatch: plugin.json=${agyPkg.version}, .claude-plugin=${claudePkg.version}, server.ts=${srvVer}`);
}
console.log(`✔ Version parity: ${srvVer}`);

// 2. Shell script syntax & supply-chain invariant
must("sh", ["-n", path.join(pluginDir, "bin", "bun-exec.sh")]);
const bootSrc = fs.readFileSync(path.join(pluginDir, "bin", "bun-exec.sh"), "utf8").split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
if (/curl[^|\n]*\|\s*(?:ba)?sh/.test(bootSrc)) {
  throw new Error("Supply-chain violation: curl | sh found in bin/bun-exec.sh");
}
const shaMatches = bootSrc.match(/[0-9a-f]{64}/g) || [];
if (shaMatches.length < 2) throw new Error(`Expected >=2 pinned SHA-256 checksums in bin/bun-exec.sh, found ${shaMatches.length}`);
console.log(`✔ bin/bun-exec.sh syntax & ${shaMatches.length} pinned SHA-256 checksums intact`);

// 3. Unit & MCP integration tests
const t0 = performance.now();
const testOut = must("bun", ["test", path.join(repoRoot, "tests", "neon-codemode")]);
console.log(`✔ bun test passed in ${((performance.now() - t0) / 1000).toFixed(2)}s`);
for (const l of testOut.split("\n").filter((x) => /pass|fail|Ran /.test(x))) console.log("  " + l.trim());

// 4. Strict AGY + Claude plugin & marketplace validation
must("agy", ["plugin", "validate", "--strict", pluginDir]);
console.log("✔ agy plugin validate --strict passed");
must("claude", ["plugin", "validate", pluginDir]);
console.log("✔ claude plugin validate (plugin) passed");
must("claude", ["plugin", "validate", repoRoot]);
console.log("✔ claude plugin validate (marketplace) passed");