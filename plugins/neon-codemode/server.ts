import * as fs from "fs";
import * as path from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";

const MAX_TOTAL_CHARS = 9800;

function parseInputBlocks(source: string): { code: string; inputs: Record<string, string> } {
  const inputs: Record<string, string> = {};
  const lines = source.split("\n");
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const m = lines[i].match(/^\s*\/\/\s*@input:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*<<['"]?([A-Za-z0-9_-]+)['"]?\s*$/);
    if (m) {
      const [, name, delim] = m;
      i++;
      const buf: string[] = [];
      while (i < lines.length && lines[i] !== delim) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length && lines[i] === delim) i++;
      inputs[name] = buf.join("\n");
    } else {
      outLines.push(lines[i]);
      i++;
    }
  }
  return { code: outLines.join("\n"), inputs };
}

function headTail(text: string, maxChars: number, headRatio = 0.35, saveFull = true): string {
  if (text.length <= maxChars) return text;
  let savedNote = "";
  if (saveFull) {
    const fullPath = path.join(tmpdir(), `codemode-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.log`);
    fs.writeFileSync(fullPath, text, "utf8");
    savedNote = `; full output saved to ${fullPath}`;
  }
  const headN = Math.floor(maxChars * headRatio);
  const tailN = Math.max(0, maxChars - headN);
  const cut = text.length - headN - tailN;
  return (
    text.slice(0, headN) +
    `\n[... ${cut} chars cut${savedNote} ...]\n` +
    text.slice(text.length - tailN)
  );
}

function isGrepHitArray(v: unknown): v is Array<{ file: string; line: number; text: string }> {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    typeof v[0] === "object" &&
    v[0] !== null &&
    typeof (v[0] as any).file === "string" &&
    typeof (v[0] as any).line === "number" &&
    typeof (v[0] as any).text === "string"
  );
}

function compactFormat(v: unknown): string {
  if (typeof v === "string") return v;
  if (isGrepHitArray(v)) {
    return v.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
  }
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) {
    return JSON.stringify(v);
  }
  const oneLine = JSON.stringify(v);
  if (oneLine && oneLine.length <= 140) return oneLine;
  return JSON.stringify(v, null, 2);
}

// Compact, unescaped section renderer.
// Only shrinks oversized sections if the total rendered output actually exceeds MAX_TOTAL_CHARS!
function formatReturnValue(ret: unknown, budget = MAX_TOTAL_CHARS): string {
  if (typeof ret === "string") return headTail(ret, budget, 0.4, true);
  if (isGrepHitArray(ret)) return headTail(compactFormat(ret), budget, 0.4, true);
  if (ret === null || typeof ret !== "object" || Array.isArray(ret)) {
    return headTail(compactFormat(ret), budget, 0.4, true);
  }

  const entries = Object.entries(ret as Record<string, unknown>);
  const sections = entries.map(([k, v]) => {
    const formatted = compactFormat(v);
    const text = formatted.includes("\n") ? `## ${k}\n${formatted}` : `## ${k}: ${formatted}`;
    return { k, text };
  });

  const full = sections.map((s) => s.text).join("\n\n");
  if (full.length <= budget) return full;

  const fullPath = path.join(tmpdir(), `codemode-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.log`);
  fs.writeFileSync(fullPath, full, "utf8");

  const overhead = sections.length * 4 + 100;
  let remaining = Math.max(1000, budget - overhead);
  const sorted = [...sections].sort((a, b) => a.text.length - b.text.length);
  const caps = new Map<string, number>();

  for (let i = 0; i < sorted.length; i++) {
    const leftCount = sorted.length - i;
    const fairShare = Math.floor(remaining / leftCount);
    const s = sorted[i];
    if (s.text.length <= fairShare) {
      caps.set(s.k, s.text.length);
      remaining -= s.text.length;
    } else {
      caps.set(s.k, fairShare);
      remaining -= fairShare;
    }
  }

  const bounded = sections.map((s) => {
    const cap = caps.get(s.k) ?? 2000;
    return s.text.length <= cap ? s.text : headTail(s.text, cap, 0.4, false);
  });
  return bounded.join("\n\n") + `\n\n[Full output saved to ${fullPath}]`;
}

function resolveWorkspaceCwd(workdir?: string): string {
  if (workdir && workdir.trim()) return path.resolve(workdir);
  const cur = process.cwd();
  const idx = cur.indexOf(`${path.sep}.agents${path.sep}`);
  if (idx > 0) return cur.slice(0, idx);
  if (cur.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins`)) {
    throw new Error("Missing required `cwd` argument. Pass the workspace path from `[Workspace Map] cwd=...`.");
  }
  return cur;
}

async function runCode(rawCode: string, workdir?: string) {
  let cwd: string;
  try {
    cwd = resolveWorkspaceCwd(workdir);
  } catch (e: any) {
    return { isError: true, text: `Error: ${e.message}` };
  }

  const { code, inputs } = parseInputBlocks(rawCode);
  const logs: string[] = [];
  const changed = new Set<string>();
  const resolveSafe = (rel: string) => path.resolve(cwd, rel);

  const helpers = {
    cwd,
    inputs,
    fs,
    path,
    Bun,
    read(relPath: string, startLine?: number, endLine?: number): string {
      const content = fs.readFileSync(resolveSafe(relPath), "utf8");
      if (startLine === undefined && endLine === undefined) return content;
      const lines = content.split("\n");
      const s = Math.max(1, startLine ?? 1) - 1;
      const e = endLine === undefined ? lines.length : endLine;
      return lines
        .slice(s, e)
        .map((l, idx) => `${s + idx + 1}: ${l}`)
        .join("\n");
    },
    readMany(relPaths: string[]): string {
      return relPaths
        .map((p) => `=== ${p} ===\n${fs.readFileSync(resolveSafe(p), "utf8")}`)
        .join("\n");
    },
    write(relPath: string, content: string): string {
      const abs = resolveSafe(relPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
      changed.add(path.relative(cwd, abs));
      return `wrote ${relPath} (${content.length} chars)`;
    },
    edit(
      relPath: string,
      target: string | RegExp,
      replacement: string | ((...args: any[]) => string),
      opts?: { all?: boolean }
    ): string {
      const abs = resolveSafe(relPath);
      const src = fs.readFileSync(abs, "utf8");
      if (target instanceof RegExp) {
        const flags = opts?.all && !target.flags.includes("g") ? target.flags + "g" : target.flags;
        const re = new RegExp(target.source, flags);
        const matches = [...src.matchAll(new RegExp(target.source, flags.includes("g") ? flags : flags + "g"))];
        if (matches.length === 0) throw new Error(`edit(${relPath}): regex ${target} matched 0 times`);
        if (matches.length > 1 && !re.global && !opts?.all) {
          throw new Error(`edit(${relPath}): regex ${target} matched ${matches.length} times; use /g or { all: true }`);
        }
        const next = src.replace(re, replacement as any);
        fs.writeFileSync(abs, next, "utf8");
        changed.add(path.relative(cwd, abs));
        return `edited ${relPath} (${re.global ? matches.length : 1} replacement(s))`;
      }
      const parts = src.split(target);
      const count = parts.length - 1;
      if (count === 0) {
        const firstLine = target.split("\n")[0].trim().slice(0, 40);
        const near = src
          .split("\n")
          .map((l, i) => ({ i: i + 1, l }))
          .filter((x) => firstLine && x.l.includes(firstLine))
          .slice(0, 5)
          .map((x) => `  L${x.i}: ${x.l.trim()}`)
          .join("\n");
        throw new Error(`edit(${relPath}): target not found.${near ? `\nSimilar lines:\n${near}` : ""}`);
      }
      if (count > 1 && !opts?.all) {
        const lines = src.split("\n");
        const hits: string[] = [];
        let idx = 0;
        while ((idx = src.indexOf(target, idx)) !== -1 && hits.length < 5) {
          const lineNo = src.slice(0, idx).split("\n").length;
          hits.push(`  L${lineNo}: ${(lines[lineNo - 1] || "").trim()}`);
          idx += target.length;
        }
        throw new Error(
          `edit(${relPath}): target matched ${count} times; pass { all: true } or narrow target:\n${hits.join("\n")}`
        );
      }
      const repStr = typeof replacement === "function" ? replacement(target) : replacement;
      const next = opts?.all ? parts.join(repStr) : src.replace(target, repStr);
      fs.writeFileSync(abs, next, "utf8");
      changed.add(path.relative(cwd, abs));
      return `edited ${relPath} (${opts?.all ? count : 1} replacement(s))`;
    },
    glob(pattern: string): string[] {
      const g = new Bun.Glob(pattern);
      const out: string[] = [];
      for (const f of g.scanSync({ cwd, onlyFiles: true })) {
        if (f.startsWith(".git/") || f.startsWith("node_modules/") || f.startsWith(".agents/")) continue;
        out.push(f);
      }
      return out.sort();
    },
    grep(pattern: string | RegExp, relPath?: string): Array<{ file: string; line: number; text: string }> {
      const isRe = pattern instanceof RegExp;
      const pat = isRe ? pattern.source : String(pattern);
      const baseArgs = ["--json", "--no-heading", "-n"];
      if (isRe && pattern.ignoreCase) baseArgs.push("-i");
      const runRg = (extra: string[]) => {
        const args = [...baseArgs, ...extra, "--", pat];
        if (relPath) args.push(relPath);
        return spawnSync("rg", args, { cwd, encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
      };
      let r = runRg([]);
      if (r.status === 2 && !isRe) {
        r = runRg(["-F"]);
      }
      const hits: Array<{ file: string; line: number; text: string }> = [];
      for (const line of (r.stdout || "").split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "match") {
            hits.push({
              file: ev.data.path.text,
              line: ev.data.line_number,
              text: ev.data.lines.text.replace(/\r?\n$/, ""),
            });
          }
        } catch {}
      }
      return hits;
    },
    sh(command: string, opts?: { maxChars?: number }): { code: number; stdout: string; stderr: string; output: string } {
      const maxC = opts?.maxChars ?? 2400;
      const r = spawnSync("sh", ["-c", command], {
        cwd,
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 20 * 1024 * 1024,
      });
      const stdoutRaw = r.stdout || "";
      const stderrRaw = r.stderr || "";
      const combined = [stdoutRaw, stderrRaw].filter(Boolean).join("\n");
      // Keep stdout/stderr non-enumerable so returning `sh(...)` inside an object doesn't serialize the text twice!
      const result: any = {
        code: r.status ?? 1,
        output: headTail(combined, maxC, 0.15, true),
      };
      Object.defineProperties(result, {
        stdout: { value: headTail(stdoutRaw, maxC, 0.15, false), enumerable: false },
        stderr: { value: headTail(stderrRaw, maxC, 0.15, false), enumerable: false },
      });
      return result;
    },
    console: {
      log: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x)).join(" ")),
      error: (...a: unknown[]) => logs.push("[err] " + a.map((x) => compactFormat(x)).join(" ")),
      warn: (...a: unknown[]) => logs.push("[warn] " + a.map((x) => compactFormat(x)).join(" ")),
    },
  };

  const keys = Object.keys(helpers);
  const vals = Object.values(helpers);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  try {
    const fn = new AsyncFunction(...keys, code);
    const ret = await fn(...vals);
    const footer = changed.size > 0 ? `[Changed files: ${[...changed].sort().join(", ")}]` : "";
    const logBlock = logs.join("\n");
    const overhead = (logBlock ? logBlock.length + 2 : 0) + (footer ? footer.length + 2 : 0);
    const retBudget = Math.max(2000, MAX_TOTAL_CHARS - overhead);
    const parts: string[] = [];
    if (logBlock) parts.push(logBlock);
    if (ret !== undefined) parts.push(formatReturnValue(ret, retBudget));
    if (footer) parts.push(footer);
    const text = parts.join("\n\n") || "(ok)";
    return { isError: false, text: headTail(text, MAX_TOTAL_CHARS, 0.4, true) };
  } catch (err: any) {
    const parts: string[] = [];
    if (logs.length > 0) parts.push("Logs before error:\n" + logs.join("\n"));
    parts.push(`Error: ${err?.stack || err?.message || String(err)}`);
    if (changed.size > 0) parts.push(`[Changed files before error: ${[...changed].sort().join(", ")}]`);
    return { isError: true, text: headTail(parts.join("\n"), MAX_TOTAL_CHARS, 0.35, true) };
  }
}

function send(msg: Record<string, unknown>) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const TOOL_DEF = {
  name: "execute",
  description:
    "Run a JS/TS script in Bun inside the workspace to batch file reads, grep/glob searches, edits, log parsing, and shell tests in one turn. " +
    "Always pass `cwd` (from `[Workspace Map]`). " +
    "Globals: read(path,start?,end?), readMany(paths)->string, write(path,content), edit(path,targetOrRegex,replacement,{all?}), glob(pattern), grep(pattern,path?), sh(cmd,{maxChars?}), inputs (from `// @input: name <<'EOF'` blocks), fs, path, Bun, cwd.",
  inputSchema: {
    type: "object",
    properties: {
      cwd: { type: "string", description: "Workspace root path (from `[Workspace Map] cwd=...`)." },
      code: { type: "string", description: "Async JS/TS script body (top-level await supported). May begin with `// @input: name <<'EOF'` raw blocks." },
    },
    required: ["cwd", "code"],
  },
};

let buf = "";
let queue: Promise<void> = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let req: any;
    try {
      req = JSON.parse(line);
    } catch {
      continue;
    }
    queue = queue.then(async () => {
      const { id, method, params } = req;
      if (method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "neon-codemode", version: "0.6.0" },
          },
        });
      } else if (method === "notifications/initialized") {
        // no-op
      } else if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: [TOOL_DEF] } });
      } else if (method === "tools/call") {
        if (params?.name !== "execute") {
          send({
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: `Unknown tool: ${params?.name}` }] },
          });
          return;
        }
        const res = await runCode(params?.arguments?.code || "", params?.arguments?.cwd);
        send({
          jsonrpc: "2.0",
          id,
          result: {
            isError: res.isError,
            content: [{ type: "text", text: res.text }],
          },
        });
      } else if (id !== undefined) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        });
      }
    });
  }
});
process.stdin.on("end", () => {
  queue.then(() => process.exit(0));
});
