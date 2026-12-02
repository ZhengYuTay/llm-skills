import * as fs from "fs";
import * as path from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { createRequire } from "module";

export interface BgJob {
  id: string;
  pid: number;
  proc: ReturnType<typeof Bun.spawn>;
  chunks: string;
  cursor: number;
  totalBytes: number;
  running: boolean;
  code: number | null;
  waiters: Array<() => void>;
}

export interface HostContext {
  stateByCwd: Map<string, Record<string, unknown>>;
  bgJobs: Map<string, BgJob>;
  nextBgId: () => string;
}

const MAX_TOTAL_CHARS = 9800;
const DEFAULT_SH_IN_MEMORY_MAX_CHARS = 4 * 1024 * 1024; // Full output in JS so JSON.parse / filter / state never break!
const DEFAULT_SH_TIMEOUT_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const SCRIPT_DEADLINE_MS = 150_000; // Strictly below AGY's 180s MCP timeout
const SH_RESULT_BRAND = Symbol("shResult");

const MAX_STATE_CWDS = 12;
const MAX_STATE_KEYS = 32;
const MAX_LAST_SPILL_CHARS = 2 * 1024 * 1024;
const MAX_BG_JOBS = 16;
const MAX_BG_BUFFER_CHARS = 512 * 1024;

function getCwdState(stateByCwd: Map<string, Record<string, unknown>>, cwd: string): Record<string, unknown> {
  let s = stateByCwd.get(cwd);
  if (s) {
    stateByCwd.delete(cwd);
    stateByCwd.set(cwd, s);
    return s;
  }
  if (stateByCwd.size >= MAX_STATE_CWDS) {
    const oldest = stateByCwd.keys().next().value;
    if (oldest !== undefined) stateByCwd.delete(oldest);
  }
  s = Object.create(null);
  stateByCwd.set(cwd, s);
  return s;
}

function pruneCwdState(s: Record<string, unknown>) {
  const keys = Object.keys(s);
  if (keys.length <= MAX_STATE_KEYS) return;
  const toDrop = keys.filter((k) => k !== "_last").slice(0, keys.length - MAX_STATE_KEYS);
  for (const k of toDrop) delete s[k];
}

function notifyJob(job: BgJob) {
  const w = job.waiters.splice(0, job.waiters.length);
  for (const fn of w) fn();
}

function appendJobOutput(job: BgJob, text: string) {
  if (!text) return;
  job.totalBytes += Buffer.byteLength(text, "utf8");
  job.chunks += text;
  if (job.chunks.length > MAX_BG_BUFFER_CHARS) {
    const drop = job.chunks.length - MAX_BG_BUFFER_CHARS;
    job.chunks = job.chunks.slice(drop);
    job.cursor = Math.max(0, job.cursor - drop);
  }
  notifyJob(job);
}

function evictOldBgJobs(bgJobs: Map<string, BgJob>) {
  if (bgJobs.size < MAX_BG_JOBS) return;
  for (const [id, job] of bgJobs) {
    if (!job.running) {
      bgJobs.delete(id);
      if (bgJobs.size < MAX_BG_JOBS) return;
    }
  }
}

function spillOutput(text: string, cwdState?: Record<string, unknown>): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const dir = path.join(tmpdir(), `neon-codemode-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fullPath = path.join(dir, `out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
  fs.writeFileSync(fullPath, text, { encoding: "utf8", mode: 0o600 });
  if (cwdState) {
    cwdState._last = text.length <= MAX_LAST_SPILL_CHARS ? text : text.slice(0, MAX_LAST_SPILL_CHARS);
  }
  return fullPath;
}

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

function headTail(
  text: string,
  maxChars: number,
  headRatio = 0.35,
  saveFull = true,
  cwdState?: Record<string, unknown>
): string {
  if (text.length <= maxChars) return text;
  let savedNote = "";
  if (saveFull) {
    const fullPath = spillOutput(text, cwdState);
    savedNote = `; full saved to ${fullPath} & state._last`;
  }
  const markerPreview = `\n[... ${text.length} chars cut${savedNote} ...]\n`;
  const usable = Math.max(200, maxChars - markerPreview.length);
  const headN = Math.floor(usable * headRatio);
  const tailN = Math.max(0, usable - headN);
  const cut = Math.max(0, text.length - headN - tailN);
  return (
    text.slice(0, headN) +
    `\n[... ${cut} chars cut${savedNote} ...]\n` +
    text.slice(text.length - tailN)
  );
}

interface OutlineItem {
  name: string;
  sig: string;
  start: number;
  end: number;
  indent: number;
  isTest: boolean;
}

const JS_REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void",
  "delete", "yield", "await", "else", "do", "new",
]);

function stripLinesForBraces(lines: string[], ext: string): string[] {
  const isRust = ext === ".rs";
  const isGo = ext === ".go";
  const isC = ext === ".c" || ext === ".h" || ext === ".cc" || ext === ".cpp" || ext === ".hpp";
  const isJsTs = ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs";

  const result: string[] = new Array(lines.length);
  let blockCommentDepth = 0;
  let rustRawHashes = -1;
  let inGoRaw = false;
  let inRustStr = false;
  let inTemplate = false;
  const templateBraceStack: number[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    let out = "";
    let quote: string | null = null;
    let prevNonWs = "";
    let prevWord = "";

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1] ?? "";

      if (blockCommentDepth > 0) {
        if (isRust && ch === "/" && next === "*") {
          blockCommentDepth++;
          i++;
        } else if (ch === "*" && next === "/") {
          blockCommentDepth--;
          i++;
        }
        continue;
      }

      if (rustRawHashes >= 0) {
        if (ch === '"') {
          let h = 0;
          while (h < rustRawHashes && line[i + 1 + h] === "#") h++;
          if (h === rustRawHashes) {
            i += h;
            rustRawHashes = -1;
            prevNonWs = '"';
            prevWord = "";
          }
        }
        continue;
      }

      if (inRustStr) {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === '"') {
          inRustStr = false;
          prevNonWs = '"';
          prevWord = "";
        }
        continue;
      }

      if (inGoRaw) {
        if (ch === "`") {
          inGoRaw = false;
          prevNonWs = "`";
          prevWord = "";
        }
        continue;
      }

      if (inTemplate) {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === "`") {
          inTemplate = false;
          prevNonWs = "`";
          prevWord = "";
          continue;
        }
        if (ch === "$" && next === "{") {
          templateBraceStack.push(0);
          inTemplate = false;
          i++;
          prevNonWs = "{";
          prevWord = "";
          continue;
        }
        continue;
      }

      if (quote) {
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        if (ch === quote) {
          prevNonWs = quote;
          prevWord = "";
          quote = null;
        }
        continue;
      }

      // Line comment
      if (ch === "/" && next === "/") break;

      // Block comment start
      if (ch === "/" && next === "*") {
        blockCommentDepth = 1;
        i++;
        continue;
      }

      // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
      if (isRust && (ch === "r" || ((ch === "b" || ch === "c") && next === "r"))) {
        const prev = i > 0 ? line[i - 1] : "";
        if (!/[A-Za-z0-9_]/.test(prev)) {
          const rPos = ch === "r" ? i : i + 1;
          let k = rPos + 1;
          while (k < line.length && line[k] === "#") k++;
          if (line[k] === '"') {
            rustRawHashes = k - (rPos + 1);
            i = k;
            continue;
          }
        }
      }

      // Double-quoted strings
      if (ch === '"') {
        if (isRust) inRustStr = true;
        else quote = '"';
        continue;
      }

      // Single-quoted strings / chars / Rust lifetimes
      if (ch === "'") {
        if (isRust) {
          const m = line
            .slice(i)
            .match(/^'(?:[^'\\]|\\(?:['"\\nrt0]|x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}))'/);
          if (m) {
            i += m[0].length - 1;
            prevNonWs = "'";
            prevWord = "";
          }
          // Otherwise it's a Rust lifetime ('a, '_, 'static) — not a quote!
          continue;
        }
        if (isC && i > 0 && /[0-9a-fA-F]/.test(line[i - 1]) && /[0-9a-fA-F]/.test(next)) {
          // C++ digit separator (e.g. 1'000)
          continue;
        }
        quote = "'";
        continue;
      }

      // Backtick strings (Go raw / JS-TS template)
      if (ch === "`") {
        if (isGo) {
          inGoRaw = true;
          continue;
        }
        if (isJsTs) {
          inTemplate = true;
          continue;
        }
        quote = "`";
        continue;
      }

      // JS/TS regex literals: /pattern/flags
      if (isJsTs && ch === "/") {
        const canStartRegex =
          prevNonWs === "" ||
          "([,{;:!?=+-*%^~<>&|".includes(prevNonWs) ||
          (prevWord !== "" && JS_REGEX_KEYWORDS.has(prevWord));
        if (canStartRegex) {
          let j = i + 1;
          let inClass = false;
          let closed = false;
          while (j < line.length) {
            const rc = line[j];
            if (rc === "\\" && j + 1 < line.length) {
              j += 2;
              continue;
            }
            if (rc === "[") inClass = true;
            else if (rc === "]") inClass = false;
            else if (rc === "/" && !inClass) {
              closed = true;
              break;
            }
            j++;
          }
          if (closed) {
            i = j;
            while (i + 1 < line.length && /[a-z]/i.test(line[i + 1])) i++;
            prevNonWs = "/";
            prevWord = "";
            continue;
          }
        }
      }

      // Track braces inside JS/TS template ${...} without leaking them into outer block depth
      if (templateBraceStack.length > 0) {
        if (ch === "{") {
          templateBraceStack[templateBraceStack.length - 1]++;
          prevNonWs = "{";
          prevWord = "";
          continue;
        }
        if (ch === "}") {
          const top = templateBraceStack[templateBraceStack.length - 1] - 1;
          if (top < 0) {
            templateBraceStack.pop();
            inTemplate = true;
          } else {
            templateBraceStack[templateBraceStack.length - 1] = top;
          }
          prevNonWs = "}";
          prevWord = "";
          continue;
        }
      }

      out += ch;
      if (!/\s/.test(ch)) {
        if (/[A-Za-z0-9_$]/.test(ch)) {
          prevWord = /[A-Za-z0-9_$]/.test(prevNonWs) ? prevWord + ch : ch;
        } else {
          prevWord = "";
        }
        prevNonWs = ch;
      }
    }

    result[lineIdx] = out;
  }

  return result;
}

function findBlockEndBrace(cleanLines: string[], startIdx: number): number {
  let depth = 0;
  let opened = false;
  for (let i = startIdx; i < cleanLines.length; i++) {
    const clean = cleanLines[i];
    for (let j = 0; j < clean.length; j++) {
      if (clean[j] === "{") {
        depth++;
        opened = true;
      } else if (clean[j] === "}") {
        depth--;
        if (opened && depth <= 0) return i;
      }
    }
    if (!opened && clean.trimEnd().endsWith(";")) return i;
  }
  return Math.min(cleanLines.length - 1, startIdx + 1);
}

function parsePythonOutline(lines: string[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (!m) continue;
    const indent = m[1].length;
    const name = m[3];
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const curIndent = lines[j].match(/^(\s*)/)![1].length;
      if (curIndent <= indent) break;
      end = j;
    }
    items.push({
      name,
      sig: lines[i].trim().slice(0, 100),
      start: i + 1,
      end: end + 1,
      indent: indent > 0 ? 1 : 0,
      isTest: name.startsWith("test_") || name.startsWith("Test"),
    });
  }
  return items;
}

function parseBraceOutline(lines: string[], ext: string): OutlineItem[] {
  const items: OutlineItem[] = [];
  const isRust = ext === ".rs";
  const isC = ext === ".c" || ext === ".h" || ext === ".cc" || ext === ".cpp" || ext === ".hpp";
  const isGo = ext === ".go";

  const cleanLines = stripLinesForBraces(lines, ext);
  let depth = 0;
  let pendingCfgTest = false;
  let testBlockEnd = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const clean = cleanLines[i];
    const hasCode = clean.trim().length > 0;

    if (isRust && /^#\[cfg\(test\)\]/.test(trimmed)) {
      pendingCfgTest = true;
    }

    let matchedName: string | null = null;
    const isTestDecl = pendingCfgTest || i <= testBlockEnd;

    if (depth <= 1 && hasCode) {
      if (isRust) {
        const m =
          trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+"[^"]+"\s+)?(fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)/) ||
          trimmed.match(/^(?:unsafe\s+)?(impl)(?:<[^>]*>)?\s+([A-Za-z_][A-Za-z0-9_:<>\s,]*?)(?:\s+for\s+([A-Za-z_][A-Za-z0-9_]*))?\s*(?:\{|where)/);
        if (m) {
          matchedName = m[1] === "impl" ? (m[3] || m[2]).trim().split(/[\s<]/)[0] : m[2];
        }
      } else if (isGo) {
        const m =
          trimmed.match(/^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/) ||
          trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/);
        if (m) matchedName = m[1];
      } else if (isC) {
        const m =
          trimmed.match(/^(?:typedef\s+)?(?:struct|enum|union)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/) ||
          (depth === 0
            ? trimmed.match(/^(?:static\s+|inline\s+|extern\s+|const\s+|unsigned\s+|struct\s+)*[A-Za-z_][A-Za-z0-9_*\s]+\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*$/)
            : null);
        if (m && !/^(if|for|while|switch|return|else)\b/.test(trimmed)) {
          matchedName = m[1];
        }
      } else {
        const m =
          trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/) ||
          (depth === 0
            ? trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/)
            : trimmed.match(/^(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^\{]+)?\{/));
        if (m && !/^(if|for|while|switch|catch|constructor)\b/.test(m[1])) {
          matchedName = m[1];
        }
      }
    }

    if (matchedName) {
      const endIdx = findBlockEndBrace(cleanLines, i);
      if (pendingCfgTest) {
        testBlockEnd = Math.max(testBlockEnd, endIdx);
        pendingCfgTest = false;
      }
      items.push({
        name: matchedName,
        sig: trimmed.replace(/\s*\{\s*$/, "").slice(0, 100),
        start: i + 1,
        end: endIdx + 1,
        indent: depth > 0 ? 1 : 0,
        isTest: isTestDecl,
      });
    } else if (trimmed && !trimmed.startsWith("#[") && !trimmed.startsWith("//")) {
      pendingCfgTest = false;
    }

    for (let j = 0; j < clean.length; j++) {
      if (clean[j] === "{") depth++;
      else if (clean[j] === "}") depth = Math.max(0, depth - 1);
    }
  }
  return items;
}

function parseOutline(relPath: string, content: string): OutlineItem[] {
  const ext = path.extname(relPath).toLowerCase();
  const lines = content.split("\n");
  if (ext === ".py") return parsePythonOutline(lines);
  return parseBraceOutline(lines, ext);
}

function stripTestsFromSource(relPath: string, content: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const lines = content.split("\n");
  if (ext === ".rs") {
    const cleanLines = stripLinesForBraces(lines, ext);
    const keep = new Array<boolean>(lines.length).fill(true);
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*#\[cfg\(test\)\]/.test(lines[i])) {
        const end = findBlockEndBrace(cleanLines, i);
        for (let k = i; k <= end; k++) keep[k] = false;
        i = end;
      }
    }
    const out: string[] = [];
    let skipped = 0;
    for (let i = 0; i < lines.length; i++) {
      if (keep[i]) out.push(lines[i]);
      else skipped++;
    }
    if (skipped > 0) out.push(`// [... ${skipped} #[cfg(test)] lines omitted ...]`);
    return out.join("\n");
  }
  const markerIdx = lines.findIndex((l) => /^\s*if\s*\(\s*import\.meta\.vitest\b/.test(l));
  if (markerIdx !== -1) {
    return lines.slice(0, markerIdx).join("\n") + `\n// [... ${lines.length - markerIdx} inline test lines omitted ...]`;
  }
  return content;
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

function isShResult(v: unknown): v is { code: number; output: string } {
  return typeof v === "object" && v !== null && Boolean((v as any)[SH_RESULT_BRAND]);
}

function safeJson(v: unknown, indent?: number): string {
  try {
    const s = JSON.stringify(
      v,
      (_k, val) => (typeof val === "bigint" ? `${val}n` : val),
      indent
    );
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
}

function compactFormat(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  if (isShResult(v)) return `[exit ${v.code}]\n${v.output}`;
  if (isGrepHitArray(v)) {
    return v.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
  }
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) {
    return safeJson(v);
  }
  const oneLine = safeJson(v);
  if (oneLine.length <= 140) return oneLine;
  return safeJson(v, 2);
}

function formatReturnValue(ret: unknown, budget = MAX_TOTAL_CHARS, cwdState?: Record<string, unknown>): string {
  if (typeof ret === "string") return headTail(ret, budget, 0.35, true, cwdState);
  if (isShResult(ret)) return headTail(compactFormat(ret), budget, 0.25, true, cwdState);
  if (isGrepHitArray(ret)) return headTail(compactFormat(ret), budget, 0.4, true, cwdState);
  if (ret === null || typeof ret !== "object" || Array.isArray(ret)) {
    return headTail(compactFormat(ret), budget, 0.4, true, cwdState);
  }

  const entries = Object.entries(ret as Record<string, unknown>);
  const sections = entries.map(([k, v]) => {
    const formatted = compactFormat(v);
    const text = formatted.includes("\n") ? `## ${k}\n${formatted}` : `## ${k}: ${formatted}`;
    return { k, text, isSh: isShResult(v) };
  });

  const full = sections.map((s) => s.text).join("\n\n");
  if (full.length <= budget) return full;

  const fullPath = spillOutput(full, cwdState);

  const overhead = sections.length * 4 + 110;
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
    return s.text.length <= cap ? s.text : headTail(s.text, cap, s.isSh ? 0.25 : 0.4, false);
  });
  return bounded.join("\n\n") + `\n\n[Full output saved to ${fullPath} & state._last]`;
}

function buildShResult(
  code: number,
  stdoutRaw: string,
  stderrRaw: string,
  maxC: number | undefined,
  cwdState?: Record<string, unknown>
) {
  const combined = [stdoutRaw, stderrRaw].filter(Boolean).join("\n");
  // Keep full untruncated output in JS memory unless caller explicitly passes maxChars,
  // so JSON.parse(sh(...).output), .filter(), and state storage never break on mid-cuts!
  // Output returned/logged to the LLM is still strictly bounded at MAX_TOTAL_CHARS (9,800).
  const limit = maxC ?? DEFAULT_SH_IN_MEMORY_MAX_CHARS;
  const out = combined.length <= limit ? combined : headTail(combined, limit, 0.25, maxC !== undefined, cwdState);
  const stdout = stdoutRaw.length <= limit ? stdoutRaw : headTail(stdoutRaw, limit, 0.25, false);
  const stderr = stderrRaw.length <= limit ? stderrRaw : headTail(stderrRaw, limit, 0.25, false);
  const result: any = { code, output: out };
  Object.defineProperties(result, {
    [SH_RESULT_BRAND]: { value: true, enumerable: false },
    stdout: { value: stdout, enumerable: false },
    stderr: { value: stderr, enumerable: false },
    // Coerce to raw output inside JS expressions (JSON.parse(sh(...)), String(res), template literals);
    // LLM-facing return values & console.log still format via compactFormat() as "[exit N]\n...".
    toString: { value: () => out, enumerable: false },
    valueOf: { value: () => out, enumerable: false },
    [Symbol.toPrimitive]: { value: () => out, enumerable: false },
    // Non-enumerable string conveniences so `sh(...).trim()` / `res.indexOf("[")` / `res.slice(0, 500)` never throw TypeError
    trim: { value: () => out.trim(), enumerable: false },
    trimStart: { value: () => out.trimStart(), enumerable: false },
    trimEnd: { value: () => out.trimEnd(), enumerable: false },
    slice: { value: (s?: number, e?: number) => out.slice(s, e), enumerable: false },
    substring: { value: (s: number, e?: number) => out.substring(s, e), enumerable: false },
    split: { value: (sep: string | RegExp, lim?: number) => out.split(sep as any, lim), enumerable: false },
    includes: { value: (sub: string, pos?: number) => out.includes(sub, pos), enumerable: false },
    indexOf: { value: (sub: string, pos?: number) => out.indexOf(sub, pos), enumerable: false },
    lastIndexOf: { value: (sub: string, pos?: number) => out.lastIndexOf(sub, pos), enumerable: false },
    startsWith: { value: (sub: string, pos?: number) => out.startsWith(sub, pos), enumerable: false },
    endsWith: { value: (sub: string, len?: number) => out.endsWith(sub, len), enumerable: false },
    match: { value: (re: string | RegExp) => out.match(re as any), enumerable: false },
    matchAll: { value: (re: RegExp) => out.matchAll(re), enumerable: false },
    search: { value: (re: string | RegExp) => out.search(re as any), enumerable: false },
    replace: { value: (p: string | RegExp, r: any) => out.replace(p as any, r), enumerable: false },
    replaceAll: { value: (p: string | RegExp, r: any) => out.replaceAll(p as any, r), enumerable: false },
    toLowerCase: { value: () => out.toLowerCase(), enumerable: false },
    toUpperCase: { value: () => out.toUpperCase(), enumerable: false },
    charAt: { value: (i: number) => out.charAt(i), enumerable: false },
    at: { value: (i: number) => out.at(i), enumerable: false },
  });
  return result as { code: number; stdout: string; stderr: string; output: string };
}

function diagnoseMissingTarget(relPath: string, src: string, target: string): string {
  const srcLines = src.split("\n");
  const targetLines = target.split("\n");
  const trimmedTarget = targetLines.map((l) => l.trim());

  if (trimmedTarget.length > 0 && trimmedTarget.some((l) => l.length > 0)) {
    for (let i = 0; i <= srcLines.length - trimmedTarget.length; i++) {
      let ok = true;
      for (let j = 0; j < trimmedTarget.length; j++) {
        if (srcLines[i + j].trim() !== trimmedTarget[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const start = Math.max(0, i - 1);
        const end = Math.min(srcLines.length, i + trimmedTarget.length + 1);
        const snippet = srcLines
          .slice(start, end)
          .map((l, idx) => `  L${start + idx + 1}: ${l}`)
          .join("\n");
        return `edit(${relPath}): target not found (whitespace/indentation differs at L${i + 1}–L${i + trimmedTarget.length}):\n${snippet}`;
      }
    }
  }

  const candidates = trimmedTarget
    .filter((l) => l.length >= 8 && !/^[\{\}\(\)\[\];,]+$/.test(l) && !/^#\[derive/.test(l))
    .sort((a, b) => b.length - a.length);
  const needles = (candidates.length > 0 ? candidates.slice(0, 6) : [trimmedTarget.find((l) => l.length > 0) || ""])
    .map((s) => s.slice(0, 60))
    .filter(Boolean);

  const targetHint = (trimmedTarget.find((l) => l.length > 0) || target.trim()).slice(0, 70);
  const formatBlocks = (matchIdxs: number[]) =>
    matchIdxs
      .map((idx) => {
        const s = Math.max(0, idx - 3);
        const e = Math.min(srcLines.length, idx + 4);
        return srcLines
          .slice(s, e)
          .map((l, k) => `${s + k === idx ? ">" : " "} L${s + k + 1}: ${l}`)
          .join("\n");
      })
      .join("\n---\n");

  for (const needle of needles) {
    const matchIdxs: number[] = [];
    for (let i = 0; i < srcLines.length && matchIdxs.length < 2; i++) {
      if (srcLines[i].includes(needle)) matchIdxs.push(i);
    }
    if (matchIdxs.length > 0) {
      return `edit(${relPath}): target not found (target starts with ${JSON.stringify(targetHint)}). Context near ${JSON.stringify(needle)}:\n${formatBlocks(matchIdxs)}`;
    }
  }

  // Token-level fallback for single-line / edited-line targets where the full line differs
  const commonStop = new Set([
    "return", "function", "struct", "import", "export", "public", "private",
    "protected", "default", "static", "string", "number", "boolean", "Option",
    "Result", "String", "extern", "unsafe", "module", "interface",
  ]);
  const tokens = [...new Set(target.match(/[A-Za-z_][A-Za-z0-9_]{5,}/g) || [])]
    .filter((t) => !commonStop.has(t))
    .sort((a, b) => b.length - a.length)
    .slice(0, 6);

  for (const tok of tokens) {
    const matchIdxs: number[] = [];
    for (let i = 0; i < srcLines.length && matchIdxs.length < 2; i++) {
      if (srcLines[i].includes(tok)) matchIdxs.push(i);
    }
    if (matchIdxs.length > 0) {
      return `edit(${relPath}): target not found (target starts with ${JSON.stringify(targetHint)}). Context near token ${JSON.stringify(tok)}:\n${formatBlocks(matchIdxs)}`;
    }
  }

  return `edit(${relPath}): target not found (target starts with ${JSON.stringify(targetHint)}).`;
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

// Read a ReadableStream incrementally with an AbortSignal so grandchildren holding pipes open can NEVER deadlock shAsync!
async function readStreamUntilAbort(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  maxBytes = 20 * 1024 * 1024
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = "";
  let total = 0;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    reader.cancel().catch(() => {});
    return "";
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total <= maxBytes) out += dec.decode(value, { stream: true });
      }
    }
    out += dec.decode();
  } catch {
    // cancelled on abort
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }
  return out;
}

export async function runCode(rawCode: string, workdir: string | undefined, host: HostContext) {
  let cwd: string;
  try {
    cwd = resolveWorkspaceCwd(workdir);
  } catch (e: any) {
    return { isError: true, text: `Error: ${e.message}` };
  }

  const origCwd = process.cwd();
  const cwdState = getCwdState(host.stateByCwd, cwd);
  const { code, inputs } = parseInputBlocks(rawCode);
  const logs: string[] = [];
  const changed = new Set<string>();
  const resolveSafe = (rel: string) => path.resolve(cwd, rel);
  const userRequire = createRequire(path.join(cwd, "package.json"));

  const scriptDeadline = Date.now() + SCRIPT_DEADLINE_MS;
  const scriptAbort = new AbortController();
  const remainingMs = () => Math.max(1000, scriptDeadline - Date.now());

  // Safe fetch wrapper with default 30s timeout so hung HTTP endpoints never deadlock the MCP server
  const baseFetch = globalThis.fetch;
  const safeFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.signal) return baseFetch(input, init);
    const timeout = Math.min(DEFAULT_FETCH_TIMEOUT_MS, remainingMs());
    return baseFetch(input, { ...init, signal: AbortSignal.timeout(timeout) });
  };

  let activeTxSnapshots: Map<string, string | null> | null = null;
  function snapshotBeforeMutate(abs: string) {
    if (!activeTxSnapshots || activeTxSnapshots.has(abs)) return;
    activeTxSnapshots.set(abs, fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null);
  }

  const helpers = {
    cwd,
    state: cwdState,
    inputs,
    fs,
    path,
    Bun,
    require: userRequire,
    fetch: safeFetch,
    read(
      relPath: string,
      startOrOpts?: number | { start?: number; end?: number; noTests?: boolean },
      endLine?: number
    ): string {
      let content = fs.readFileSync(resolveSafe(relPath), "utf8");
      let start: number | undefined;
      let end: number | undefined;
      let noTests = false;
      if (typeof startOrOpts === "object" && startOrOpts !== null) {
        start = startOrOpts.start;
        end = startOrOpts.end;
        noTests = Boolean(startOrOpts.noTests);
      } else {
        start = startOrOpts;
        end = endLine;
      }
      if (noTests) content = stripTestsFromSource(relPath, content);
      if (start === undefined && end === undefined) return content;
      const lines = content.split("\n");
      const s = Math.max(1, start ?? 1) - 1;
      const e = end === undefined ? lines.length : end;
      return lines
        .slice(s, e)
        .map((l, idx) => `${s + idx + 1}: ${l}`)
        .join("\n");
    },
    readMany(relPaths: string[], opts?: { noTests?: boolean }): string {
      return relPaths
        .map((p) => {
          let c = fs.readFileSync(resolveSafe(p), "utf8");
          if (opts?.noTests) c = stripTestsFromSource(p, c);
          return `=== ${p} ===\n${c}`;
        })
        .join("\n");
    },
    outline(relPath: string): string {
      const content = fs.readFileSync(resolveSafe(relPath), "utf8");
      const items = parseOutline(relPath, content);
      const totalLines = content.split("\n").length;
      if (items.length === 0) return `${relPath} (${totalLines} lines, no top-level symbols detected)`;
      const rows = items.map(
        (it) => `${it.indent ? "  " : ""}L${it.start}-L${it.end}${it.isTest ? " [test]" : ""} ${it.sig}`
      );
      return `${relPath} (${totalLines} lines, ${items.length} symbols):\n${rows.join("\n")}`;
    },
    readSymbol(relPath: string, name: string): string {
      const content = fs.readFileSync(resolveSafe(relPath), "utf8");
      const lines = content.split("\n");
      const items = parseOutline(relPath, content);
      let matches = items.filter((it) => it.name === name);
      if (matches.length === 0) {
        const lower = name.toLowerCase();
        matches = items.filter((it) => it.name.toLowerCase().includes(lower));
      }
      const nonTest = matches.filter((it) => !it.isTest);
      if (nonTest.length > 0) matches = nonTest;
      if (matches.length === 0) {
        const unique = [...new Set(items.map((it) => it.name))];
        const tokens = name.toLowerCase().split(/[_\-\s.]+/).filter((t) => t.length >= 2);
        const ranked = tokens.length > 0
          ? [...unique].sort((a, b) => {
              const al = a.toLowerCase();
              const bl = b.toLowerCase();
              const sa = tokens.reduce((s, t) => s + (al.includes(t) ? 1 : 0), 0);
              const sb = tokens.reduce((s, t) => s + (bl.includes(t) ? 1 : 0), 0);
              return sb - sa;
            })
          : unique;
        const shown = ranked.slice(0, 25).join(", ");
        const extra = ranked.length > 25 ? ` (+${ranked.length - 25} more)` : "";
        throw new Error(`readSymbol(${relPath}, ${JSON.stringify(name)}): not found. Symbols: ${shown}${extra}`);
      }
      return matches
        .slice(0, 4)
        .map((it) => {
          const body = lines
            .slice(it.start - 1, it.end)
            .map((l, idx) => `${it.start + idx}: ${l}`)
            .join("\n");
          return `=== ${relPath}:${it.start}-${it.end} (${it.name}) ===\n${body}`;
        })
        .join("\n\n");
    },
    write(relPath: string, content: string): string {
      const abs = resolveSafe(relPath);
      snapshotBeforeMutate(abs);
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
        snapshotBeforeMutate(abs);
        const next = src.replace(re, replacement as any);
        fs.writeFileSync(abs, next, "utf8");
        changed.add(path.relative(cwd, abs));
        return `edited ${relPath} (${re.global ? matches.length : 1} replacement(s))`;
      }
      const parts = src.split(target);
      const count = parts.length - 1;
      if (count === 0) {
        throw new Error(diagnoseMissingTarget(relPath, src, target));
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
      snapshotBeforeMutate(abs);
      const repStr = typeof replacement === "function" ? replacement(target) : replacement;
      const next = opts?.all ? parts.join(repStr) : src.replace(target, repStr);
      fs.writeFileSync(abs, next, "utf8");
      changed.add(path.relative(cwd, abs));
      return `edited ${relPath} (${opts?.all ? count : 1} replacement(s))`;
    },
    async tx<T>(fn: () => T | Promise<T>): Promise<T> {
      if (activeTxSnapshots) throw new Error("Nested tx() is not supported.");
      const snaps = new Map<string, string | null>();
      const changedBefore = new Set(changed);
      activeTxSnapshots = snaps;
      try {
        return await fn();
      } catch (err: any) {
        for (const [abs, prev] of snaps) {
          try {
            if (prev === null) {
              if (fs.existsSync(abs)) fs.unlinkSync(abs);
            } else {
              fs.writeFileSync(abs, prev, "utf8");
            }
          } catch {}
        }
        changed.clear();
        for (const c of changedBefore) changed.add(c);
        const msg = err?.message || String(err);
        throw new Error(`${msg}\n[tx rolled back ${snaps.size} file(s)]`);
      } finally {
        activeTxSnapshots = null;
      }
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
        return spawnSync("rg", args, { cwd, encoding: "utf8", timeout: Math.min(30_000, remainingMs()), maxBuffer: 10 * 1024 * 1024 });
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
    sh(command: string, opts?: { maxChars?: number; timeoutMs?: number }) {
      const maxC = opts?.maxChars;
      const effTimeout = Math.min(opts?.timeoutMs ?? DEFAULT_SH_TIMEOUT_MS, remainingMs());
      const r = spawnSync("sh", ["-c", command], {
        cwd,
        encoding: "utf8",
        timeout: effTimeout,
        maxBuffer: 20 * 1024 * 1024,
      });
      const timedOut = r.error && (r.error as any).code === "ETIMEDOUT";
      const errOut = (r.stderr || "") + (timedOut ? `\n[sh timed out after ${effTimeout}ms; use run_command or bg()/bgRead() for long builds]` : "");
      return buildShResult(timedOut ? 124 : (r.status ?? 1), r.stdout || "", errOut, maxC, cwdState);
    },
    async shAsync(command: string, opts?: { maxChars?: number; timeoutMs?: number }) {
      const maxC = opts?.maxChars;
      const effTimeout = Math.min(opts?.timeoutMs ?? DEFAULT_SH_TIMEOUT_MS, remainingMs());
      const proc = Bun.spawn(["sh", "-c", command], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const ac = new AbortController();
      let timedOut = false;
      const killProc = () => {
        timedOut = true;
        ac.abort();
        try {
          proc.kill("SIGKILL");
        } catch {
          try {
            proc.kill();
          } catch {}
        }
      };
      const timer = setTimeout(killProc, effTimeout);
      const onScriptAbort = () => killProc();
      scriptAbort.signal.addEventListener("abort", onScriptAbort, { once: true });

      try {
        const stdoutP = readStreamUntilAbort(proc.stdout as ReadableStream<Uint8Array>, ac.signal);
        const stderrP = readStreamUntilAbort(proc.stderr as ReadableStream<Uint8Array>, ac.signal);
        const exitP = Promise.race([
          proc.exited,
          new Promise<number>((resolve) => {
            ac.signal.addEventListener("abort", () => resolve(124), { once: true });
          }),
        ]);
        const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([stdoutP, stderrP, exitP]);
        const errSuffix = timedOut ? `${stderrRaw ? "\n" : ""}[shAsync timed out after ${effTimeout}ms]` : "";
        return buildShResult(timedOut ? 124 : exitCode, stdoutRaw, stderrRaw + errSuffix, maxC, cwdState);
      } finally {
        clearTimeout(timer);
        scriptAbort.signal.removeEventListener("abort", onScriptAbort);
      }
    },
    bg(command: string): { id: string; pid: number } {
      evictOldBgJobs(host.bgJobs);
      const id = host.nextBgId();
      const proc = Bun.spawn(["sh", "-c", command], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      const job: BgJob = {
        id,
        pid: proc.pid,
        proc,
        chunks: "",
        cursor: 0,
        totalBytes: 0,
        running: true,
        code: null,
        waiters: [],
      };
      host.bgJobs.set(id, job);

      const pump = async (stream: ReadableStream<Uint8Array> | null) => {
        if (!stream) return;
        const reader = stream.getReader();
        const dec = new TextDecoder();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            appendJobOutput(job, dec.decode(value, { stream: true }));
          }
          const tail = dec.decode();
          if (tail) appendJobOutput(job, tail);
        } catch {}
      };

      const pOut = pump(proc.stdout as ReadableStream<Uint8Array>);
      const pErr = pump(proc.stderr as ReadableStream<Uint8Array>);
      Promise.all([pOut, pErr, proc.exited]).then(([, , exitCode]) => {
        job.running = false;
        job.code = exitCode;
        notifyJob(job);
      });

      return { id, pid: proc.pid };
    },
    async bgRead(id: string, opts?: { waitMs?: number; maxChars?: number }) {
      const job = host.bgJobs.get(id);
      if (!job) throw new Error(`bgRead(${id}): unknown job id`);
      const waitMs = Math.min(30_000, remainingMs(), Math.max(0, opts?.waitMs ?? 5000));
      const maxC = opts?.maxChars ?? 6000;

      if (job.running && waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (job.running && Date.now() < deadline) {
          const rem = deadline - Date.now();
          if (rem <= 0) break;
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              const idx = job.waiters.indexOf(onEvent);
              if (idx !== -1) job.waiters.splice(idx, 1);
              resolve();
            }, rem);
            const onEvent = () => {
              clearTimeout(t);
              resolve();
            };
            job.waiters.push(onEvent);
          });
          if (!job.running) break;
        }
      }

      const delta = job.chunks.slice(job.cursor);
      job.cursor = job.chunks.length;
      return {
        id: job.id,
        running: job.running,
        code: job.code,
        output: headTail(delta, maxC, 0.3, true, cwdState),
        totalBytes: job.totalBytes,
      };
    },
    bgKill(id: string): { id: string; killed: boolean } {
      const job = host.bgJobs.get(id);
      if (!job) return { id, killed: false };
      if (job.running) {
        try {
          job.proc.kill("SIGKILL");
        } catch {
          try {
            job.proc.kill();
          } catch {}
        }
      }
      return { id, killed: true };
    },
    console: (() => {
      const timers = new Map<string, number>();
      const counts = new Map<string, number>();
      const fmtCell = (v: unknown) => {
        if (v === undefined) return "";
        if (v === null) return "null";
        if (typeof v === "object") return safeJson(v);
        return String(v);
      };
      const formatTable = (data: unknown, cols?: string[]) => {
        if (Array.isArray(data) && data.length > 0 && data.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
          const keys = cols && cols.length > 0
            ? cols
            : [...new Set(data.flatMap((r) => Object.keys(r as Record<string, unknown>)))];
          if (keys.length === 0) return compactFormat(data);
          const header = keys.join(" | ");
          const rows = data.map((r) => keys.map((k) => fmtCell((r as Record<string, unknown>)[k])).join(" | "));
          return [header, ...rows].join("\n");
        }
        if (data && typeof data === "object" && !Array.isArray(data)) {
          const entries = Object.entries(data as Record<string, unknown>);
          if (entries.length > 0) {
            return entries.map(([k, v]) => `${k} | ${fmtCell(v)}`).join("\n");
          }
        }
        return compactFormat(data);
      };
      return {
        log: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x)).join(" ")),
        info: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x)).join(" ")),
        debug: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x)).join(" ")),
        dir: (v: unknown) => logs.push(compactFormat(v)),
        error: (...a: unknown[]) => logs.push("[err] " + a.map((x) => compactFormat(x)).join(" ")),
        warn: (...a: unknown[]) => logs.push("[warn] " + a.map((x) => compactFormat(x)).join(" ")),
        table: (data: unknown, cols?: string[]) => logs.push(formatTable(data, cols)),
        assert: (cond: unknown, ...a: unknown[]) => {
          if (!cond) logs.push("[assert] " + (a.length ? a.map((x) => compactFormat(x)).join(" ") : "Assertion failed"));
        },
        time: (label = "default") => { timers.set(String(label), performance.now()); },
        timeEnd: (label = "default") => {
          const k = String(label);
          const t0 = timers.get(k);
          timers.delete(k);
          logs.push(t0 !== undefined ? `${k}: ${(performance.now() - t0).toFixed(1)}ms` : `Timer '${k}' does not exist`);
        },
        count: (label = "default") => {
          const k = String(label);
          const n = (counts.get(k) ?? 0) + 1;
          counts.set(k, n);
          logs.push(`${k}: ${n}`);
        },
        countReset: (label = "default") => { counts.delete(String(label)); },
      };
    })(),
  };

  const keys = Object.keys(helpers);
  const vals = Object.values(helpers);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    process.chdir(cwd);
    const fn = new AsyncFunction(...keys, `{\n${code}\n}`);
    const ret = await Promise.race([
      fn(...vals),
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          scriptAbort.abort();
          reject(
            new Error(
              `Script exceeded ${SCRIPT_DEADLINE_MS / 1000}s safety limit (below 180s MCP timeout). Use native run_command or bg()/bgRead() for long builds/deploys.`
            )
          );
        }, SCRIPT_DEADLINE_MS);
      }),
    ]);
    pruneCwdState(cwdState);
    const footer = changed.size > 0 ? `[Changed files: ${[...changed].sort().join(", ")}]` : "";
    const logBlock = logs.join("\n");
    const overhead = (logBlock ? logBlock.length + 2 : 0) + (footer ? footer.length + 2 : 0);
    const retBudget = Math.max(2000, MAX_TOTAL_CHARS - overhead);
    const parts: string[] = [];
    if (logBlock) parts.push(logBlock);
    if (ret !== undefined) parts.push(formatReturnValue(ret, retBudget, cwdState));
    if (footer) parts.push(footer);
    const text = parts.join("\n\n") || "(ok)";
    return { isError: false, text: headTail(text, MAX_TOTAL_CHARS, 0.4, true, cwdState) };
  } catch (err: any) {
    const parts: string[] = [];
    if (logs.length > 0) parts.push("Logs before error:\n" + logs.join("\n"));
    parts.push(`Error: ${err?.stack || err?.message || String(err)}`);
    if (changed.size > 0) parts.push(`[Changed files before error: ${[...changed].sort().join(", ")}]`);
    return { isError: true, text: headTail(parts.join("\n"), MAX_TOTAL_CHARS, 0.35, true, cwdState) };
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    try {
      process.chdir(origCwd);
    } catch {}
  }
}
