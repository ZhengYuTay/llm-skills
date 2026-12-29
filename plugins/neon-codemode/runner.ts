import * as fs from "fs";
import * as path from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { createRequire } from "module";
import { randomBytes } from "crypto";

export interface BgJob {
  id: string;
  pid: number;
  proc: ReturnType<typeof Bun.spawn>;
  detached?: boolean;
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
  skipStatePrune?: boolean;
}

const MAX_TOTAL_CHARS = 9800;
const DEFAULT_SH_IN_MEMORY_MAX_CHARS = 4 * 1024 * 1024; // Full output in JS so JSON.parse / filter / state never break!
const DEFAULT_SH_TIMEOUT_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const SCRIPT_DEADLINE_MS = 150_000; // Strictly below AGY's 180s MCP timeout
const SH_RESULT_BRAND = Symbol("shResult");
const SH_STDOUT_RAW = Symbol("shStdoutRaw");

const MAX_STATE_CWDS = 24;
const MAX_STATE_KEYS = 128;
const MAX_LAST_SPILL_CHARS = 2 * 1024 * 1024;
const MAX_BG_JOBS = 16;

function clipDiagnosticPreview(raw: string, maxChars = 480, headChars = 180, tailChars = 280): string {
  const trimmed = raw.trim();
  if (!trimmed) return "<empty>";
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, headChars)}\n...\n${trimmed.slice(-tailChars)}`;
}

const safeJSON = new Proxy(globalThis.JSON, {
  get(target, prop, receiver) {
    if (prop === "parse") {
      return function parse(text: unknown, reviver?: (this: any, key: string, value: any) => any) {
        const isSh = !!(text && typeof text === "object" && (text as any)[SH_RESULT_BRAND]);
        if (isSh && (text as any).code === 0) {
          const rawStdout = (text as any)[SH_STDOUT_RAW];
          if (typeof rawStdout === "string" && rawStdout.trim().length > 0) {
            try {
              return target.parse(rawStdout, reviver);
            } catch {
              // Fall through to standard parse + rich diagnostic below
            }
          }
        }
        try {
          return target.parse(text as string, reviver);
        } catch (err: any) {
          if (err instanceof SyntaxError) {
            let s: string;
            try {
              s = typeof text === "string" ? text : text === undefined ? "undefined" : text === null ? "null" : String(text);
            } catch {
              s = "<unstringifiable>";
            }
            const trimmed = s.trim();
            const exitTag =
              isSh && typeof (text as any).code === "number" && (text as any).code !== 0
                ? `exit ${(text as any).code}, `
                : "";
            const cutMatch = s.match(/\[\.\.\. \d+ chars cut[^\]]*\]/);
            const hasTrailingWarn =
              !cutMatch &&
              !isSh &&
              /[\}\]]\s*\n[^\n]*(?:Warning|DeprecationWarning|SyntaxWarning|UserWarning):/.test(trimmed);
            const cutHint = cutMatch
              ? `\n[Tip: input was truncated in the middle (${cutMatch[0]}). Omit maxChars on sh()/shAsync() (default is 4MB in JS) or use res.json().]`
              : isSh && (text as any).code === 0 && (text as any).stderr
                ? `\n[Tip: command exited 0 with stderr output; use res.json() to parse stdout only.]`
                : hasTrailingWarn
                  ? `\n[Tip: output looks like JSON followed by a stderr warning; use res.json() or JSON.parse(res) instead of JSON.parse(String(res)).]`
                  : "";
            throw new SyntaxError(
              `${err.message}\n[JSON.parse input (${exitTag}${trimmed.length} chars): ${clipDiagnosticPreview(s)}]${cutHint}`
            );
          }
          throw err;
        }
      };
    }
    const val = Reflect.get(target, prop, receiver);
    return typeof val === "function" ? val.bind(target) : val;
  },
});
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
  const toDrop = keys
    .filter((k) => k !== "_last" && k !== "_ret")
    .slice(0, keys.length - MAX_STATE_KEYS);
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

function ensureSecureSpillDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const dir = path.join(tmpdir(), `neon-codemode-${uid !== null ? uid : "user"}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== null && st.uid !== uid)) {
    throw new Error(`Refusing to use insecure spill directory: ${dir}`);
  }
  if ((st.mode & 0o077) !== 0) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
  }
  return dir;
}

function spillOutput(text: string, cwdState?: Record<string, unknown>): string {
  const dir = ensureSecureSpillDir();
  const fullPath = path.join(dir, `out-${Date.now()}-${randomBytes(6).toString("hex")}.log`);
  fs.writeFileSync(fullPath, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  if (cwdState) {
    cwdState._last = text.length <= MAX_LAST_SPILL_CHARS ? text : text.slice(0, MAX_LAST_SPILL_CHARS);
  }
  return fullPath;
}

function parseInputBlocks(source: string): { code: string; inputs: Record<string, string> } {
  const inputs: Record<string, string> = {};
  const lines = source.split(/\r?\n/);
  const outLines: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const m = lines[i].match(/^\s*\/\/\s*@input:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*<<['"]?([A-Za-z0-9_-]+)['"]?\s*$/);
    if (m) {
      const [, name, delim] = m;
      const startLine = i + 1;
      i++;
      const buf: string[] = [];
      while (i < lines.length && lines[i] !== delim) {
        buf.push(lines[i]);
        i++;
      }
      if (i >= lines.length || lines[i] !== delim) {
        throw new SyntaxError(
          `Unclosed // @input: ${name} <<'${delim}' block started on line ${startLine}. Close it with unindented "${delim}" on its own line.`
        );
      }
      i++;
      inputs[name] = buf.join("\n");
    } else {
      outLines.push(lines[i]);
      i++;
    }
  }
  return { code: outLines.join("\n"), inputs };
}

function safeSliceHead(text: string, len: number): string {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const cc = text.charCodeAt(len - 1);
  if (cc >= 0xd800 && cc <= 0xdbff) return text.slice(0, len - 1);
  return text.slice(0, len);
}

function safeSliceTail(text: string, len: number): string {
  if (len <= 0) return "";
  if (len >= text.length) return text;
  const start = text.length - len;
  const cc = text.charCodeAt(start);
  if (cc >= 0xdc00 && cc <= 0xdfff) return text.slice(start + 1);
  return text.slice(start);
}

function headTail(
  text: string,
  maxChars: number,
  headRatio = 0.35,
  saveFull = true,
  cwdState?: Record<string, unknown>
): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0 && !saveFull) return "";
  let savedNote = "";
  if (saveFull) {
    const fullPath = spillOutput(text, cwdState);
    savedNote = `; full saved to ${fullPath} & state._last`;
  }
  const markerPreview = `\n[... ${text.length} chars cut${savedNote} ...]\n`;
  if (!saveFull && maxChars < markerPreview.length + 24) {
    if (maxChars <= 10) return text.slice(0, Math.max(0, maxChars));
    const ell = " ... ";
    const u = Math.min(text.length - 1, maxChars - ell.length);
    const h = Math.max(1, Math.floor(u * headRatio));
    const t = Math.max(0, u - h);
    return text.slice(0, h) + ell + (t > 0 ? text.slice(text.length - t) : "");
  }
  const rawUsable = maxChars - markerPreview.length;
  const usable = saveFull
    ? Math.min(text.length - 1, Math.max(20, rawUsable))
    : Math.min(text.length - 1, Math.max(0, rawUsable));
  const headN = Math.floor(usable * headRatio);
  const tailN = Math.max(0, usable - headN);
  const headStr = safeSliceHead(text, headN);
  const tailStr = tailN > 0 ? safeSliceTail(text, tailN) : "";
  const cut = text.length - headStr.length - tailStr.length;
  if (cut <= 0) return text;
  let lineHint = "";
  const hMatches = headStr.match(/^(\d+):\s/gm);
  const tNl = tailStr.indexOf("\n");
  const tm = (tNl !== -1 ? tailStr.slice(tNl + 1) : tailStr).match(/^(\d+):\s/m);
  if (hMatches && hMatches.length > 0 && tm) {
    const lo = parseInt(hMatches[hMatches.length - 1], 10);
    const hi = parseInt(tm[1], 10);
    if (hi > lo) lineHint = ` / ~L${lo}-L${hi}`;
  }
  return headStr + `\n[... ${cut} chars${lineHint} cut${savedNote} ...]\n` + tailStr;
}

interface OutlineItem {
  name: string;
  owner?: string;
  kind?: "fn" | "type" | "container";
  sig: string;
  start: number;
  end: number;
  openLine?: number;
  indent: number;
  isTest: boolean;
}

const TS_TRANSPILER = new Bun.Transpiler({ loader: "ts" });

const JS_REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void",
  "delete", "yield", "await", "else", "do", "new",
]);

const KNOWN_CODE_EXTS = new Set([
  ".py", ".pyi", ".rs", ".go",
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx",
  ".sh", ".bash", ".zsh", ".ksh",
]);

function isShellExt(ext: string): boolean {
  return ext === ".sh" || ext === ".bash" || ext === ".zsh" || ext === ".ksh";
}

function isCExt(ext: string): boolean {
  return ext === ".c" || ext === ".h" || ext === ".cc" || ext === ".cpp" || ext === ".cxx" || ext === ".hpp" || ext === ".hh" || ext === ".hxx";
}

function inferSourceExt(relPath: string, content: string): string {
  const ext = path.extname(relPath).toLowerCase();
  if (ext && KNOWN_CODE_EXTS.has(ext)) {
    return ext === ".pyi" ? ".py" : ext;
  }
  const nl = content.indexOf("\n");
  const firstLine = (nl === -1 ? content : content.slice(0, nl)).trim();
  if (firstLine.startsWith("#!")) {
    const sb = firstLine.slice(2).trim();
    if (/\bpython(?:\d+(?:\.\d+)*)?\b/i.test(sb) || (/\buv\b/.test(sb) && /\brun\b/.test(sb))) return ".py";
    if (/\b(?:bun|deno|tsx|ts-node)\b/i.test(sb)) return ".ts";
    if (/\bnode(?:js)?\b/i.test(sb)) return ".js";
    if (/\b(?:ba|z|da|k|a)?sh\b/i.test(sb)) return ".sh";
  }
  return ext;
}

function stripLinesForBraces(lines: string[], ext: string): string[] {
  const isRust = ext === ".rs";
  const isGo = ext === ".go";
  const isC = isCExt(ext);
  const isShell = isShellExt(ext);
  const isJsTs =
    ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts" ||
    ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs";

  const result: string[] = new Array(lines.length);
  let blockCommentDepth = 0;
  let rustRawHashes = -1;
  let inGoRaw = false;
  let inRustStr = false;
  let inTemplate = false;
  const templateBraceStack: number[] = [];
  const shellHeredocs: Array<{ delim: string; stripTabs: boolean }> = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    if (isShell && shellHeredocs.length > 0) {
      const cur = shellHeredocs[0];
      const checkLine = cur.stripTabs ? line.replace(/^\t+/, "") : line;
      if (checkLine === cur.delim) shellHeredocs.shift();
      result[lineIdx] = "";
      continue;
    }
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
        if (ch === "\\" && !(isShell && quote === "'") && i + 1 < line.length) {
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

      if (isShell) {
        // Escaped character outside quotes (e.g. \{, \}, \#, \")
        if (ch === "\\" && i + 1 < line.length) {
          i++;
          continue;
        }
        // Shell # comment (avoid breaking on ${#var} or $#)
        if (ch === "#" && (i === 0 || /[\s;|&()]/.test(line[i - 1]))) break;
        // Shell heredoc start: <<EOF, <<'EOF', <<"EOF", <<-EOF (ignore <<< here-strings)
        if (ch === "<" && next === "<" && line[i + 2] !== "<") {
          const rest = line.slice(i + 2);
          const hm = rest.match(/^(-?)\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))(?=$|[\s;|&<>#])/);
          if (hm) {
            shellHeredocs.push({ delim: hm[2] || hm[3] || hm[4], stripTabs: hm[1] === "-" });
            i += 1 + hm[0].length;
            continue;
          }
        }
      } else {
        // Line comment
        if (ch === "/" && next === "/") break;

        // Block comment start
        if (ch === "/" && next === "*") {
          blockCommentDepth = 1;
          i++;
          continue;
        }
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
            continue;
          }
          // Otherwise it's a Rust lifetime ('a, '_, 'static) — preserve it without entering quote mode!
          out += ch;
          prevNonWs = "'";
          prevWord = "";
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

function findBlockRange(cleanLines: string[], startIdx: number): { openIdx: number; closeIdx: number } {
  let depth = 0;
  let parenDepth = 0;
  let angleDepth = 0;
  let typeBraceDepth = 0;
  let sawParen = false;
  let inReturnType = false;
  let opened = false;
  let openIdx = -1;
  let afterArrow = false;
  let prevNonWs = "";
  let prevTwo = "";
  for (let i = startIdx; i < cleanLines.length; i++) {
    const clean = cleanLines[i];
    for (let j = 0; j < clean.length; j++) {
      const ch = clean[j];
      const next = clean[j + 1] ?? "";
      if (!opened && !afterArrow && parenDepth === 0 && angleDepth === 0 && typeBraceDepth === 0 && ch === "=" && next === ">") {
        if (inReturnType) {
          const restLine = clean.slice(j + 2).trimStart();
          const hasSecondBrace = restLine.startsWith("{") && restLine.includes("}") && /\}\s*\{/.test(restLine);
          if (!hasSecondBrace) {
            afterArrow = true;
            inReturnType = false;
          }
        } else {
          afterArrow = true;
        }
        prevTwo = "=>";
        prevNonWs = ">";
        j++;
        continue;
      }
      if (!opened && !afterArrow && typeBraceDepth === 0 && ch === "(") {
        parenDepth++;
        sawParen = true;
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
        continue;
      }
      if (!opened && !afterArrow && typeBraceDepth === 0 && ch === ")") {
        if (parenDepth > 0) parenDepth--;
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
        continue;
      }
      if (!opened && !afterArrow && parenDepth === 0 && typeBraceDepth === 0 && ch === "<") {
        angleDepth++;
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
        continue;
      }
      if (!opened && !afterArrow && parenDepth === 0 && typeBraceDepth === 0 && ch === ">" && clean[j - 1] !== "-" && clean[j - 1] !== "=") {
        if (angleDepth > 0) angleDepth--;
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
        continue;
      }
      if (!opened && !afterArrow && sawParen && parenDepth === 0 && angleDepth === 0 && typeBraceDepth === 0 && ch === ":" && prevNonWs === ")") {
        inReturnType = true;
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
        continue;
      }
      if (ch === "{") {
        if (!opened && (parenDepth > 0 || angleDepth > 0)) {
          prevTwo = prevNonWs + ch;
          prevNonWs = ch;
          continue;
        }
        if (!opened && inReturnType) {
          if (typeBraceDepth > 0 || ":|&<(,".includes(prevNonWs) || prevTwo === "=>") {
            typeBraceDepth++;
            prevTwo = prevNonWs + ch;
            prevNonWs = ch;
            continue;
          }
          inReturnType = false;
        }
        depth++;
        if (!opened) {
          opened = true;
          openIdx = i;
        }
      } else if (ch === "}") {
        if (!opened && typeBraceDepth > 0) {
          typeBraceDepth--;
          prevTwo = prevNonWs + ch;
          prevNonWs = ch;
          continue;
        }
        if (!opened && (parenDepth > 0 || angleDepth > 0)) {
          prevTwo = prevNonWs + ch;
          prevNonWs = ch;
          continue;
        }
        if (opened) depth--;
      }
      if (ch !== " " && ch !== "\t" && ch !== "\r") {
        prevTwo = prevNonWs + ch;
        prevNonWs = ch;
      }
    }
    if (opened && depth <= 0) return { openIdx, closeIdx: i };
    if (!opened && parenDepth === 0 && angleDepth === 0 && typeBraceDepth === 0 && clean.trimEnd().endsWith(";")) {
      return { openIdx: -1, closeIdx: i };
    }
  }
  return { openIdx, closeIdx: Math.min(cleanLines.length - 1, startIdx + 1) };
}

function findBlockEndBrace(cleanLines: string[], startIdx: number): number {
  return findBlockRange(cleanLines, startIdx).closeIdx;
}

function computePythonTripleQuoteMask(lines: string[]): boolean[] {
  const inTripleLine = new Array<boolean>(lines.length).fill(false);
  let triple: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    inTripleLine[i] = triple !== null;
    const raw = i === 0 && lines[0].startsWith("\uFEFF") ? lines[0].slice(1) : lines[i];
    let q: string | null = null;
    for (let c = 0; c < raw.length; c++) {
      const ch = raw[c];
      if (triple) {
        if (ch === "\\" && c + 1 < raw.length) { c++; continue; }
        if (raw.startsWith(triple, c)) {
          triple = null;
          c += 2;
        }
        continue;
      }
      if (q) {
        if (ch === "\\" && c + 1 < raw.length) { c++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === "#") break;
      if (raw.startsWith('"""', c) || raw.startsWith("'''", c)) {
        triple = raw.slice(c, c + 3);
        c += 2;
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
    }
  }
  return inTripleLine;
}

function parsePythonOutline(lines: string[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  const inTripleLine = computePythonTripleQuoteMask(lines);
  for (let i = 0; i < lines.length; i++) {
    if (inTripleLine[i]) continue;
    const line0 = i === 0 && lines[0].startsWith("\uFEFF") ? lines[0].slice(1) : lines[i];
    const m = line0.match(/^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (!m) continue;
    const indent = m[1].length;
    const kw = m[2];
    const name = m[3];
    let openIdx = i;
    let pDepth = 0;
    for (let j = i; j < lines.length; j++) {
      const l = j === 0 && lines[0].startsWith("\uFEFF") ? lines[0].slice(1) : lines[j];
      let q: string | null = null;
      let lastCodeCh = "";
      for (let c = 0; c < l.length; c++) {
        const ch = l[c];
        if (q) {
          if (ch === "\\" && c + 1 < l.length) { c++; continue; }
          if (ch === q) q = null;
          continue;
        }
        if (ch === "#") break;
        if (ch === '"' || ch === "'") { q = ch; continue; }
        if (ch === "(" || ch === "[" || ch === "{") pDepth++;
        else if (ch === ")" || ch === "]" || ch === "}") pDepth = Math.max(0, pDepth - 1);
        if (ch !== " " && ch !== "\t" && ch !== "\r") lastCodeCh = ch;
      }
      if (pDepth === 0 && lastCodeCh === ":") {
        openIdx = j;
        break;
      }
      if (j > i + 60) break;
    }
    let end = openIdx;
    for (let j = openIdx + 1; j < lines.length; j++) {
      if (inTripleLine[j]) {
        end = j;
        continue;
      }
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const curIndent = lines[j].match(/^([ \t]*)/)![1].length;
      if (curIndent <= indent) break;
      end = j;
    }
    items.push({
      name,
      kind: kw === "class" ? "container" : "fn",
      sig: line0.trim().slice(0, 100),
      start: i + 1,
      end: end + 1,
      openLine: openIdx + 1,
      indent: indent > 0 ? 1 : 0,
      isTest: name.startsWith("test_") || name.startsWith("Test"),
    });
  }
  return items;
}

function isArrowDecl(cleanLines: string[], startIdx: number): boolean {
  let parenDepth = 0;
  let braceDepth = 0;
  let sawOpen = false;
  let afterClose = false;
  const maxIdx = Math.min(cleanLines.length - 1, startIdx + 80);
  for (let i = startIdx; i <= maxIdx; i++) {
    const clean = cleanLines[i];
    const startCol = i === startIdx ? clean.indexOf("=") + 1 : 0;
    if (i === startIdx && startCol === 0) return false;
    for (let j = startCol; j < clean.length; j++) {
      const ch = clean[j];
      if (!afterClose) {
        if (ch === "(") {
          parenDepth++;
          sawOpen = true;
        } else if (ch === ")") {
          if (parenDepth > 0) parenDepth--;
          if (sawOpen && parenDepth === 0) afterClose = true;
        } else if (!sawOpen && ch === "=" && clean[j + 1] === ">") {
          return true;
        }
      } else {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        else if (parenDepth === 0 && braceDepth === 0) {
          if (ch === "=" && clean[j + 1] === ">") return true;
          if (ch === ";" || ch === "=") return false;
        }
      }
    }
  }
  return false;
}

function isClassMethodDecl(cleanLines: string[], startIdx: number, startCol: number): boolean {
  let angleDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let sawParen = false;
  let afterParen = false;
  let sawReturnColon = false;
  let prevNonWs = "";
  const maxIdx = Math.min(cleanLines.length - 1, startIdx + 80);
  for (let i = startIdx; i <= maxIdx; i++) {
    const clean = cleanLines[i];
    const col0 = i === startIdx ? startCol : 0;
    for (let j = col0; j < clean.length; j++) {
      const ch = clean[j];
      if (!sawParen) {
        if (ch === "<") {
          angleDepth++;
        } else if (ch === ">" && clean[j - 1] !== "-" && clean[j - 1] !== "=") {
          if (angleDepth > 0) angleDepth--;
          else return false;
        } else if (angleDepth === 0) {
          if (ch === "(") {
            sawParen = true;
            parenDepth = 1;
          } else if (!/\s/.test(ch)) {
            return false;
          }
        }
      } else if (!afterParen) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          parenDepth--;
          if (parenDepth === 0) afterParen = true;
        }
      } else {
        if (!sawReturnColon) {
          if (/\s/.test(ch)) continue;
          if (ch === "{") return true;
          if (ch === ":") {
            sawReturnColon = true;
            prevNonWs = ":";
            continue;
          }
          return false;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          if (parenDepth > 0) parenDepth--;
          else return false;
        } else if (ch === "<" && parenDepth === 0) {
          angleDepth++;
        } else if (ch === ">" && parenDepth === 0 && clean[j - 1] !== "-" && clean[j - 1] !== "=") {
          if (angleDepth > 0) angleDepth--;
          else return false;
        } else if (ch === "{") {
          if (parenDepth > 0 || angleDepth > 0) {
            // inline object type inside generic/paren type args
          } else if (braceDepth > 0 || prevNonWs === ":" || prevNonWs === "|" || prevNonWs === "&") {
            braceDepth++;
          } else {
            return true;
          }
        } else if (ch === "}") {
          if (parenDepth === 0 && angleDepth === 0) {
            if (braceDepth > 0) braceDepth--;
            else return false;
          }
        } else if (parenDepth === 0 && angleDepth === 0 && braceDepth === 0) {
          if (ch === ";" || (ch === "=" && clean[j + 1] !== ">")) return false;
        }
        if (!/\s/.test(ch)) prevNonWs = ch;
      }
    }
  }
  return false;
}

function parseRustImplOwner(cleanLines: string[], startIdx: number): string | null {
  const first = cleanLines[startIdx].trim();
  if (!/^(?:unsafe\s+)?impl(?:\s|<|$)/.test(first)) return null;

  let header = "";
  let angleDepth = 0;
  let parenDepth = 0;
  let foundBrace = false;
  const maxIdx = Math.min(cleanLines.length - 1, startIdx + 12);
  for (let i = startIdx; i <= maxIdx; i++) {
    const line = cleanLines[i];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (parenDepth === 0 && ch === "<") angleDepth++;
      else if (parenDepth === 0 && ch === ">" && line[j - 1] !== "-" && line[j - 1] !== "=") {
        angleDepth = Math.max(0, angleDepth - 1);
      } else if (parenDepth === 0 && angleDepth === 0) {
        if (ch === "{") {
          foundBrace = true;
          break;
        }
        if (ch === ";") return null;
      }
      header += ch;
    }
    if (foundBrace) break;
    header += " ";
  }
  if (!foundBrace) return null;

  let rest = header.trim().replace(/^(?:unsafe\s+)?impl\b/, "").trim();
  // Skip impl-level generic parameter list: impl<'a, T: Into<Vec<u8>>>
  if (rest.startsWith("<")) {
    let d = 0;
    let end = -1;
    for (let j = 0; j < rest.length; j++) {
      if (rest[j] === "<") d++;
      else if (rest[j] === ">" && rest[j - 1] !== "-" && rest[j - 1] !== "=") {
        d--;
        if (d === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) return null;
    rest = rest.slice(end + 1).trim();
  }

  // Strip top-level `where ...` clause and split on top-level `for` keyword
  let wherePos = -1;
  let forPos = -1;
  angleDepth = 0;
  parenDepth = 0;
  for (let j = 0; j < rest.length; j++) {
    const ch = rest[j];
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (parenDepth === 0 && ch === "<") angleDepth++;
    else if (parenDepth === 0 && ch === ">" && rest[j - 1] !== "-" && rest[j - 1] !== "=") {
      angleDepth = Math.max(0, angleDepth - 1);
    } else if (parenDepth === 0 && angleDepth === 0) {
      const prevOk = j === 0 || !/[A-Za-z0-9_]/.test(rest[j - 1]);
      if (prevOk && rest.startsWith("where", j) && (j + 5 === rest.length || !/[A-Za-z0-9_]/.test(rest[j + 5]))) {
        wherePos = j;
        break;
      }
      if (forPos === -1 && prevOk && rest.startsWith("for", j) && (j + 3 === rest.length || !/[A-Za-z0-9_]/.test(rest[j + 3]))) {
        forPos = j;
      }
    }
  }
  if (wherePos !== -1) rest = rest.slice(0, wherePos).trim();
  let target = forPos !== -1 && (wherePos === -1 || forPos < wherePos) ? rest.slice(forPos + 3).trim() : rest.trim();

  // Strip leading reference/pointer/const/mut/lifetime qualifiers (e.g., &'a mut Foo<'a>, *const Bar)
  while (true) {
    const next = target
      .replace(/^&\s*/, "")
      .replace(/^\*\s*(?:const|mut)\s+/, "")
      .replace(/^'[A-Za-z_][A-Za-z0-9_]*\s+/, "")
      .replace(/^(?:mut|dyn)\s+/, "")
      .trim();
    if (next === target) break;
    target = next;
  }

  const pathMatch = target.match(/^([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)/);
  if (!pathMatch) return null;
  const owner = pathMatch[1].split("::").pop() || "";
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(owner) ? owner : null;
}

function isCFunctionDef(cleanLines: string[], startIdx: number, openParenCol: number): boolean {
  let parenDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(cleanLines.length, startIdx + 25);
  for (let r = startIdx; r < maxScan; r++) {
    const line = cleanLines[r];
    const colStart = r === startIdx ? openParenCol : 0;
    for (let c = colStart; c < line.length; c++) {
      const ch = line[c];
      if (!seenOpen) {
        if (ch === "(") {
          seenOpen = true;
          parenDepth = 1;
        }
        continue;
      }
      if (parenDepth > 0) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        continue;
      }
      if (ch === "{") return true;
      if (ch === ";") return false;
    }
  }
  return false;
}

function parseBraceOutline(lines: string[], ext: string, preCleanLines?: string[]): OutlineItem[] {
  const items: OutlineItem[] = [];
  const isRust = ext === ".rs";
  const isC = isCExt(ext);
  const isGo = ext === ".go";
  const isShell = isShellExt(ext);

  const cleanLines = preCleanLines ?? stripLinesForBraces(lines, ext);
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
    let matchedOwner: string | undefined;
    let matchedKind: "fn" | "type" | "container" = "fn";
    let matchedStartIdx = i;
    let matchedSig = trimmed;
    const isTestDecl = pendingCfgTest || i <= testBlockEnd;

    if (depth <= 1 && hasCode) {
      if (isRust) {
        const m = trimmed.match(/^(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*(?:extern\s+"[^"]+"\s+)?(fn|struct|enum|trait|mod|type)\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (m) {
          const kw = m[1];
          matchedName = m[2];
          matchedKind = kw === "fn" ? "fn" : kw === "trait" || kw === "mod" ? "container" : "type";
        } else {
          const implOwner = parseRustImplOwner(cleanLines, i);
          if (implOwner) {
            matchedName = implOwner;
            matchedKind = "container";
          }
        }
      } else if (isGo) {
        const methodM = trimmed.match(/^func\s+\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
        if (methodM) {
          matchedOwner = methodM[1];
          matchedName = methodM[2];
          matchedKind = "fn";
        } else {
          const fnM = trimmed.match(/^func\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\(/);
          const typeM = !fnM ? trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s+(?:struct|interface)\b/) : null;
          if (fnM) {
            matchedName = fnM[1];
            matchedKind = "fn";
          } else if (typeM) {
            matchedName = typeM[1];
            matchedKind = "type";
          }
        }
      } else if (isC) {
        const cKwRe = /^(if|for|while|switch|return|else|sizeof|typeof|alignof|_Static_assert|__attribute__|#)\b/;
        const cppQual =
          depth === 0
            ? trimmed.match(/^(?:static\s+|inline\s+|extern\s+|const\s+|unsigned\s+|struct\s+|virtual\s+)*[A-Za-z_][A-Za-z0-9_*&:\s<>]+\b([A-Za-z_][A-Za-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*$/)
            : null;
        if (cppQual && !cKwRe.test(trimmed) && isCFunctionDef(cleanLines, i, clean.indexOf("("))) {
          matchedOwner = cppQual[1];
          matchedName = cppQual[2];
          matchedKind = "fn";
        } else {
          const typeM = trimmed.match(/^(?:typedef\s+)?(struct|enum|union|class)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^\{]+)?\{/);
          const fnM =
            !typeM && depth === 0
              ? trimmed.match(/^(?:static\s+|inline\s+|extern\s+|const\s+|unsigned\s+|struct\s+)*[A-Za-z_][A-Za-z0-9_*\s]+\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*$/)
              : null;
          if (typeM) {
            matchedName = typeM[2];
            matchedKind = typeM[1] === "class" ? "container" : "type";
          } else if (fnM && !cKwRe.test(trimmed) && isCFunctionDef(cleanLines, i, clean.indexOf("("))) {
            matchedName = fnM[1];
            matchedKind = "fn";
          } else if (!typeM && depth === 0 && !raw.startsWith(" ") && !raw.startsWith("\t") && !cKwRe.test(trimmed)) {
            // GNU / BSD / Linux-kernel C/C++ style: return type on previous line, name(params) { at col 0
            const gnuCpp = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)::([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*$/);
            const gnuFn = !gnuCpp ? trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\([^;]*$/) : null;
            if ((gnuCpp || gnuFn) && isCFunctionDef(cleanLines, i, clean.indexOf("("))) {
              let prevIdx = i - 1;
              while (prevIdx >= 0 && !cleanLines[prevIdx].trim()) prevIdx--;
              const prevClean = prevIdx >= 0 ? cleanLines[prevIdx].trim() : "";
              if (
                prevClean &&
                !prevClean.startsWith("#") &&
                !/[;{},\\]$/.test(prevClean) &&
                /^[A-Za-z_]/.test(prevClean)
              ) {
                if (gnuCpp) {
                  matchedOwner = gnuCpp[1];
                  matchedName = gnuCpp[2];
                } else if (gnuFn) {
                  matchedName = gnuFn[1];
                }
                matchedKind = "fn";
                matchedStartIdx = prevIdx;
                matchedSig = `${lines[prevIdx].trim()} ${trimmed}`;
              }
            }
          }
        }
      } else if (isShell) {
        if (depth === 0) {
          const shFn =
            trimmed.match(/^function\s+([A-Za-z_][A-Za-z0-9_-]*)(?:\s*\(\s*\))?\s*(?:\{|$)/) ||
            trimmed.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)\s*(?:\{|$)/);
          if (shFn) {
            matchedName = shFn[1];
            matchedKind = "fn";
          }
        }
      } else {
        const topM = trimmed.match(
          /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/
        );
        const isTsTypeDecl =
          !topM ||
          topM[1] !== "type" ||
          /^(?:export\s+)?(?:declare\s+)?type\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?:<[^>]*>\s*)?=/.test(trimmed);
        let m: RegExpMatchArray | null = null;
        if (topM && isTsTypeDecl) {
          matchedName = topM[2];
          const kw = topM[1];
          matchedKind = kw === "class" ? "container" : kw.startsWith("function") ? "fn" : "type";
        } else {
          if (depth > 0) {
            m = trimmed.match(
              /^(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^\{]+)?\{/
            );
          }
          if (!m && depth === 1) {
            const methodCand = clean.match(
              /^\s*(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+|get\s+|set\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=<|\()/
            );
            if (
              methodCand &&
              !/^(if|for|while|switch|catch|constructor|return|throw|new|await|typeof|delete|super)\b/.test(methodCand[1]) &&
              isClassMethodDecl(cleanLines, i, methodCand[0].length)
            ) {
              m = methodCand;
            }
          }
          if (!m && depth === 0) {
            const arrowCand = trimmed.match(
              /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/
            );
            if (arrowCand && isArrowDecl(cleanLines, i)) m = arrowCand;
          }
          if (m && !/^(if|for|while|switch|catch|constructor)\b/.test(m[1])) {
            matchedName = m[1];
            matchedKind = "fn";
          }
        }
      }
    }

    if (matchedName) {
      const range = findBlockRange(cleanLines, i);
      const endIdx = range.closeIdx;
      if (pendingCfgTest) {
        testBlockEnd = Math.max(testBlockEnd, endIdx);
        pendingCfgTest = false;
      }
      items.push({
        name: matchedName,
        ...(matchedOwner ? { owner: matchedOwner } : {}),
        kind: matchedKind,
        sig: matchedSig.replace(/\s*\{\s*$/, "").slice(0, 100),
        start: matchedStartIdx + 1,
        end: endIdx + 1,
        ...(range.openIdx >= 0 ? { openLine: range.openIdx + 1 } : {}),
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

function parseOutlineWithClean(
  relPath: string,
  content: string
): { items: OutlineItem[]; cleanLines?: string[]; lines: string[]; ext: string } {
  const ext = inferSourceExt(relPath, content);
  const lines = content.split("\n");
  let cleanLines: string[] | undefined;
  let items: OutlineItem[];
  if (ext === ".py") {
    items = parsePythonOutline(lines);
  } else {
    cleanLines = stripLinesForBraces(lines, ext);
    items = parseBraceOutline(lines, ext, cleanLines);
  }
  let currentOwner: OutlineItem | null = null;
  for (const it of items) {
    if (it.indent === 0) {
      currentOwner = it;
    } else if (!it.owner && currentOwner && it.start > currentOwner.start && it.end <= currentOwner.end) {
      it.owner = currentOwner.name;
    }
  }
  return { items, cleanLines, lines, ext };
}

function parseOutline(relPath: string, content: string): OutlineItem[] {
  return parseOutlineWithClean(relPath, content).items;
}

function resolveSymbolItems(
  relPath: string,
  content: string,
  name: string,
  allowSubstring: boolean,
  preItems?: OutlineItem[]
): { items: OutlineItem[]; matches: OutlineItem[]; defaultSep: string; isQualified: boolean } {
  const items = preItems ?? parseOutline(relPath, content);
  const ext = inferSourceExt(relPath, content);
  const defaultSep = ext === ".rs" || isCExt(ext) ? "::" : ".";
  const trimmedName = name.trim();
  const qualParts = trimmedName.includes("::") || trimmedName.includes(".") ? trimmedName.split(/::|\./) : null;
  const isQualified =
    qualParts !== null &&
    qualParts.length >= 2 &&
    qualParts.every((p) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p));
  let matches: OutlineItem[];
  if (isQualified && qualParts) {
    const ownerQ = qualParts[qualParts.length - 2];
    const memberQ = qualParts[qualParts.length - 1];
    matches = items.filter((it) => it.owner === ownerQ && it.name === memberQ);
    if (matches.length === 0) {
      const oLow = ownerQ.toLowerCase();
      const mLow = memberQ.toLowerCase();
      matches = items.filter((it) => it.owner?.toLowerCase() === oLow && it.name.toLowerCase() === mLow);
    }
    if (matches.length === 0 && allowSubstring) {
      const oLow = ownerQ.toLowerCase();
      const mLow = memberQ.toLowerCase();
      matches = items.filter(
        (it) => it.owner !== undefined && it.owner.toLowerCase().includes(oLow) && it.name.toLowerCase().includes(mLow)
      );
    }
  } else {
    matches = items.filter((it) => it.name === trimmedName);
    if (matches.length === 0) {
      const lower = trimmedName.toLowerCase();
      matches = items.filter((it) => it.name.toLowerCase() === lower);
    }
    if (matches.length === 0 && allowSubstring) {
      const lower = trimmedName.toLowerCase();
      matches = items.filter((it) => it.name.toLowerCase().includes(lower));
    }
  }
  const nonTest = matches.filter((it) => !it.isTest);
  if (nonTest.length > 0) matches = nonTest;
  return { items, matches, defaultSep, isQualified };
}

function formatSymbolNotFound(
  fnName: string,
  relPath: string,
  name: string,
  items: OutlineItem[],
  defaultSep: string,
  isQualified: boolean
): string {
  const displayNames = items.map((it) => (isQualified && it.owner ? `${it.owner}${defaultSep}${it.name}` : it.name));
  const unique = [...new Set(displayNames)];
  const tokens = name.trim().toLowerCase().split(/[:_.\-\s]+/).filter((t) => t.length >= 2);
  const ranked =
    tokens.length > 0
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
  return `${fnName}(${relPath}, ${JSON.stringify(name)}): not found. Symbols: ${shown}${extra}`;
}

function buildSkeleton(
  relPath: string,
  content: string,
  opts?: { noTests?: boolean; maxStructLines?: number }
): string {
  const { items, cleanLines: parsedClean, lines, ext } = parseOutlineWithClean(relPath, content);
  const isPy = ext === ".py";
  const isHashComment = isPy || isShellExt(ext);
  const noTests = opts?.noTests !== false;
  const maxTypeLines = Math.max(8, opts?.maxStructLines ?? 40);

  // Build non-overlapping collapse spans: 1-indexed startLine -> { skipTo, replacementLine }
  const collapseMap = new Map<number, { skipTo: number; line: string }>();

  // 1) Collapse Rust #[cfg(test)] blocks or Vitest inline tests while preserving original line numbers
  if (noTests) {
    if (ext === ".rs") {
      const cleanLines = parsedClean ?? stripLinesForBraces(lines, ext);
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*#\[cfg\(test\)\]/.test(lines[i])) {
          const endIdx = findBlockEndBrace(cleanLines, i);
          collapseMap.set(i + 1, {
            skipTo: endIdx + 1,
            line: `${i + 1}: // [test L${i + 1}-L${endIdx + 1} (${endIdx - i + 1}L) omitted]`,
          });
          i = endIdx;
        }
      }
    } else {
      const markerIdx = lines.findIndex((l) => /^\s*if\s*\(\s*import\.meta\.vitest\b/.test(l));
      if (markerIdx !== -1) {
        collapseMap.set(markerIdx + 1, {
          skipTo: lines.length,
          line: `${markerIdx + 1}: // [inline tests L${markerIdx + 1}-L${lines.length} (${lines.length - markerIdx}L) omitted]`,
        });
      }
    }
  }

  const isInsideCollapse = (ln: number): boolean => {
    for (const [s, c] of collapseMap) {
      if (ln >= s && ln <= c.skipTo) return true;
    }
    return false;
  };

  // 2) Collapse function/method bodies & oversized type bodies
  for (const it of items) {
    if (isInsideCollapse(it.start)) continue;
    if (noTests && it.isTest) {
      collapseMap.set(it.start, {
        skipTo: it.end,
        line: `${it.start}: ${isHashComment ? "#" : "//"} [test ${it.name} L${it.start}-L${it.end} (${it.end - it.start + 1}L) omitted]`,
      });
      continue;
    }
    const span = it.end - it.start + 1;
    if (it.kind === "fn" && span >= 4 && it.openLine !== undefined && it.openLine < it.end) {
      const ol = it.openLine;
      const rawOpen = lines[ol - 1] ?? "";
      if (isPy) {
        const ind = (lines[it.start - 1]?.match(/^(\s*)/) || ["", ""])[1];
        collapseMap.set(ol + 1, {
          skipTo: it.end,
          line: `${ol + 1}: ${ind}    ...  # L${it.start}-L${it.end} (${span}L)`,
        });
      } else {
        const bracePos = rawOpen.lastIndexOf("{");
        const prefix = bracePos >= 0 ? rawOpen.slice(0, bracePos).trimEnd() : rawOpen.trimEnd();
        const bodyMarker = isHashComment ? `# L${it.start}-L${it.end} (${span}L)` : `/* L${it.start}-L${it.end} (${span}L) */`;
        collapseMap.set(ol, {
          skipTo: it.end,
          line: `${ol}: ${prefix} { ${bodyMarker} }`,
        });
      }
    } else if (it.kind === "type" && span > maxTypeLines) {
      const cutAt = it.start + maxTypeLines - 4;
      if (cutAt < it.end - 1) {
        collapseMap.set(cutAt, {
          skipTo: it.end - 1,
          line: `${cutAt}: ${isHashComment ? "#" : "//"} [... ${it.end - cutAt} more lines in ${it.name} (L${it.start}-L${it.end}) ...]`,
        });
      }
    }
  }

  const out: string[] = [];
  for (let ln = 1; ln <= lines.length; ln++) {
    const c = collapseMap.get(ln);
    if (c) {
      out.push(c.line);
      ln = c.skipTo;
      continue;
    }
    out.push(`${ln}: ${lines[ln - 1]}`);
  }
  return `=== ${relPath} (${lines.length}L, skeleton) ===\n${out.join("\n")}`;
}

function stripTestsFromSource(relPath: string, content: string): string {
  const ext = inferSourceExt(relPath, content);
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

interface GrepHit {
  file: string;
  line: number;
  text: string;
  before?: string[];
  after?: string[];
}

function isGrepHitArray(v: unknown): v is GrepHit[] {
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

function unwrapShData(v: unknown): any {
  if (typeof v === "string" || v === null || v === undefined || typeof v !== "object") return v;
  if (isShResult(v)) return v.output;
  if (v instanceof String) return v.valueOf();
  return v;
}

const safeFsPromises: typeof fs.promises = new Proxy(fs.promises, {
  get(target, prop, receiver) {
    if (prop === "writeFile") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.writeFile as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    if (prop === "appendFile") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.appendFile as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    const val = Reflect.get(target, prop, receiver);
    return typeof val === "function" ? val.bind(target) : val;
  },
});

const safeFs: typeof fs = new Proxy(fs, {
  get(target, prop, receiver) {
    if (prop === "promises") return safeFsPromises;
    if (prop === "writeFileSync") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.writeFileSync as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    if (prop === "appendFileSync") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.appendFileSync as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    if (prop === "writeFile") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.writeFile as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    if (prop === "appendFile") {
      return (file: any, data: any, ...rest: any[]) =>
        (target.appendFile as any)(unwrapShData(file), unwrapShData(data), ...rest);
    }
    if (prop === "writeSync") {
      return (fd: any, data: any, ...rest: any[]) =>
        (target.writeSync as any)(fd, unwrapShData(data), ...rest);
    }
    if (prop === "write") {
      return (fd: any, data: any, ...rest: any[]) =>
        (target.write as any)(fd, unwrapShData(data), ...rest);
    }
    const val = Reflect.get(target, prop, receiver);
    return typeof val === "function" ? val.bind(target) : val;
  },
});

const safeFsModule = new Proxy(safeFs as any, {
  get(target, prop, receiver) {
    if (prop === "default") return safeFs;
    return Reflect.get(target, prop, receiver);
  },
});

const safeFsPromisesModule = new Proxy(safeFsPromises as any, {
  get(target, prop, receiver) {
    if (prop === "default") return safeFsPromises;
    return Reflect.get(target, prop, receiver);
  },
});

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

function isDistillableShOutput(text: string): boolean {
  return (
    /^diff --git /m.test(text) ||
    /^error(?:\[E\d+\])?:/m.test(text) ||
    /^test result:/m.test(text) ||
    /^\s*Compiling\s+\S+/m.test(text) ||
    /error TS\d+:/.test(text) ||
    /^\((?:pass|fail)\)\s+/m.test(text) ||
    /^FAILED\s+|^===+ FAILURES ===+|^--- FAIL:|^FAIL\t/m.test(text)
  );
}

function compactFormat(v: unknown, cwdState?: Record<string, unknown>): string {
  if (typeof v === "string") return v;
  if (v === undefined) return "undefined";
  if (isShResult(v)) {
    if (v.output.length > 5500 && typeof (v as any).summary === "function" && isDistillableShOutput(v.output)) {
      const distilled = String((v as any).summary(5500));
      const spillPath = spillOutput(`[exit ${v.code}]\n${v.output}`, cwdState);
      return `${distilled}\n[Auto-distilled ${v.output.length}c -> ${distilled.length}c; full raw output saved to ${spillPath} & state._last]`;
    }
    return `[exit ${v.code}]\n${v.output}`;
  }
  if (isGrepHitArray(v)) {
    const hasCtx = v.some((h) => (h.before?.length ?? 0) > 0 || (h.after?.length ?? 0) > 0);
    if (!hasCtx) return v.map((h) => `${h.file}:${h.line}: ${h.text}`).join("\n");
    const out: string[] = [];
    let i = 0;
    while (i < v.length) {
      const file = v[i].file;
      const lines = new Map<number, { text: string; isMatch: boolean }>();
      while (i < v.length && v[i].file === file) {
        const h = v[i++];
        const bLen = h.before?.length ?? 0;
        if (h.before) {
          for (let j = 0; j < bLen; j++) {
            const ln = h.line - bLen + j;
            if (!lines.has(ln)) lines.set(ln, { text: h.before[j], isMatch: false });
          }
        }
        lines.set(h.line, { text: h.text, isMatch: true });
        if (h.after) {
          for (let j = 0; j < h.after.length; j++) {
            const ln = h.line + 1 + j;
            if (!lines.has(ln)) lines.set(ln, { text: h.after[j], isMatch: false });
          }
        }
      }
      const sorted = [...lines.entries()].sort((a, b) => a[0] - b[0]);
      for (const [ln, entry] of sorted) {
        out.push(`${file}:${ln}${entry.isMatch ? ":" : "-"} ${entry.text}`);
      }
    }
    return out.join("\n");
  }
  if (Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) {
    return safeJson(v);
  }
  const oneLine = safeJson(v);
  if (oneLine.length <= 140) return oneLine;
  return safeJson(v, 2);
}

interface OutputSection {
  text: string;
  headRatio: number;
}

function splitMultiFileSections(text: string, headRatio = 0.45): OutputSection[] | null {
  if (!text.includes("=== ")) return null;
  const parts = text.split(/^(?==== [^\n]+ ===\s*$)/m).filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  return parts.map((p) => ({ text: p.replace(/\n$/, ""), headRatio }));
}

function shrinkSection(text: string, cap: number, headRatio: number): string {
  if (text.length <= cap) return text;
  const sub = splitMultiFileSections(text, headRatio);
  if (sub && sub.length >= 2) {
    return fairShareShrinkOnly(sub, cap, "\n");
  }
  return headTail(text, cap, headRatio, false);
}

const SECTION_HEADER_RE = /^(?:=== [^\n]+ ===|--- [^\n]+ ---|## [^\n]+)(?:\n|$)/;

function groupSectionsByHeader(sections: OutputSection[]): OutputSection[] {
  const groups: { parts: string[]; headRatio: number }[] = [];
  for (const s of sections) {
    if (SECTION_HEADER_RE.test(s.text) || groups.length === 0) {
      groups.push({ parts: [s.text], headRatio: s.headRatio });
    } else {
      groups[groups.length - 1].parts.push(s.text);
    }
  }
  return groups.map((g) => ({ text: g.parts.join("\n"), headRatio: g.headRatio }));
}

function fairShareShrinkOnly(
  sections: OutputSection[],
  budget: number,
  sep: string,
  allowCoalesce = true
): string {
  const sepTotal = Math.max(0, sections.length - 1) * sep.length;
  let remaining = Math.max(0, budget - sepTotal);
  const indexed = sections.map((s, idx) => ({ idx, ...s }));
  const sorted = [...indexed].sort((a, b) => a.text.length - b.text.length);
  const caps = new Array<number>(sections.length);
  let minShrunkCap = Infinity;

  for (let i = 0; i < sorted.length; i++) {
    const leftCount = sorted.length - i;
    const fairShare = Math.floor(remaining / leftCount);
    const s = sorted[i];
    if (s.text.length <= fairShare) {
      caps[s.idx] = s.text.length;
      remaining -= s.text.length;
    } else {
      const cap = Math.max(80, fairShare);
      caps[s.idx] = cap;
      minShrunkCap = Math.min(minShrunkCap, cap);
      remaining = Math.max(0, remaining - cap);
    }
  }

  if (minShrunkCap < 240) {
    if (allowCoalesce) {
      const grouped = groupSectionsByHeader(sections);
      if (grouped.length >= 2 && grouped.length < sections.length) {
        return fairShareShrinkOnly(grouped, budget, sep, false);
      }
    }
    const joinSep = sections.length > 24 && sep === "\n\n" ? "\n" : sep;
    return headTail(sections.map((s) => s.text).join(joinSep), budget, 0.4, false);
  }

  return sections
    .map((s, idx) => shrinkSection(s.text, caps[idx], s.headRatio))
    .join(sep);
}

function buildOutputSections(logs: string[], ret: unknown, cwdState?: Record<string, unknown>): { sections: OutputSection[]; sep: string } {
  const sections: OutputSection[] = [];
  for (const log of logs) {
    const sub = splitMultiFileSections(log, 0.45);
    if (sub) sections.push(...sub);
    else sections.push({ text: log, headRatio: 0.4 });
  }
  if (ret !== undefined) {
    if (typeof ret === "string") {
      const sub = splitMultiFileSections(ret, 0.45);
      if (sub) sections.push(...sub);
      else sections.push({ text: ret, headRatio: 0.35 });
    } else if (isShResult(ret)) {
      sections.push({ text: compactFormat(ret, cwdState), headRatio: 0.25 });
    } else if (isGrepHitArray(ret) || ret === null || typeof ret !== "object" || Array.isArray(ret)) {
      sections.push({ text: compactFormat(ret, cwdState), headRatio: 0.4 });
    } else {
      for (const [k, v] of Object.entries(ret as Record<string, unknown>)) {
        const formatted = compactFormat(v, cwdState);
        const text = formatted.includes("\n") ? `## ${k}\n${formatted}` : `## ${k}: ${formatted}`;
        sections.push({ text, headRatio: isShResult(v) ? 0.25 : 0.4 });
      }
    }
  }
  return { sections, sep: "\n\n" };
}

function formatFinalOutput(
  logs: string[],
  ret: unknown,
  footer: string,
  budget = MAX_TOTAL_CHARS,
  cwdState?: Record<string, unknown>
): string {
  const { sections, sep } = buildOutputSections(logs, ret, cwdState);
  const bodyFull = sections.map((s) => s.text).join(sep);
  const full = [bodyFull, footer].filter(Boolean).join("\n\n") || "(ok)";
  if (full.length <= budget && Buffer.byteLength(full, "utf8") <= budget) return full;

  const fullPath = spillOutput(full, cwdState);
  const spillNote = `[Full output saved to ${fullPath} & state._last]`;
  const tailParts = [spillNote, footer].filter(Boolean).join("\n\n");
  const bodyBudget = Math.max(800, budget - tailParts.length - 4);

  const boundedBody =
    sections.length === 1
      ? shrinkSection(sections[0].text, bodyBudget, sections[0].headRatio)
      : fairShareShrinkOnly(sections, bodyBudget, sep);

  const assembled = [boundedBody, tailParts].filter(Boolean).join("\n\n");
  const charBounded = assembled.length <= budget ? assembled : headTail(assembled, budget, 0.4, false);
  return boundUtf8Bytes(charBounded, budget);
}

function boundUtf8Bytes(text: string, maxBytes: number): string {
  let bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return text;
  let cur = text;
  for (let pass = 0; pass < 3 && bytes > maxBytes; pass++) {
    const ratio = maxBytes / bytes;
    const nextChars = Math.max(400, Math.floor(cur.length * ratio) - 80);
    cur = headTail(cur, nextChars, 0.4, false);
    bytes = Buffer.byteLength(cur, "utf8");
  }
  return cur;
}

function summarizeShOutput(code: number, stdoutRaw: string, stderrRaw: string, maxChars = 3500): string {
  const combined = [stdoutRaw, stderrRaw].filter(Boolean).join("\n");
  if (!combined) return `[exit ${code}] (no output)`;
  const lines = combined.split(/\r?\n/);

  // 1) Unified git diff summary when large
  if (/^diff --git /m.test(combined)) {
    if (combined.length <= maxChars) return `[exit ${code}]\n${combined}`;
    const out: string[] = [`[exit ${code}] git diff summary:`];
    let curFile = "";
    let added = 0;
    let deleted = 0;
    let hunks: string[] = [];
    const flush = () => {
      if (!curFile) return;
      out.push(`  ${curFile} (+${added}/-${deleted})${hunks.length ? `  [${hunks.slice(0, 4).join(" | ")}${hunks.length > 4 ? ` +${hunks.length - 4}` : ""}]` : ""}`);
      added = 0;
      deleted = 0;
      hunks = [];
    };
    for (const l of lines) {
      if (l.startsWith("diff --git ")) {
        flush();
        const m = l.match(/^diff --git a\/(.+?) b\/(.+)$/);
        curFile = m ? m[2] : l.slice(11);
      } else if (l.startsWith("@@ ")) {
        hunks.push(l.slice(0, 90));
      } else if (l.startsWith("+") && !l.startsWith("+++")) {
        added++;
      } else if (l.startsWith("-") && !l.startsWith("---")) {
        deleted++;
      }
    }
    flush();
    return headTail(out.join("\n"), maxChars, 0.7, false);
  }

  // 2) Cargo / rustc compiler & test output
  const isRustOut =
    /^error(?:\[E\d+\])?:/m.test(combined) ||
    /^test result:/m.test(combined) ||
    /^\s*Compiling\s+\S+/m.test(combined);
  if (isRustOut) {
    const out: string[] = [`[exit ${code}]`];
    const diagBlocks: string[] = [];
    const testFailed: string[] = [];
    const testResults: string[] = [];
    let inFailures = false;
    const failureDetails: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^(?:error(?:\[E\d+\])?|warning(?:\([^)]+\))?):/.test(l)) {
        if (diagBlocks.length < 18) {
          const blk = [l];
          for (let j = i + 1; j < Math.min(lines.length, i + 9); j++) {
            const nl = lines[j];
            if (!nl.trim()) break;
            if (/^(?:error|warning|test result:|test\s+\S+\s+\.\.\.|failures:|Compiling |Checking |Finished |Running )/.test(nl)) break;
            blk.push(nl);
          }
          diagBlocks.push(blk.join("\n"));
        }
      } else if (/^test\s+\S+\s+\.\.\.\s+FAILED/.test(l)) {
        testFailed.push(l);
      } else if (/^test result:/.test(l)) {
        testResults.push(l);
        inFailures = false;
      } else if (l === "failures:") {
        inFailures = true;
      } else if (inFailures && failureDetails.length < 40) {
        failureDetails.push(l);
      }
    }
    if (diagBlocks.length) out.push(diagBlocks.join("\n\n"));
    if (testFailed.length) out.push("Failed tests:\n" + testFailed.slice(0, 25).join("\n"));
    if (failureDetails.length) out.push("Failure details:\n" + failureDetails.join("\n"));
    if (testResults.length) out.push(testResults.join("\n"));
    if (out.length === 1) {
      const nonNoise = lines.filter((l) => !/^\s*(?:Compiling|Downloading|Checking|Fresh|Running|Doc-tests)\s+/.test(l) && !/^test\s+\S+\s+\.\.\.\s+ok$/.test(l));
      out.push(nonNoise.slice(-30).join("\n"));
    }
    return headTail(out.join("\n"), maxChars, 0.65, false);
  }

  // 3) TypeScript / Bun / Vitest / Jest / ESLint
  const isJsTestOrTsc =
    /error TS\d+:/.test(combined) ||
    /^\((?:pass|fail)\)\s+/m.test(combined) ||
    /^\s*(?:FAIL|PASS)\s+\S+/m.test(combined);
  if (isJsTestOrTsc) {
    const out: string[] = [`[exit ${code}]`];
    const picked: string[] = [];
    let captureAfter = 0;
    for (const l of lines) {
      if (
        /error TS\d+:|^\(fail\)|^\s*FAIL\s+|^\s*Expected:|^\s*Received:|^\s*error:|^\s*AssertionError|^\s*TypeError:|^\s*ReferenceError:|ran \d+ tests|^\s*\d+\s+(?:pass|fail)\b|^\s*Test Files|^\s*Tests\s+/i.test(l)
      ) {
        picked.push(l);
        captureAfter = /^\(fail\)|^\s*FAIL\s+/.test(l) ? 5 : 0;
      } else if (captureAfter > 0) {
        picked.push(l);
        captureAfter--;
      }
    }
    out.push(picked.length ? picked.join("\n") : lines.slice(-30).join("\n"));
    return headTail(out.join("\n"), maxChars, 0.65, false);
  }

  // 4) Python (pytest / mypy / ruff) & Go (go test / go build)
  if (/^FAILED\s+|^===+ FAILURES ===+|^--- FAIL:|^FAIL\t/m.test(combined)) {
    const out: string[] = [`[exit ${code}]`];
    const picked = lines.filter((l) =>
      /^(?:FAILED\s+|E\s{3}|--- FAIL:|FAIL\t|ok\t|=+ .* (?:passed|failed|error).* =+|\S+\.(?:py|go):\d+:)/.test(l)
    );
    out.push(picked.length ? picked.join("\n") : lines.slice(-30).join("\n"));
    return headTail(out.join("\n"), maxChars, 0.65, false);
  }

  // 5) Generic fallback
  if (combined.length <= maxChars) return `[exit ${code}]\n${combined}`;
  const seen = new Set<string>();
  const hot: string[] = [];
  for (const l of lines) {
    if (/\b(?:error|failed|fail|panic|exception|fatal|warn(?:ing)?)\b/i.test(l) && !seen.has(l)) {
      seen.add(l);
      hot.push(l);
      if (hot.length >= 40) break;
    }
  }
  const tail = lines.slice(-15);
  const body = hot.length
    ? `Key lines (${hot.length}):\n${hot.join("\n")}\n\nTail:\n${tail.join("\n")}`
    : combined;
  return headTail(`[exit ${code}]\n${body}`, maxChars, 0.6, false);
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
    [SH_STDOUT_RAW]: { value: stdoutRaw, enumerable: false },
    exitCode: { value: code, enumerable: false },
    status: { value: code, enumerable: false },
    ok: { value: code === 0, enumerable: false },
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
    lines: { value: () => out.split(/\r?\n/).filter((l) => l.length > 0), enumerable: false },
    summary: { value: (maxC?: number) => summarizeShOutput(code, stdoutRaw, stderrRaw, maxC), enumerable: false },
    json: {
      value: (opts?: { allowNonZero?: boolean }) => {
        if (code !== 0 && !opts?.allowNonZero) {
          const rawErr = (stderrRaw || stdoutRaw).trim();
          const detail = rawErr ? clipDiagnosticPreview(rawErr) : "";
          throw new Error(`sh.json(): command exited with code ${code}${detail ? `: ${detail}` : ""}`);
        }
        const trimmed = stdoutRaw.trim();
        try {
          return JSON.parse(trimmed);
        } catch (firstErr: any) {
          // Fallback: strip leading/trailing banner lines (e.g. SSH MOTD) before outer JSON object/array
          const firstObj = trimmed.indexOf("{");
          const firstArr = trimmed.indexOf("[");
          const start =
            firstObj === -1 ? firstArr : firstArr === -1 ? firstObj : Math.min(firstObj, firstArr);
          if (start !== -1) {
            const closeCh = trimmed[start] === "{" ? "}" : "]";
            const end = trimmed.lastIndexOf(closeCh);
            if (end > start) {
              try {
                return JSON.parse(trimmed.slice(start, end + 1));
              } catch {}
            }
          }
          throw new Error(
            `sh.json(): invalid JSON (${firstErr?.message || String(firstErr)}). stdout: ${clipDiagnosticPreview(trimmed, 420, 160, 240)}`
          );
        }
      },
      enumerable: false,
    },
    tryJson: {
      value: <T = unknown>(fallback?: T): T | undefined => {
        try {
          return result.json();
        } catch {
          return fallback;
        }
      },
      enumerable: false,
    },
  });
  return result as {
    code: number;
    exitCode: number;
    status: number;
    ok: boolean;
    stdout: string;
    stderr: string;
    output: string;
    json: () => any;
    lines: () => string[];
    summary: (maxChars?: number) => string;
  };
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

const fileListCache = new Map<string, { ts: number; files: string[] }>();

function getWorkspaceFiles(cwd: string): string[] {
  const now = Date.now();
  const cached = fileListCache.get(cwd);
  if (cached && now - cached.ts < 5000) return cached.files;
  let files: string[] = [];
  const r = spawnSync("rg", ["--files"], { cwd, encoding: "utf8", timeout: 1500, maxBuffer: 5 * 1024 * 1024 });
  if (r.status === 0 && r.stdout) {
    files = r.stdout.split("\n").filter(Boolean).slice(0, 15000);
  }
  fileListCache.set(cwd, { ts: now, files });
  if (fileListCache.size > 16) {
    const oldest = fileListCache.keys().next().value;
    if (oldest) fileListCache.delete(oldest);
  }
  return files;
}

function suggestMissingFile(cwd: string, relPath: string, abs: string): string {
  const suggestions: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    const norm = p.startsWith(cwd + path.sep) ? path.relative(cwd, p) : p;
    if (!seen.has(norm)) {
      seen.add(norm);
      suggestions.push(norm);
    }
  };

  // 1. Module-directory equivalents (e.g. foo.rs -> foo/mod.rs, foo.ts -> foo/index.ts)
  const ext = path.extname(abs);
  const noExt = ext ? abs.slice(0, -ext.length) : abs;
  for (const cand of ["mod.rs", "index.ts", "index.tsx", "index.js", "__init__.py"]) {
    const p = path.join(noExt, cand);
    if (fs.existsSync(p)) add(p);
  }
  if (fs.existsSync(noExt) && fs.statSync(noExt).isDirectory()) {
    try {
      for (const e of fs.readdirSync(noExt).slice(0, 5)) add(path.join(noExt, e));
    } catch {}
  }

  // 2. Sibling files in parent directory matching stem
  const dir = path.dirname(abs);
  const base = path.basename(abs).toLowerCase();
  const stem = path.basename(abs, ext).toLowerCase();
  if (fs.existsSync(dir)) {
    try {
      const entries = fs.readdirSync(dir);
      for (const e of entries) {
        const el = e.toLowerCase();
        if (el.includes(stem) || stem.includes(path.basename(el, path.extname(el)))) {
          add(path.join(dir, e));
        }
      }
      if (suggestions.length === 0) {
        for (const e of entries.slice(0, 6)) add(path.join(dir, e));
      }
    } catch {}
  }

  // 3. Workspace-wide basename / stem matches via cached rg --files
  if (suggestions.length < 6 && stem.length >= 3) {
    const all = getWorkspaceFiles(cwd);
    for (const f of all) {
      const fb = path.basename(f).toLowerCase();
      if (fb === base || fb.includes(stem)) {
        add(f);
        if (suggestions.length >= 8) break;
      }
    }
  }

  if (suggestions.length > 0) {
    return `ENOENT: ${relPath} not found. Did you mean: ${suggestions.slice(0, 8).join(", ")}`;
  }
  return `ENOENT: no such file or directory, open '${abs}'`;
}

function resolveWorkspaceCwd(workdir?: string): string {
  if (workdir && workdir.trim()) return path.resolve(workdir);
  const cur = process.cwd();
  const idx = cur.indexOf(`${path.sep}.agents${path.sep}`);
  if (idx > 0) return cur.slice(0, idx);
  const resolvedCur = path.resolve(cur);
  if (
    resolvedCur === path.resolve(import.meta.dir) ||
    resolvedCur.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins`) ||
    resolvedCur.includes(`${path.sep}.claude${path.sep}plugins${path.sep}cache`)
  ) {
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

function rewriteDynamicImports(code: string): string {
  if (!/\bimport\s*\(/.test(code)) return code;
  let out = "";
  let i = 0;
  let quote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  const templateBraceStack: number[] = [];
  let prevNonWs = "";
  let prevTwo = "";
  let prevWord = "";

  const isIdentStart = (c: string) => /[A-Za-z_$]/.test(c);
  const isIdentPart = (c: string) => /[A-Za-z0-9_$]/.test(c);

  const isDynamicImportCallAt = (openParenIdx: number): boolean => {
    let p = openParenIdx + 1;
    let pDepth = 1;
    let hasArg = false;
    let q: string | null = null;
    while (p < code.length && pDepth > 0) {
      const c = code[p];
      if (q) {
        if (c === "\\" && p + 1 < code.length) p += 2;
        else {
          if (c === q) q = null;
          p++;
        }
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        q = c;
        hasArg = true;
        p++;
        continue;
      }
      if (c === "/" && code[p + 1] === "/") {
        while (p < code.length && code[p] !== "\n") p++;
        continue;
      }
      if (c === "/" && code[p + 1] === "*") {
        p += 2;
        while (p < code.length && !(code[p] === "*" && code[p + 1] === "/")) p++;
        p += 2;
        continue;
      }
      if (c === "(") {
        pDepth++;
        hasArg = true;
      } else if (c === ")") {
        pDepth--;
      } else if (!/\s/.test(c)) {
        hasArg = true;
      }
      p++;
    }
    if (pDepth !== 0 || !hasArg) return false;
    while (p < code.length && /\s/.test(code[p])) p++;
    // Method definition like `{ import(x) { ... } }` has `{` right after `)`
    return code[p] !== "{";
  };

  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1] || "";

    if (inLineComment) {
      out += ch;
      if (ch === "\n") inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === "*" && next === "/") {
        out += "/";
        inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (inRegex) {
      out += ch;
      if (ch === "\n" || ch === "\r") {
        inRegex = false;
        inRegexClass = false;
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < code.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (ch === "/" && !inRegexClass) {
        inRegex = false;
        prevTwo = prevNonWs + "/";
        prevNonWs = "/";
        prevWord = "";
      }
      i++;
      continue;
    }
    if (inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < code.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        prevNonWs = "`";
        prevWord = "";
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += "{";
        templateBraceStack.push(0);
        inTemplate = false;
        prevNonWs = "{";
        prevWord = "";
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < code.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        prevNonWs = quote;
        prevWord = "";
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "//";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "/*";
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/") {
      const isPostfixIncDec = prevTwo === "++" || prevTwo === "--";
      const canStartRegex =
        !isPostfixIncDec &&
        (!prevNonWs ||
          "([{,;:=!&|?+-*%^~<>".includes(prevNonWs) ||
          JS_REGEX_KEYWORDS.has(prevWord));
      if (canStartRegex) {
        inRegex = true;
        inRegexClass = false;
        out += ch;
        i++;
        continue;
      }
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (ch === "}") {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          inTemplate = true;
          out += ch;
          prevNonWs = "}";
          prevWord = "";
          i++;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1]--;
      }
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end])) end++;
      const word = code.slice(i, end);
      if (word === "import" && prevNonWs !== ".") {
        let ws = end;
        while (ws < code.length && /\s/.test(code[ws])) ws++;
        if (code[ws] === "(" && isDynamicImportCallAt(ws)) {
          out += "__codemodeImport";
          prevNonWs = "t";
          prevWord = "__codemodeImport";
          i = end;
          continue;
        }
      }
      out += word;
      prevNonWs = word[word.length - 1];
      prevWord = word;
      i = end;
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) {
      prevTwo = prevNonWs + ch;
      prevNonWs = ch;
      prevWord = "";
    }
    i++;
  }
  return out;
}

class ScriptExitSignal {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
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
  let code: string;
  let inputs: Record<string, string>;
  try {
    ({ code, inputs } = parseInputBlocks(rawCode));
  } catch (err: any) {
    return { isError: true, text: `Error: ${err?.message || String(err)}` };
  }
  const logs: string[] = [];
  const changed = new Set<string>();
  const resolveSafe = (rel: string) => path.resolve(cwd, rel);
  const baseRequire = createRequire(path.join(cwd, "package.json"));
  const userRequire = Object.assign(
    (id: string) => {
      if (id === "fs" || id === "node:fs") return safeFs;
      if (id === "fs/promises" || id === "node:fs/promises") return safeFsPromises;
      return baseRequire(id);
    },
    {
      resolve: baseRequire.resolve,
      cache: baseRequire.cache,
      main: baseRequire.main,
      extensions: (baseRequire as any).extensions,
    }
  );

  const scriptDeadline = Date.now() + SCRIPT_DEADLINE_MS;
  const scriptAbort = new AbortController();
  const remainingMs = () => Math.max(250, scriptDeadline - Date.now());
  const guardScriptDeadline = () => {
    if (Date.now() >= scriptDeadline) {
      scriptAbort.abort();
      throw new Error(
        `Script exceeded ${SCRIPT_DEADLINE_MS / 1000}s safety limit (below 180s MCP timeout). Use native run_command or bg()/bgRead() for long builds/deploys.`
      );
    }
  };

  // Safe fetch wrapper with default 30s timeout so hung HTTP endpoints never deadlock the MCP server
  const baseFetch = globalThis.fetch;
  const safeFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (init?.signal) return baseFetch(input, init);
    const timeout = Math.min(DEFAULT_FETCH_TIMEOUT_MS, remainingMs());
    return baseFetch(input, { ...init, signal: AbortSignal.timeout(timeout) });
  };

  let activeTxSnapshots: Map<string, Buffer | null> | null = null;
  let activeTxCollect = false;
  let activeTxErrors: string[] = [];
  const MAX_COLLECTED_TX_ERRORS = 8;
  function formatCollectedTxErrors(errs: string[]): string {
    return `tx() collected ${errs.length} edit error(s):\n\n${errs.map((e, i) => `[${i + 1}/${errs.length}] ${e}`).join("\n\n")}`;
  }
  function recordOrThrowTxError(msg: string): string {
    if (activeTxSnapshots && activeTxCollect) {
      activeTxErrors.push(msg);
      if (activeTxErrors.length >= MAX_COLLECTED_TX_ERRORS) {
        throw new Error(formatCollectedTxErrors(activeTxErrors));
      }
      return `[tx deferred error #${activeTxErrors.length}]`;
    }
    throw new Error(msg);
  }
  function guardPendingTxErrors() {
    if (activeTxSnapshots && activeTxErrors.length > 0) {
      throw new Error(formatCollectedTxErrors(activeTxErrors));
    }
  }
  function snapshotBeforeMutate(abs: string) {
    if (!activeTxSnapshots || activeTxSnapshots.has(abs)) return;
    try {
      const st = fs.lstatSync(abs);
      if (st.isFile()) {
        activeTxSnapshots.set(abs, fs.readFileSync(abs));
      } else {
        activeTxSnapshots.set(abs, fs.existsSync(abs) ? fs.readFileSync(abs) : null);
      }
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        activeTxSnapshots.set(abs, null);
        return;
      }
      throw err;
    }
  }
  function rollbackSnapshots(snaps: Map<string, Buffer | null>): string {
    const failed: string[] = [];
    for (const [abs, prev] of snaps) {
      try {
        if (prev === null) {
          if (fs.existsSync(abs)) fs.unlinkSync(abs);
        } else {
          fs.writeFileSync(abs, prev);
        }
      } catch (e: any) {
        failed.push(`${path.relative(cwd, abs)} (${e?.message || String(e)})`);
      }
    }
    if (failed.length > 0) {
      return `[tx rollback FAILED for ${failed.length}/${snaps.size} file(s): ${failed.join("; ")}]`;
    }
    return `[tx rolled back ${snaps.size} file(s)]`;
  }

  function readFileOrSuggest(relPath: string, abs: string): string {
    if (!fs.existsSync(abs)) {
      throw new Error(suggestMissingFile(cwd, relPath, abs));
    }
    return fs.readFileSync(abs, "utf8");
  }

  const helpers = {
    cwd,
    state: cwdState,
    inputs,
    fs: safeFs,
    path,
    Bun,
    require: userRequire,
    __codemodeImport(specifier: unknown, options?: unknown) {
      if (specifier === "fs" || specifier === "node:fs") return Promise.resolve(safeFsModule);
      if (specifier === "fs/promises" || specifier === "node:fs/promises") return Promise.resolve(safeFsPromisesModule);
      if (
        typeof specifier === "string" &&
        specifier.length > 0 &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("data:")
      ) {
        try {
          const resolved = Bun.resolveSync(specifier, cwd);
          return options !== undefined ? import(resolved, options as any) : import(resolved);
        } catch {
          if (specifier.startsWith("./") || specifier.startsWith("../")) {
            const abs = path.resolve(cwd, specifier);
            return options !== undefined ? import(abs, options as any) : import(abs);
          }
        }
      }
      return options !== undefined ? import(specifier as string, options as any) : import(specifier as string);
    },
    fetch: safeFetch,
    read(
      relPath: string,
      startOrOpts?: number | { start?: number; end?: number; around?: number; radius?: number; noTests?: boolean },
      endLine?: number
    ): string {
      const abs = resolveSafe(relPath);
      if (!fs.existsSync(abs)) {
        throw new Error(suggestMissingFile(cwd, relPath, abs));
      }
      if (fs.statSync(abs).isDirectory()) {
        const entries = fs
          .readdirSync(abs, { withFileTypes: true })
          .map((d) => (d.isDirectory() ? d.name + "/" : d.name))
          .sort();
        const shown = entries.slice(0, 200);
        const extra = entries.length > 200 ? `\n... (+${entries.length - 200} more)` : "";
        return `Directory ${relPath} (${entries.length} entries):\n${shown.join("\n")}${extra}`;
      }
      let content = fs.readFileSync(abs, "utf8");
      let start: number | undefined;
      let end: number | undefined;
      let noTests = false;
      if (typeof startOrOpts === "object" && startOrOpts !== null) {
        if (typeof startOrOpts.around === "number") {
          const rad = Math.max(1, startOrOpts.radius ?? 30);
          start = Math.max(1, startOrOpts.around - rad);
          end = startOrOpts.around + rad;
        } else {
          start = startOrOpts.start;
          end = startOrOpts.end;
        }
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
    readMany(relPaths: string[], opts?: { noTests?: boolean; maxLines?: number }): string {
      return relPaths
        .map((p) => {
          let c = readFileOrSuggest(p, resolveSafe(p));
          if (opts?.noTests) c = stripTestsFromSource(p, c);
          if (opts?.maxLines && opts.maxLines > 0) {
            const ls = c.split("\n");
            if (ls.length > opts.maxLines) {
              c = ls.slice(0, opts.maxLines).join("\n") + `\n// [... ${ls.length - opts.maxLines} more lines ...]`;
            }
          }
          return `=== ${p} ===\n${c}`;
        })
        .join("\n");
    },
    skeleton(
      relPathOrPaths: string | string[],
      opts?: { noTests?: boolean; maxStructLines?: number }
    ): string {
      const list = Array.isArray(relPathOrPaths) ? relPathOrPaths : [relPathOrPaths];
      return list
        .map((p) => {
          const content = readFileOrSuggest(p, resolveSafe(p));
          return buildSkeleton(p, content, opts);
        })
        .join("\n\n");
    },
    outline(relPath: string): string {
      const content = readFileOrSuggest(relPath, resolveSafe(relPath));
      const items = parseOutline(relPath, content);
      const totalLines = content.split("\n").length;
      if (items.length === 0) return `${relPath} (${totalLines} lines, no top-level symbols detected)`;
      const rows = items.map(
        (it) => `${it.indent ? "  " : ""}L${it.start}-L${it.end}${it.isTest ? " [test]" : ""} ${it.sig}`
      );
      return `${relPath} (${totalLines} lines, ${items.length} symbols):\n${rows.join("\n")}`;
    },
    readSymbol(relPath: string, nameOrNames: string | string[]): string {
      const content = readFileOrSuggest(relPath, resolveSafe(relPath));
      const lines = content.split("\n");
      const preItems = parseOutline(relPath, content);
      const names = Array.isArray(nameOrNames) ? nameOrNames : [nameOrNames];
      const blocks: string[] = [];
      for (const name of names) {
        const { items, matches, defaultSep, isQualified } = resolveSymbolItems(relPath, content, name, true, preItems);
        if (matches.length === 0) {
          throw new Error(formatSymbolNotFound("readSymbol", relPath, name, items, defaultSep, isQualified));
        }
        for (const it of matches.slice(0, 4)) {
          const body = lines
            .slice(it.start - 1, it.end)
            .map((l, idx) => `${it.start + idx}: ${l}`)
            .join("\n");
          const label = it.owner ? `${it.owner}${defaultSep}${it.name}` : it.name;
          blocks.push(`=== ${relPath}:${it.start}-${it.end} (${label}) ===\n${body}`);
        }
      }
      return blocks.join("\n\n");
    },
    editSymbol(relPath: string, name: string, replacement: string): string {
      const abs = resolveSafe(relPath);
      const src = readFileOrSuggest(relPath, abs);
      const { items, matches, defaultSep, isQualified } = resolveSymbolItems(relPath, src, name, false);
      if (matches.length === 0) {
        return recordOrThrowTxError(formatSymbolNotFound("editSymbol", relPath, name, items, defaultSep, isQualified));
      }
      if (matches.length > 1) {
        const list = matches
          .slice(0, 8)
          .map((it) => `  L${it.start}-L${it.end} ${it.owner ? `${it.owner}${defaultSep}${it.name}` : it.name}`)
          .join("\n");
        return recordOrThrowTxError(
          `editSymbol(${relPath}, ${JSON.stringify(name)}): matched ${matches.length} symbols; qualify with Owner${defaultSep}name or use splice():\n${list}`
        );
      }
      const sym = matches[0];
      const hadTrailingNl = src.endsWith("\n");
      const lines = (hadTrailingNl ? src.slice(0, -1) : src).split("\n");
      const repText = typeof replacement === "string" ? replacement : String(replacement);
      const repClean = repText.endsWith("\n") ? repText.slice(0, -1) : repText;
      let repLines = repText === "" ? [] : repClean.split("\n");
      // Auto-indent unindented replacement to match nested symbol's indentation (e.g., impl/class method)
      const origIndent = ((lines[sym.start - 1] || "").match(/^[\t ]*/) || [""])[0];
      const firstNonEmptyRep = repLines.find((l) => l.trim().length > 0);
      if (origIndent && firstNonEmptyRep && !/^[\t ]/.test(firstNonEmptyRep)) {
        repLines = repLines.map((l) => (l.trim().length === 0 ? "" : origIndent + l));
      }
      snapshotBeforeMutate(abs);
      lines.splice(sym.start - 1, sym.end - sym.start + 1, ...repLines);
      const next = lines.join("\n") + (hadTrailingNl ? "\n" : "");
      fs.writeFileSync(abs, next, "utf8");
      changed.add(path.relative(cwd, abs));
      const label = sym.owner ? `${sym.owner}${defaultSep}${sym.name}` : sym.name;
      return `edited ${relPath} (symbol ${label} L${sym.start}-L${sym.end} -> ${repLines.length} line(s))`;
    },
    write(relPath: string, content: string | Uint8Array): string {
      const abs = resolveSafe(relPath);
      snapshotBeforeMutate(abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const data = typeof content === "string" || ArrayBuffer.isView(content) ? content : String(content);
      if (typeof data === "string") {
        fs.writeFileSync(abs, data, "utf8");
      } else {
        fs.writeFileSync(abs, data as NodeJS.ArrayBufferView);
      }
      changed.add(path.relative(cwd, abs));
      const sizeLabel = typeof data === "string" ? `${data.length} chars` : `${data.byteLength} bytes`;
      return `wrote ${relPath} (${sizeLabel})`;
    },
    edit(
      relPath: string,
      target: string | RegExp,
      replacement: string | ((...args: any[]) => string),
      opts?: { all?: boolean; near?: number | string }
    ): string {
      const abs = resolveSafe(relPath);
      const src = readFileOrSuggest(relPath, abs);
      if (target instanceof RegExp) {
        const flags = opts?.all && !target.flags.includes("g") ? target.flags + "g" : target.flags;
        const re = new RegExp(target.source, flags);
        const matches = [...src.matchAll(new RegExp(target.source, flags.includes("g") ? flags : flags + "g"))];
        if (matches.length === 0) return recordOrThrowTxError(`edit(${relPath}): regex ${target} matched 0 times`);
        if (matches.length > 1 && !re.global && !opts?.all) {
          return recordOrThrowTxError(`edit(${relPath}): regex ${target} matched ${matches.length} times; use /g or { all: true }`);
        }
        snapshotBeforeMutate(abs);
        const next = src.replace(re, replacement as any);
        fs.writeFileSync(abs, next, "utf8");
        changed.add(path.relative(cwd, abs));
        return `edited ${relPath} (${re.global ? matches.length : 1} replacement(s))`;
      }
      const targetStr = typeof target === "string" ? target : String(target);
      const parts = src.split(targetStr);
      const count = parts.length - 1;
      const repRaw = typeof replacement === "function" ? replacement(targetStr) : replacement;
      const repStr = typeof repRaw === "string" ? repRaw : String(repRaw);

      const pickByNear = (
        lineNos: number[]
      ): { chosenIdx: number; label: string } | { error: string } => {
        const near = opts?.near;
        if (typeof near === "number") {
          const ranked = lineNos
            .map((ln, idx) => ({ idx, ln, dist: Math.abs(ln - near) }))
            .filter((x) => x.dist <= 60)
            .sort((a, b) => a.dist - b.dist);
          if (ranked.length === 1 || (ranked.length >= 2 && ranked[0].dist < ranked[1].dist)) {
            return { chosenIdx: ranked[0].idx, label: `L${ranked[0].ln} near L${near}` };
          }
          return {
            error: `edit(${relPath}): near L${near} could not uniquely disambiguate matches at lines ${lineNos.slice(0, 8).map((n) => `L${n}`).join(", ")}`,
          };
        }
        if (typeof near === "string") {
          const { items, matches, defaultSep, isQualified } = resolveSymbolItems(relPath, src, near, false);
          if (matches.length === 0) {
            return { error: formatSymbolNotFound("edit.near", relPath, near, items, defaultSep, isQualified) };
          }
          if (matches.length > 1) {
            const list = matches.slice(0, 6).map((it) => `L${it.start}-L${it.end} ${it.owner ? `${it.owner}${defaultSep}${it.name}` : it.name}`).join(", ");
            return { error: `edit(${relPath}): near symbol ${JSON.stringify(near)} is ambiguous (${list})` };
          }
          const sym = matches[0];
          const inSym = lineNos
            .map((ln, idx) => ({ idx, ln }))
            .filter((x) => x.ln >= sym.start && x.ln <= sym.end);
          if (inSym.length === 1) {
            return { chosenIdx: inSym[0].idx, label: `L${inSym[0].ln} in ${sym.name}` };
          }
          return {
            error: `edit(${relPath}): target matched ${inSym.length} time(s) inside ${sym.name} (L${sym.start}-L${sym.end}); total matches in file: ${lineNos.length}`,
          };
        }
        return { error: "" };
      };

      if (count === 0) {
        // Transparent CRLF fallback when file uses \r\n and target uses \n
        if (src.includes("\r\n") && !targetStr.includes("\r\n") && targetStr.includes("\n")) {
          const crlfTarget = targetStr.replace(/\n/g, "\r\n");
          const crlfParts = src.split(crlfTarget);
          const crlfCount = crlfParts.length - 1;
          if (crlfCount === 1 || (crlfCount > 1 && opts?.all)) {
            const crlfRep = repStr.replace(/\r?\n/g, "\r\n");
            snapshotBeforeMutate(abs);
            const next = opts?.all ? crlfParts.join(crlfRep) : crlfParts[0] + crlfRep + crlfParts.slice(1).join(crlfTarget);
            fs.writeFileSync(abs, next, "utf8");
            changed.add(path.relative(cwd, abs));
            return `edited ${relPath} (${opts?.all ? crlfCount : 1} replacement(s), CRLF)`;
          }
        }
        // Safe unique whitespace/indentation-only auto-reindent fallback
        const srcLines = src.split("\n");
        const targetLines = targetStr.split("\n");
        const trimmedTarget = targetLines.map((l) => l.trim());
        const firstNonEmpty = trimmedTarget.findIndex((l) => l.length > 0);
        if (firstNonEmpty !== -1) {
          const trimHits: number[] = [];
          for (let i = 0; i <= srcLines.length - trimmedTarget.length; i++) {
            let ok = true;
            for (let j = 0; j < trimmedTarget.length; j++) {
              if (srcLines[i + j].trim() !== trimmedTarget[j]) {
                ok = false;
                break;
              }
            }
            if (ok) trimHits.push(i);
          }
          let chosenStartIdx = trimHits.length === 1 ? trimHits[0] : -1;
          let nearTag = "";
          if (trimHits.length > 1 && opts?.near !== undefined) {
            const picked = pickByNear(trimHits.map((idx) => idx + 1));
            if ("error" in picked) return recordOrThrowTxError(picked.error);
            chosenStartIdx = trimHits[picked.chosenIdx];
            nearTag = `, ${picked.label}`;
          }
          if (chosenStartIdx !== -1) {
            const tIndent = (targetLines[firstNonEmpty].match(/^[\t ]*/) || [""])[0];
            const sIndent = (srcLines[chosenStartIdx + firstNonEmpty].match(/^[\t ]*/) || [""])[0];
            const reindented =
              repStr === ""
                ? []
                : repStr.split("\n").map((line) => {
                    if (line.trim().length === 0) return "";
                    if (tIndent && line.startsWith(tIndent)) return sIndent + line.slice(tIndent.length);
                    if (!tIndent && sIndent) return sIndent + line;
                    return line;
                  });
            snapshotBeforeMutate(abs);
            srcLines.splice(chosenStartIdx, targetLines.length, ...reindented);
            fs.writeFileSync(abs, srcLines.join("\n"), "utf8");
            changed.add(path.relative(cwd, abs));
            return `edited ${relPath} (1 replacement, auto-reindented L${chosenStartIdx + 1}-L${chosenStartIdx + targetLines.length}${nearTag})`;
          }
          if (trimHits.length > 1) {
            const loc = trimHits.slice(0, 5).map((idx) => `  L${idx + 1}: ${srcLines[idx].trim()}`).join("\n");
            return recordOrThrowTxError(`edit(${relPath}): whitespace-normalized target matched ${trimHits.length} times (pass { near: lineOrSymbol } or narrow target):\n${loc}`);
          }
        }
        return recordOrThrowTxError(diagnoseMissingTarget(relPath, src, targetStr));
      }
      if (count > 1 && !opts?.all) {
        const lines = src.split("\n");
        const offsets: number[] = [];
        const lineNos: number[] = [];
        let idx = 0;
        let scanPos = 0;
        let curLine = 1;
        while ((idx = src.indexOf(targetStr, idx)) !== -1) {
          for (let pos = scanPos; pos < idx; pos++) {
            if (src.charCodeAt(pos) === 10) curLine++;
          }
          scanPos = idx;
          offsets.push(idx);
          lineNos.push(curLine);
          idx += Math.max(1, targetStr.length);
        }
        if (opts?.near !== undefined) {
          const picked = pickByNear(lineNos);
          if ("error" in picked) return recordOrThrowTxError(picked.error);
          const off = offsets[picked.chosenIdx];
          snapshotBeforeMutate(abs);
          const next = src.slice(0, off) + repStr + src.slice(off + targetStr.length);
          fs.writeFileSync(abs, next, "utf8");
          changed.add(path.relative(cwd, abs));
          return `edited ${relPath} (1 replacement, ${picked.label})`;
        }
        const hits = lineNos.slice(0, 5).map((ln) => `  L${ln}: ${(lines[ln - 1] || "").trim()}`);
        return recordOrThrowTxError(
          `edit(${relPath}): target matched ${count} times; pass { all: true }, { near: lineOrSymbol }, or narrow target:\n${hits.join("\n")}`
        );
      }
      snapshotBeforeMutate(abs);
      // Avoid String.replace dollar-pattern expansion so literal replacement text is never corrupted
      const next = opts?.all ? parts.join(repStr) : parts[0] + repStr + parts.slice(1).join(targetStr);
      fs.writeFileSync(abs, next, "utf8");
      changed.add(path.relative(cwd, abs));
      return `edited ${relPath} (${opts?.all ? count : 1} replacement(s))`;
    },
    splice(
      relPath: string,
      startLine: number,
      endLine: number,
      replacement: string,
      expect?: string | RegExp
    ): string {
      const abs = resolveSafe(relPath);
      const src = readFileOrSuggest(relPath, abs);
      const hadTrailingNl = src.endsWith("\n");
      const lines = (hadTrailingNl ? src.slice(0, -1) : src).split("\n");
      if (startLine < 1 || startLine > lines.length + 1) {
        return recordOrThrowTxError(`splice(${relPath}): startLine ${startLine} out of range (1..${lines.length + 1})`);
      }
      const effEnd = hadTrailingNl && endLine === lines.length + 1 ? lines.length : endLine;
      if (effEnd < 0 || effEnd > lines.length) {
        return recordOrThrowTxError(`splice(${relPath}): endLine ${endLine} out of range (0..${lines.length})`);
      }
      const delCount = effEnd >= startLine ? effEnd - startLine + 1 : 0;
      const sliceText = delCount > 0 ? lines.slice(startLine - 1, effEnd).join("\n") : "";
      if (expect !== undefined) {
        const ok = expect instanceof RegExp ? expect.test(sliceText) : sliceText.includes(expect);
        if (!ok) {
          const preview = lines
            .slice(Math.max(0, startLine - 2), Math.min(lines.length, Math.max(endLine, startLine) + 1))
            .map((l, idx) => `  L${Math.max(1, startLine - 1) + idx}: ${l}`)
            .join("\n");
          return recordOrThrowTxError(`splice(${relPath}, L${startLine}-L${endLine}): expect ${expect} did not match slice:\n${preview}`);
        }
      }
      const repText = typeof replacement === "string" ? replacement : String(replacement);
      const repClean = repText.endsWith("\n") ? repText.slice(0, -1) : repText;
      const repLines = repText === "" ? [] : repClean.split("\n");
      snapshotBeforeMutate(abs);
      lines.splice(startLine - 1, delCount, ...repLines);
      const next = lines.join("\n") + (hadTrailingNl ? "\n" : "");
      fs.writeFileSync(abs, next, "utf8");
      changed.add(path.relative(cwd, abs));
      return `spliced ${relPath} (L${startLine}-L${endLine} -> ${repLines.length} line(s))`;
    },
    async tx<T>(fn: () => T | Promise<T>, opts?: { collectErrors?: boolean }): Promise<T> {
      if (activeTxSnapshots) throw new Error("Nested tx() is not supported.");
      const snaps = new Map<string, Buffer | null>();
      const changedBefore = new Set(changed);
      activeTxSnapshots = snaps;
      activeTxCollect = Boolean(opts?.collectErrors);
      activeTxErrors = [];
      try {
        const res = await fn();
        if (activeTxErrors.length > 0) {
          throw new Error(formatCollectedTxErrors(activeTxErrors));
        }
        return res;
      } catch (err: any) {
        if (err instanceof ScriptExitSignal && err.code === 0 && activeTxErrors.length === 0) {
          throw err;
        }
        const rollbackNote = rollbackSnapshots(snaps);
        changed.clear();
        for (const c of changedBefore) changed.add(c);
        const msg =
          err instanceof ScriptExitSignal
            ? `Script called process.exit(${err.code})`
            : err?.message || String(err);
        const combinedMsg =
          activeTxErrors.length > 0 && !msg.startsWith("tx() collected ")
            ? `${formatCollectedTxErrors(activeTxErrors)}\n\nThen threw: ${msg}`
            : msg;
        throw new Error(`${combinedMsg}\n${rollbackNote}`);
      } finally {
        activeTxSnapshots = null;
        activeTxCollect = false;
        activeTxErrors = [];
      }
    },
    applyEdits(
      ops: Array<{
        path: string;
        target?: string | RegExp;
        replace: string;
        all?: boolean;
        near?: number | string;
        symbol?: string;
        start?: number;
        end?: number;
        expect?: string | RegExp;
      }>
    ): string {
      if (!Array.isArray(ops) || ops.length === 0) {
        throw new Error("applyEdits(ops): expected a non-empty array of edit operations");
      }
      const runBatch = () => {
        const receipts: string[] = [];
        for (const op of ops) {
          if (op.symbol !== undefined) {
            receipts.push(helpers.editSymbol(op.path, op.symbol, op.replace));
          } else if (op.start !== undefined && op.end !== undefined) {
            receipts.push(helpers.splice(op.path, op.start, op.end, op.replace, op.expect));
          } else if (op.target !== undefined) {
            receipts.push(helpers.edit(op.path, op.target, op.replace, { all: op.all, near: op.near }));
          } else {
            recordOrThrowTxError(`applyEdits(${op.path}): op must specify target, symbol, or start+end`);
          }
        }
        return `Applied ${receipts.length} edit(s):\n- ${receipts.join("\n- ")}`;
      };
      if (activeTxSnapshots) {
        // Inside tx(..., { collectErrors: true }), collect all batch errors into the outer tx directly.
        if (activeTxCollect) {
          return runBatch();
        }
        // Inside default fail-fast tx(), keep applyEdits atomic even if caught by try/catch:
        // snapshot files locally (while preserving pre-tx snapshots in outer tx) and roll back this batch on error.
        const outerSnaps = activeTxSnapshots;
        const batchSnaps = new Map<string, Buffer | null>();
        const changedBeforeBatch = new Set(changed);
        const prevCollect = activeTxCollect;
        const prevErrors = activeTxErrors;
        activeTxSnapshots = batchSnaps;
        activeTxCollect = true;
        activeTxErrors = [];
        try {
          const res = runBatch();
          if (activeTxErrors.length > 0) {
            throw new Error(formatCollectedTxErrors(activeTxErrors));
          }
          for (const [abs, prev] of batchSnaps) {
            if (!outerSnaps.has(abs)) outerSnaps.set(abs, prev);
          }
          return res;
        } catch (err: any) {
          const rollbackNote = rollbackSnapshots(batchSnaps);
          changed.clear();
          for (const c of changedBeforeBatch) changed.add(c);
          const msg = err?.message || String(err);
          const combinedMsg =
            activeTxErrors.length > 0 && !msg.startsWith("tx() collected ")
              ? `${formatCollectedTxErrors(activeTxErrors)}\n\nThen threw: ${msg}`
              : msg;
          throw new Error(`${combinedMsg}\n${rollbackNote}`);
        } finally {
          activeTxSnapshots = outerSnaps;
          activeTxCollect = prevCollect;
          activeTxErrors = prevErrors;
        }
      }
      const snaps = new Map<string, Buffer | null>();
      const changedBefore = new Set(changed);
      activeTxSnapshots = snaps;
      activeTxCollect = true;
      activeTxErrors = [];
      try {
        const res = runBatch();
        if (activeTxErrors.length > 0) {
          throw new Error(formatCollectedTxErrors(activeTxErrors));
        }
        return res;
      } catch (err: any) {
        const rollbackNote = rollbackSnapshots(snaps);
        changed.clear();
        for (const c of changedBefore) changed.add(c);
        const msg = err?.message || String(err);
        const combinedMsg =
          activeTxErrors.length > 0 && !msg.startsWith("tx() collected ")
            ? `${formatCollectedTxErrors(activeTxErrors)}\n\nThen threw: ${msg}`
            : msg;
        throw new Error(`${combinedMsg}\n${rollbackNote}`);
      } finally {
        activeTxSnapshots = null;
        activeTxCollect = false;
        activeTxErrors = [];
      }
    },
    glob(pattern: string): string[] {
      const g = new Bun.Glob(pattern);
      const isSpecialPath =
        pattern.startsWith(".") ||
        pattern.startsWith("/") ||
        pattern.includes("/.");
      const runBunGlob = () => {
        const out: string[] = [];
        for (const f of g.scanSync({ cwd, onlyFiles: true })) {
          if (
            (!pattern.startsWith(".git/") && f.startsWith(".git/")) ||
            (!pattern.startsWith("node_modules/") && f.startsWith("node_modules/")) ||
            (!pattern.startsWith(".agents/") && f.startsWith(".agents/"))
          ) {
            continue;
          }
          out.push(f);
        }
        return out.sort();
      };
      if (isSpecialPath) return runBunGlob();
      // Fast path: rg --files without positive --glob strictly honors .gitignore and skips 20GB+ target/ trees
      const r = spawnSync("rg", ["--files", "--glob", "!.git/*", "--glob", "!.agents/*"], {
        cwd,
        encoding: "utf8",
        timeout: Math.min(15_000, remainingMs()),
        killSignal: "SIGKILL",
        maxBuffer: 20 * 1024 * 1024,
      });
      if (!r.error && (r.status === 0 || r.status === 1)) {
        const lines = (r.stdout || "").split("\n").filter(Boolean);
        const matched = lines.filter((f) => g.match(f)).sort();
        // If user explicitly targeted an existing gitignored dir (e.g. "dist/**/*.js" or "{src,dist}/*"),
        // fall back to Bun.Glob when any targeted top-level dir exists on disk but had 0 rg matches.
        const firstSeg = pattern.split("/")[0];
        let explicitDirs: string[] = [];
        if (firstSeg) {
          const braceMatch = firstSeg.match(/^\{([^{}]+)\}$/);
          if (braceMatch) {
            explicitDirs = braceMatch[1].split(",").map((s) => s.trim()).filter((s) => s && !/[*?[\]]/.test(s));
          } else if (!/[*?[\]{}]/.test(firstSeg)) {
            explicitDirs = [firstSeg];
          }
        }
        if (explicitDirs.length > 0) {
          for (const d of explicitDirs) {
            const prefix = d + "/";
            const hasRgHit = matched.some((f) => f === d || f.startsWith(prefix));
            if (!hasRgHit && fs.existsSync(path.join(cwd, d))) {
              return runBunGlob();
            }
          }
        }
        return matched;
      }
      return runBunGlob();
    },
    grep(
      pattern: string | RegExp,
      relPath?: string | { context?: number; filesOnly?: boolean; maxMatches?: number },
      opts?: { context?: number; filesOnly?: boolean; maxMatches?: number }
    ): any {
      let targetPath: string | undefined;
      let gOpts: { context?: number; filesOnly?: boolean; maxMatches?: number } | undefined = opts;
      if (typeof relPath === "object" && relPath !== null) {
        gOpts = relPath;
      } else {
        targetPath = relPath;
      }
      guardScriptDeadline();
      const isRe = pattern instanceof RegExp;
      const pat = isRe ? pattern.source : String(pattern);
      const timeout = Math.min(30_000, remainingMs());

      if (gOpts?.filesOnly) {
        const baseArgs = ["-l"];
        if (isRe && pattern.ignoreCase) baseArgs.push("-i");
        const runRg = (extra: string[]) => {
          const args = [...baseArgs, ...extra, "--", pat];
          if (targetPath) args.push(targetPath);
          return spawnSync("rg", args, { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 10 * 1024 * 1024 });
        };
        let r = runRg([]);
        if (r.error && !((r.error as any).code === "ENOBUFS" && gOpts?.maxMatches && r.stdout)) {
          throw new Error(`grep(): rg failed: ${r.error.message}`);
        }
        if (r.status === 2 && !isRe && /regex parse error/i.test(r.stderr || "")) r = runRg(["-F"]);
        const files = (r.stdout || "").split("\n").filter(Boolean).sort();
        return gOpts.maxMatches ? files.slice(0, gOpts.maxMatches) : files;
      }

      const ctx = Math.max(0, Math.min(10, gOpts?.context ?? 0));
      const baseArgs = ["--json", "--no-heading", "-n"];
      if (isRe && pattern.ignoreCase) baseArgs.push("-i");
      if (ctx > 0) baseArgs.push("-C", String(ctx));
      const runRg = (extra: string[]) => {
        const args = [...baseArgs, ...extra, "--", pat];
        if (targetPath) args.push(targetPath);
        return spawnSync("rg", args, { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 10 * 1024 * 1024 });
      };
      let r = runRg([]);
      if (r.error && !((r.error as any).code === "ENOBUFS" && gOpts?.maxMatches && r.stdout)) {
        throw new Error(`grep(): rg failed: ${r.error.message}`);
      }
      if (r.status === 2 && !isRe && /regex parse error/i.test(r.stderr || "")) {
        r = runRg(["-F"]);
      }
      const hits: GrepHit[] = [];
      const maxMatches = gOpts?.maxMatches;
      let curFile: string | null = null;
      const fileLines = new Map<number, string>();
      let fileHits: GrepHit[] = [];
      let limitFile: string | null = null;
      let limitEndLine = 0;

      const flushFile = () => {
        if (ctx > 0 && fileHits.length > 0) {
          for (const h of fileHits) {
            const before: string[] = [];
            for (let l = h.line - ctx; l < h.line; l++) {
              const t = fileLines.get(l);
              if (t !== undefined) before.push(t);
            }
            const after: string[] = [];
            for (let l = h.line + 1; l <= h.line + ctx; l++) {
              const t = fileLines.get(l);
              if (t !== undefined) after.push(t);
            }
            h.before = before;
            h.after = after;
          }
        }
        fileLines.clear();
        fileHits = [];
      };

      for (const line of (r.stdout || "").split("\n")) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.type === "end") {
            flushFile();
            curFile = null;
            if (limitFile !== null) break;
            continue;
          }
          if (ev.type !== "context" && ev.type !== "match") continue;
          const file = ev.data?.path?.text;
          const ln = ev.data?.line_number;
          const rawTxt = ev.data?.lines?.text;
          if (typeof file !== "string" || typeof ln !== "number" || typeof rawTxt !== "string") continue;
          const txt = rawTxt.replace(/\r?\n$/, "");

          if (limitFile !== null) {
            if (file !== limitFile || ln > limitEndLine) break;
            fileLines.set(ln, txt);
            continue;
          }

          if (curFile !== null && file !== curFile) {
            flushFile();
          }
          curFile = file;
          if (ctx > 0) fileLines.set(ln, txt);

          if (ev.type === "match") {
            const hit: GrepHit = { file, line: ln, text: txt };
            hits.push(hit);
            if (ctx > 0) fileHits.push(hit);
            if (maxMatches && hits.length >= maxMatches) {
              if (ctx > 0) {
                limitFile = file;
                limitEndLine = ln + ctx;
              } else {
                break;
              }
            }
          }
        } catch {}
      }
      flushFile();
      return hits;
    },
    sh(command: string, opts?: { maxChars?: number; timeoutMs?: number; stdin?: string | Uint8Array | { toString(): string }; env?: Record<string, string> }) {
      guardPendingTxErrors();
      guardScriptDeadline();
      const maxC = opts?.maxChars;
      const effTimeout = Math.min(opts?.timeoutMs ?? DEFAULT_SH_TIMEOUT_MS, remainingMs());
      const rawStdin = opts?.stdin;
      const inputVal =
        rawStdin === undefined || rawStdin === null
          ? undefined
          : typeof rawStdin === "string" || ArrayBuffer.isView(rawStdin)
            ? (rawStdin as string | NodeJS.ArrayBufferView)
            : String(rawStdin);
      const isPosix = process.platform !== "win32";
      const r = spawnSync("sh", ["-c", command], {
        cwd,
        encoding: "utf8",
        timeout: effTimeout,
        killSignal: "SIGKILL",
        detached: isPosix,
        maxBuffer: 20 * 1024 * 1024,
        input: inputVal,
        env: opts?.env ? { ...process.env, ...opts.env } : undefined,
      });
      const timedOut = r.error && (r.error as any).code === "ETIMEDOUT";
      if (timedOut && isPosix && typeof r.pid === "number" && r.pid > 0) {
        try {
          process.kill(-r.pid, "SIGKILL");
        } catch {}
      }
      const errOut = (r.stderr || "") + (timedOut ? `\n[sh timed out after ${effTimeout}ms; use run_command or bg()/bgRead() for long builds]` : "");
      return buildShResult(timedOut ? 124 : (r.status ?? 1), r.stdout || "", errOut, maxC, cwdState);
    },
    async shAsync(command: string, opts?: { maxChars?: number; timeoutMs?: number; stdin?: string | Uint8Array | { toString(): string }; env?: Record<string, string> }) {
      guardPendingTxErrors();
      guardScriptDeadline();
      const maxC = opts?.maxChars;
      const effTimeout = Math.min(opts?.timeoutMs ?? DEFAULT_SH_TIMEOUT_MS, remainingMs());
      const rawStdin = opts?.stdin;
      const stdinVal =
        rawStdin === undefined || rawStdin === null
          ? undefined
          : rawStdin instanceof Uint8Array
            ? rawStdin
            : ArrayBuffer.isView(rawStdin)
              ? new Uint8Array(rawStdin.buffer, rawStdin.byteOffset, rawStdin.byteLength)
              : new TextEncoder().encode(typeof rawStdin === "string" ? rawStdin : String(rawStdin));
      const isPosix = process.platform !== "win32";
      const proc = Bun.spawn(["sh", "-c", command], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        stdin: stdinVal,
        env: opts?.env ? { ...process.env, ...opts.env } : undefined,
        detached: isPosix,
      });
      const ac = new AbortController();
      let timedOut = false;
      const killProc = () => {
        timedOut = true;
        ac.abort();
        if (isPosix && typeof proc.pid === "number" && proc.pid > 0) {
          try {
            process.kill(-proc.pid, "SIGKILL");
          } catch {}
        }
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
      guardPendingTxErrors();
      evictOldBgJobs(host.bgJobs);
      const id = host.nextBgId();
      const isPosix = process.platform !== "win32";
      const proc = Bun.spawn(["sh", "-c", command], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
        ...(isPosix ? { detached: true } : {}),
      } as Parameters<typeof Bun.spawn>[1]);
      const job: BgJob = {
        id,
        pid: proc.pid,
        proc,
        detached: isPosix,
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
    async bgRead(idOrJob: string | { id: string }, opts?: { waitMs?: number; maxChars?: number }) {
      const id =
        typeof idOrJob === "string"
          ? idOrJob
          : idOrJob && typeof idOrJob === "object" && typeof idOrJob.id === "string"
            ? idOrJob.id
            : String(idOrJob);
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
      const out = headTail(delta, maxC, 0.3, true, cwdState);
      const res: any = {
        id: job.id,
        running: job.running,
        code: job.code,
        output: out,
        totalBytes: job.totalBytes,
      };
      Object.defineProperties(res, {
        toString: { value: () => out, enumerable: false },
        valueOf: { value: () => out, enumerable: false },
        [Symbol.toPrimitive]: { value: () => out, enumerable: false },
      });
      return res;
    },
    bgKill(idOrJob: string | { id: string }): { id: string; killed: boolean } {
      const id =
        typeof idOrJob === "string"
          ? idOrJob
          : idOrJob && typeof idOrJob === "object" && typeof idOrJob.id === "string"
            ? idOrJob.id
            : String(idOrJob);
      const job = host.bgJobs.get(id);
      if (!job) return { id, killed: false };
      if (job.running) {
        let killedGroup = false;
        if (job.detached && process.platform !== "win32" && job.pid > 0) {
          try {
            process.kill(-job.pid, "SIGKILL");
            killedGroup = true;
          } catch {}
        }
        if (!killedGroup) {
          try {
            job.proc.kill("SIGKILL");
          } catch {
            try {
              job.proc.kill();
            } catch {}
          }
        }
      }
      return { id, killed: true };
    },
    async mapAsync<T, R>(
      items: T[],
      fn: (item: T, index: number) => Promise<R> | R,
      concurrency = 8
    ): Promise<R[]> {
      const limit = Math.max(1, Math.min(64, Math.floor(concurrency)));
      const out = new Array<R>(items.length);
      let cursor = 0;
      const worker = async () => {
        while (true) {
          const i = cursor++;
          if (i >= items.length) break;
          out[i] = await fn(items[i], i);
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
      return out;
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
        log: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x, cwdState)).join(" ")),
        info: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x, cwdState)).join(" ")),
        debug: (...a: unknown[]) => logs.push(a.map((x) => compactFormat(x, cwdState)).join(" ")),
        dir: (v: unknown) => logs.push(compactFormat(v, cwdState)),
        error: (...a: unknown[]) => logs.push("[err] " + a.map((x) => compactFormat(x, cwdState)).join(" ")),
        warn: (...a: unknown[]) => logs.push("[warn] " + a.map((x) => compactFormat(x, cwdState)).join(" ")),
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
    JSON: safeJSON,
    process: new Proxy(process, {
      get(target, prop) {
        if (prop === "exit") {
          return (code?: number | string | null) => {
            const n = code === undefined || code === null ? 0 : Number(code);
            throw new ScriptExitSignal(Number.isFinite(n) ? n : 1);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    }),
  };

  const keys = Object.keys(helpers);
  const vals = Object.values(helpers);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;
  let stdoutLineBuf = "";
  let stderrLineBuf = "";
  const makeStreamCapture = (isErrStream: boolean) => {
    return (chunk: any, encodingOrCb?: any, cb?: any): boolean => {
      const encoding = typeof encodingOrCb === "string" ? (encodingOrCb as BufferEncoding) : "utf8";
      const callback = typeof encodingOrCb === "function" ? encodingOrCb : typeof cb === "function" ? cb : undefined;
      const text =
        typeof chunk === "string"
          ? chunk
          : Buffer.isBuffer(chunk)
            ? chunk.toString(encoding)
            : ArrayBuffer.isView(chunk)
              ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(encoding)
              : String(chunk);
      if (isErrStream) {
        stderrLineBuf += text;
        const parts = stderrLineBuf.split("\n");
        stderrLineBuf = parts.pop() ?? "";
        for (const p of parts) logs.push("[stderr] " + p);
      } else {
        stdoutLineBuf += text;
        const parts = stdoutLineBuf.split("\n");
        stdoutLineBuf = parts.pop() ?? "";
        for (const p of parts) logs.push(p);
      }
      if (callback) callback();
      return true;
    };
  };
  const flushStreamBufs = () => {
    if (stdoutLineBuf) {
      logs.push(stdoutLineBuf);
      stdoutLineBuf = "";
    }
    if (stderrLineBuf) {
      logs.push("[stderr] " + stderrLineBuf);
      stderrLineBuf = "";
    }
  };
  try {
    (process.stdout as any).write = makeStreamCapture(false);
    (process.stderr as any).write = makeStreamCapture(true);
    process.chdir(cwd);
    let fn: (...args: unknown[]) => Promise<unknown>;
    const execCode = rewriteDynamicImports(code);
    try {
      fn = new AsyncFunction(...keys, `{\n${execCode}\n}`);
    } catch (compileErr: any) {
      // Fallback: strip TypeScript syntax (type annotations, `as`, `interface`, `type`, `enum`, `!`) via Bun's built-in transpiler.
      let compiledTs: ((...args: unknown[]) => Promise<unknown>) | null = null;
      try {
        const transpiled = TS_TRANSPILER.transformSync(`async function __codemode_entry_fn__() {\n${code}\n}`);
        if (transpiled.includes("function __codemode_entry_fn__")) {
          const tsExec = rewriteDynamicImports(transpiled);
          compiledTs = new AsyncFunction(...keys, `${tsExec}\nreturn await __codemode_entry_fn__();`);
        }
      } catch {
        compiledTs = null;
      }
      if (compiledTs) {
        fn = compiledTs;
      } else {
        const msg = String(compileErr?.message || compileErr);
        if (/template literal|numeric escape in strict mode/i.test(msg)) {
          throw new SyntaxError(
            `${msg}\n[Tip: For bash parameter expansion, awk, or python escapes, put raw text in // @input: s <<'EOF' ... EOF and run sh("bash -s", { stdin: inputs.s }) or sh("python3 -", { stdin: inputs.s }).]`
          );
        }
        if (/import call expects/i.test(msg)) {
          throw new SyntaxError(
            `${msg}\n[Tip: Use dynamic await import("./path") or require("./path") instead of static import statements.]`
          );
        }
        if (/Unexpected token '<<'/.test(msg)) {
          throw new SyntaxError(
            `${msg}\n[Tip: // @input: name <<'EOF' must be a standalone comment line (not inside a JS statement), closed by an unindented EOF on its own line.]`
          );
        }
        if (/(?:Unexpected (?:identifier|token|string)|No identifiers allowed directly after numeric literal)/i.test(msg) && code.includes("`")) {
          throw new SyntaxError(
            `${msg}\n[Tip: If editing code/docs containing backticks (\`...\`) or \${...} inside a JS template literal, move the raw block to // @input: name <<'EOF' ... EOF and pass inputs.name.]`
          );
        }
        throw compileErr;
      }
    }
    const ret = await Promise.race([
      fn(...vals),
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          scriptAbort.abort();
          reject(
            new Error(
              `Script exceeded ${SCRIPT_DEADLINE_MS / 1000}s safety limit (below 180s MCP timeout). Use your host's background shell tool or bg()/bgRead() for long builds/deploys.`
            )
          );
        }, SCRIPT_DEADLINE_MS);
      }),
    ]);
    flushStreamBufs();
    if (ret !== undefined) {
      cwdState._ret = typeof ret === "string" && ret.length > MAX_LAST_SPILL_CHARS ? ret.slice(0, MAX_LAST_SPILL_CHARS) : ret;
    }
    if (!host.skipStatePrune) pruneCwdState(cwdState);
    const footer = changed.size > 0 ? `[Changed files: ${[...changed].sort().join(", ")}]` : "";
    const text = formatFinalOutput(logs, ret, footer, MAX_TOTAL_CHARS, cwdState);
    return { isError: false, text };
  } catch (err: any) {
    if (err instanceof ScriptExitSignal) {
      flushStreamBufs();
      if (!host.skipStatePrune) pruneCwdState(cwdState);
      if (err.code === 0) {
        const footer = changed.size > 0 ? `[Changed files: ${[...changed].sort().join(", ")}]` : "";
        const text = formatFinalOutput(logs, undefined, footer, MAX_TOTAL_CHARS, cwdState);
        return { isError: false, text };
      }
      const parts: string[] = [];
      if (logs.length > 0) parts.push("Logs before error:\n" + logs.join("\n"));
      parts.push(`Error: Script called process.exit(${err.code})`);
      if (changed.size > 0) parts.push(`[Changed files before error: ${[...changed].sort().join(", ")}]`);
      return { isError: true, text: boundUtf8Bytes(headTail(parts.join("\n"), MAX_TOTAL_CHARS, 0.35, true, cwdState), MAX_TOTAL_CHARS) };
    }
    flushStreamBufs();
    const parts: string[] = [];
    if (logs.length > 0) parts.push("Logs before error:\n" + logs.join("\n"));
    parts.push(`Error: ${err?.stack || err?.message || String(err)}`);
    if (changed.size > 0) parts.push(`[Changed files before error: ${[...changed].sort().join(", ")}]`);
    return {
      isError: true,
      text: boundUtf8Bytes(headTail(parts.join("\n"), MAX_TOTAL_CHARS, 0.35, true, cwdState), MAX_TOTAL_CHARS),
      ...(scriptAbort.signal.aborted ? { timedOut: true } : {}),
    };
  } finally {
    (process.stdout as any).write = origStdoutWrite;
    (process.stderr as any).write = origStderrWrite;
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    try {
      process.chdir(origCwd);
    } catch {}
  }
}
