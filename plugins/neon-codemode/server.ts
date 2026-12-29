import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const VERSION = "1.2.1";
const WORKER_PATH = path.join(import.meta.dir, "worker.ts");
const MAX_POOL_WORKERS = 12;
const MAX_STATE_CWDS = 24;
const MAX_STATE_KEYS = 128;
const IDLE_REAP_MS = 180_000;
const WORKER_READY_TIMEOUT_MS = 15_000;
const HARD_WATCHDOG_MS = 160_000;
const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SPILL_MIN_KEEP_AGE_MS = 2 * 60 * 60 * 1000; // Never prune <2h-old active spill logs unless emergency cap hits
const SPILL_MAX_FILES = 2000;
const SPILL_EMERGENCY_MAX_FILES = 5000;
const BG_CALL_RE = /(?:^|[^\w.$]|\.\.\.)(?:bg|bgRead|bgKill)\s*\(/;

function usesBgApi(code: string): boolean {
  if (!code.includes("bg")) return false;
  return BG_CALL_RE.test(code);
}

const stateByCwd = new Map<string, Map<string, unknown>>();
const stateRevByCwd = new Map<string, number>();
let globalStateRev = 0;

function nextGlobalRev(): number {
  return ++globalStateRev;
}

function isPluginInternalDir(dir: string): boolean {
  const resolved = path.resolve(dir);
  if (resolved === path.resolve(import.meta.dir)) return true;
  if (resolved.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins`)) return true;
  if (resolved.includes(`${path.sep}.claude${path.sep}plugins${path.sep}cache`)) return true;
  return false;
}

function resolveStateKey(workdir?: string): string | undefined {
  if (workdir && workdir.trim()) return path.resolve(workdir);
  const cur = process.cwd();
  const idx = cur.indexOf(`${path.sep}.agents${path.sep}`);
  if (idx > 0) return cur.slice(0, idx);
  if (isPluginInternalDir(cur)) {
    return undefined;
  }
  return cur;
}

function getOrCreateCwdState(cwdKey: string): Map<string, unknown> {
  let s = stateByCwd.get(cwdKey);
  if (s) {
    stateByCwd.delete(cwdKey);
    stateByCwd.set(cwdKey, s);
    return s;
  }
  if (stateByCwd.size >= MAX_STATE_CWDS) {
    const oldest = stateByCwd.keys().next().value;
    if (oldest !== undefined) {
      stateByCwd.delete(oldest);
      stateRevByCwd.delete(oldest);
      for (const sl of pool) {
        if (sl.cachedStateKey === oldest) {
          sl.cachedStateKey = undefined;
          sl.cachedStateRev = undefined;
        }
      }
      if (bgSlot && bgSlot.cachedStateKey === oldest) {
        bgSlot.cachedStateKey = undefined;
        bgSlot.cachedStateRev = undefined;
      }
    }
  }
  s = new Map<string, unknown>();
  stateByCwd.set(cwdKey, s);
  stateRevByCwd.set(cwdKey, nextGlobalRev());
  return s;
}

function applyStateDiff(
  cwdKey: string | undefined,
  stateSet?: Record<string, unknown>,
  stateDel?: string[],
  stateTouch?: string[]
): { mutated: boolean; evicted: boolean; rev: number } {
  if (!cwdKey) return { mutated: false, evicted: false, rev: 0 };
  const setKeys = stateSet ? Object.keys(stateSet) : [];
  const hasSet = setKeys.length > 0;
  const hasDel = Boolean(stateDel && stateDel.length > 0);
  const hasTouch = Boolean(stateTouch && stateTouch.length > 0);
  const prevRev = stateRevByCwd.get(cwdKey) ?? 0;
  if (!hasSet && !hasDel && !hasTouch) return { mutated: false, evicted: false, rev: prevRev };
  const s = hasSet || hasDel ? getOrCreateCwdState(cwdKey) : stateByCwd.get(cwdKey);
  if (!s) return { mutated: false, evicted: false, rev: prevRev };
  if (stateTouch) {
    for (const k of stateTouch) {
      if (s.has(k)) {
        const v = s.get(k);
        s.delete(k);
        s.set(k, v);
      }
    }
  }
  let mutated = false;
  if (stateDel) {
    for (const k of stateDel) {
      if (s.delete(k)) mutated = true;
    }
  }
  if (stateSet) {
    for (const k of setKeys) {
      s.delete(k);
      s.set(k, stateSet[k]);
      mutated = true;
    }
  }
  let evicted = false;
  while (s.size > MAX_STATE_KEYS) {
    let removedOne = false;
    for (const k of s.keys()) {
      if (k !== "_last" && k !== "_ret") {
        s.delete(k);
        removedOne = true;
        evicted = true;
        mutated = true;
        break;
      }
    }
    if (!removedOne) break;
  }
  const curRev = stateRevByCwd.get(cwdKey) ?? prevRev;
  const nextRev = mutated ? nextGlobalRev() : curRev;
  if (mutated) stateRevByCwd.set(cwdKey, nextRev);
  return { mutated, evicted, rev: nextRev };
}

function getStateSnapshot(cwdKey: string | undefined): Record<string, unknown> | undefined {
  if (!cwdKey) return undefined;
  const s = stateByCwd.get(cwdKey);
  if (!s || s.size === 0) return undefined;
  const obj: Record<string, unknown> = Object.create(null);
  for (const [k, v] of s.entries()) obj[k] = v;
  return obj;
}

function sweepSpillDir() {
  try {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    const dir = path.join(os.tmpdir(), `neon-codemode-${uid}`);
    if (!fs.existsSync(dir)) return;
    const lst = fs.lstatSync(dir);
    if (!lst.isDirectory() || lst.isSymbolicLink()) return;
    const now = Date.now();
    const logs: Array<{ full: string; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith("out-") && !name.startsWith("claude-nudge-")) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > SPILL_MAX_AGE_MS) {
          fs.unlinkSync(full);
        } else if (name.startsWith("out-")) {
          logs.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (logs.length > SPILL_MAX_FILES) {
      logs.sort((a, b) => a.mtimeMs - b.mtimeMs);
      let remaining = logs.length;
      for (let i = 0; i < logs.length && remaining > SPILL_MAX_FILES; i++) {
        const ageMs = now - logs[i].mtimeMs;
        if (ageMs < SPILL_MIN_KEEP_AGE_MS && remaining <= SPILL_EMERGENCY_MAX_FILES) break;
        try {
          fs.unlinkSync(logs[i].full);
          remaining--;
        } catch {}
      }
    }
  } catch {}
}

// Keep MCP stdio strictly framed on stdout; route any accidental server stdout to stderr.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
(process.stdout as any).write = (chunk: any, encodingOrCb?: any, cb?: any) => {
  return (process.stderr.write as any)(chunk, encodingOrCb, cb);
};

function send(msg: Record<string, unknown>) {
  rawStdoutWrite(JSON.stringify(msg) + "\n");
}

const SERVER_INSTRUCTIONS =
  "Use `execute` to batch multi-file reads/slicing (`skeleton`, `outline`, `readSymbol`, `readMany`, `grep`, `glob`), atomic multi-file edits (`applyEdits`, `tx`), and parallel/background shell commands (`sh`, `shAsync`, `mapAsync`, `bg`) in one call instead of sequential single-file or shell loops. Always pass `cwd` from `[Workspace Map]`.";

const TOOL_DEF = {
  name: "execute",
  description:
    "Run an async JS/TS script in Bun inside `cwd` to batch file reads, symbol slicing, grep/glob, atomic edits, and shell commands in one turn. Always pass `cwd` (from `[Workspace Map]`). " +
    "Globals: read(p, start|{start?,end?,around?,radius?,noTests?}, end?), readMany(paths,{noTests?,maxLines?}), skeleton(pOrArr,{noTests?}), outline(p), readSymbol(p,nameOrArr), glob(pat), grep(pat,p?,{context?,filesOnly?,maxMatches?}), " +
    "write(p,content), edit(p,targetOrRe,rep,{all?,near?}), editSymbol(p,name,rep), splice(p,start,end,rep,expect?), applyEdits([{path,target?|symbol?|start/end,replace,near?,all?,expect?}]), await tx(fn,{collectErrors?}), " +
    "sh/shAsync(cmd,{stdin?,timeoutMs?,env?}) (.ok/.code/.output/.json({allowNonZero?})/.tryJson(fb?)/.lines()/.summary()), mapAsync(items,fn,conc?), bg/bgRead/bgKill, " +
    "state (per-cwd JSON/cloneable memory; _last, _ret), inputs (standalone top-level `// @input: name <<'EOF'` ... unindented `EOF`), fetch (30s), fs, path, Bun, require, cwd.",
  inputSchema: {
    type: "object",
    properties: {
      cwd: { type: "string", description: "Workspace root path (from `[Workspace Map] cwd=...`)." },
      code: {
        type: "string",
        description:
          "Async JS/TS script body (top-level await supported). Optional raw blocks start with standalone `// @input: name <<'EOF'` and end with unindented `EOF`.",
      },
    },
    required: ["cwd", "code"],
  },
};

interface ExecResult {
  isError: boolean;
  text: string;
}

interface PendingJob {
  reqId: number;
  code: string;
  workdir?: string;
  resolve: (res: ExecResult) => void;
}

interface ActiveReq {
  reqId: number;
  resolve: (res: ExecResult) => void;
  timer: ReturnType<typeof setTimeout>;
  stateKey?: string;
  stateMode: "skip" | "cached" | "full";
  baseStateRev: number;
  slotHadCurrentRev: boolean;
}

interface WorkerSlot {
  proc: ReturnType<typeof Bun.spawn>;
  busy: boolean;
  dead: boolean;
  isBg: boolean;
  ready: boolean;
  readyPromise: Promise<void>;
  currentReq: ActiveReq | null;
  lastUsedMs: number;
  stderrTail: string;
  cachedStateKey?: string;
  cachedStateRev?: number;
  killTimer?: ReturnType<typeof setTimeout>;
}

let nextReqId = 0;
let shuttingDown = false;
const pool: WorkerSlot[] = [];
const pendingQueue: PendingJob[] = [];
let bgSlot: WorkerSlot | null = null;
let bgQueue: Promise<void> = Promise.resolve();
const inFlight = new Set<Promise<void>>();

async function drainStderr(slot: WorkerSlot, stream: ReadableStream<Uint8Array> | null | undefined) {
  if (!stream) return;
  const reader = stream.getReader();
  const dec = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        slot.stderrTail = (slot.stderrTail + dec.decode(value, { stream: true })).slice(-2048);
      }
    }
  } catch {}
}

function killWorker(slot: WorkerSlot, graceMs = 300) {
  if (slot.dead) return;
  slot.dead = true;
  slot.cachedStateKey = undefined;
  slot.cachedStateRev = undefined;
  try {
    slot.proc.send({ type: "shutdown" });
  } catch {}
  try {
    slot.proc.kill("SIGTERM");
  } catch {}
  if (graceMs <= 0) {
    try {
      slot.proc.kill("SIGKILL");
    } catch {}
    return;
  }
  const t = setTimeout(() => {
    try {
      slot.proc.kill("SIGKILL");
    } catch {}
  }, graceMs);
  (t as any).unref?.();
  slot.killTimer = t;
}

async function killAllWorkersGraceful(graceMs = 300) {
  shuttingDown = true;
  clearInterval(reapTimer);
  const slots: WorkerSlot[] = [...pool];
  pool.length = 0;
  if (bgSlot) {
    slots.push(bgSlot);
    bgSlot = null;
  }
  if (slots.length === 0) return;
  // Only bgSlot can own detached bg() process groups that need graceMs to reap;
  // pool workers can be terminated immediately (or with tiny 15ms grace) for fast SIGTERM shutdown.
  let maxGrace = 0;
  for (const s of slots) {
    const g = s.isBg ? graceMs : s.busy ? 0 : 15;
    if (g > maxGrace) maxGrace = g;
    killWorker(s, g);
  }
  await Promise.race([
    Promise.allSettled(slots.map((s) => s.proc.exited)),
    new Promise<void>((resolve) => setTimeout(resolve, maxGrace + 30)),
  ]);
  for (const s of slots) {
    if (s.killTimer) clearTimeout(s.killTimer);
    try {
      s.proc.kill("SIGKILL");
    } catch {}
  }
}

function removeSlot(slot: WorkerSlot) {
  if (slot.isBg) {
    if (bgSlot === slot) bgSlot = null;
  } else {
    const idx = pool.indexOf(slot);
    if (idx !== -1) pool.splice(idx, 1);
  }
}

function spawnWorker(isBg: boolean): WorkerSlot {
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let settledReady = false;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = () => {
      if (settledReady) return;
      settledReady = true;
      res();
    };
    rejectReady = (err: Error) => {
      if (settledReady) return;
      settledReady = true;
      rej(err);
    };
  });
  readyPromise.catch(() => {});

  const slot: WorkerSlot = {
    proc: null as any,
    busy: false,
    dead: false,
    isBg,
    ready: false,
    readyPromise,
    currentReq: null,
    lastUsedMs: Date.now(),
    stderrTail: "",
  };

  const readyTimer = setTimeout(() => {
    if (!slot.ready && !slot.dead) {
      rejectReady(new Error(`Worker startup timed out after ${WORKER_READY_TIMEOUT_MS / 1000}s`));
      killWorker(slot, 100);
      removeSlot(slot);
    }
  }, WORKER_READY_TIMEOUT_MS);
  (readyTimer as any).unref?.();

  const proc = Bun.spawn([process.execPath, "run", WORKER_PATH], {
    cwd: process.cwd(),
    stdout: "ignore",
    stderr: "pipe",
    ipc(msg: any) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        clearTimeout(readyTimer);
        slot.ready = true;
        resolveReady();
        return;
      }
      if (msg.type === "result") {
        const cur = slot.currentReq;
        if (!cur || cur.reqId !== msg.reqId) return;
        clearTimeout(cur.timer);
        slot.currentReq = null;
        slot.lastUsedMs = Date.now();

        const effectiveKey: string | undefined = msg.stateKey || cur.stateKey;
        const preApplyRev = effectiveKey ? (stateRevByCwd.get(effectiveKey) ?? 0) : 0;
        const { mutated, evicted, rev: postApplyRev } = applyStateDiff(
          effectiveKey,
          msg.stateSet,
          msg.stateDel,
          msg.stateTouch
        );

        if (msg.timedOut && !slot.isBg) {
          // Retire timed-out pool workers so zombie async code can never corrupt subsequent requests.
          // Keep bgSlot alive so running detached bg() jobs remain inspectable via bgRead().
          slot.busy = false;
          killWorker(slot, 250);
          removeSlot(slot);
        } else {
          // Promote worker cache rev ONLY if the worker strictly had the current rev BEFORE this call,
          // no concurrent call mutated server state in between, and no LRU eviction diverged server vs worker.
          const canTrustWorkerCache =
            Boolean(effectiveKey) &&
            Boolean(msg.workerCacheSynced) &&
            !msg.workerCacheCleared &&
            cur.slotHadCurrentRev &&
            cur.baseStateRev === preApplyRev &&
            postApplyRev > 0 &&
            !evicted &&
            !msg.timedOut;

          if (canTrustWorkerCache) {
            slot.cachedStateKey = effectiveKey;
            slot.cachedStateRev = postApplyRev;
          } else if (
            msg.workerCacheCleared ||
            cur.stateMode !== "skip" ||
            evicted ||
            msg.timedOut ||
            (effectiveKey && slot.cachedStateKey === effectiveKey)
          ) {
            slot.cachedStateKey = undefined;
            slot.cachedStateRev = undefined;
          }
          slot.busy = false;
        }

        cur.resolve({ isError: Boolean(msg.isError), text: String(msg.text ?? "") });
        if (!slot.isBg && !shuttingDown) pumpPendingQueue();
      }
    },
  });

  slot.proc = proc;
  drainStderr(slot, proc.stderr as ReadableStream<Uint8Array>);

  proc.exited.then((code) => {
    clearTimeout(readyTimer);
    if (slot.killTimer) {
      clearTimeout(slot.killTimer);
      slot.killTimer = undefined;
    }
    slot.dead = true;
    slot.cachedStateKey = undefined;
    slot.cachedStateRev = undefined;
    removeSlot(slot);
    if (!slot.ready) {
      rejectReady(
        new Error(
          `Worker exited before ready (code ${code})${slot.stderrTail ? `: ${slot.stderrTail.trim()}` : ""}`
        )
      );
    }
    const cur = slot.currentReq;
    if (cur) {
      clearTimeout(cur.timer);
      slot.currentReq = null;
      slot.busy = false;
      const tail = slot.stderrTail.trim();
      cur.resolve({
        isError: true,
        text: `Error: Worker exited unexpectedly (code ${code})${tail ? `\n${tail}` : ""}`,
      });
    }
    if (!slot.isBg && !shuttingDown) pumpPendingQueue();
  });

  if (isBg) {
    bgSlot = slot;
  } else {
    pool.push(slot);
  }
  return slot;
}

function dispatchToSlot(slot: WorkerSlot, job: PendingJob) {
  slot.busy = true;
  slot.lastUsedMs = Date.now();

  const run = async () => {
    try {
      await slot.readyPromise;
    } catch (err: any) {
      slot.busy = false;
      removeSlot(slot);
      job.resolve({ isError: true, text: `Error: ${err?.message || String(err)}` });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
      return;
    }

    if (slot.dead) {
      slot.busy = false;
      job.resolve({ isError: true, text: "Error: Worker died before dispatch" });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
      return;
    }

    const stateKey = resolveStateKey(job.workdir);
    if (stateKey && stateByCwd.has(stateKey)) {
      const existing = stateByCwd.get(stateKey)!;
      stateByCwd.delete(stateKey);
      stateByCwd.set(stateKey, existing);
    }
    const currentRev = stateKey ? (stateRevByCwd.get(stateKey) ?? 0) : 0;
    const usesState = /\bstate\b/.test(job.code);
    const workerAlreadyCurrent = Boolean(
      stateKey && currentRev > 0 && slot.cachedStateKey === stateKey && slot.cachedStateRev === currentRev
    );
    let stateMode: "skip" | "cached" | "full";
    let stateSnapshot: Record<string, unknown> | undefined;

    if (!usesState) {
      stateMode = "skip";
    } else if (workerAlreadyCurrent) {
      stateMode = "cached";
    } else {
      stateMode = "full";
      stateSnapshot = getStateSnapshot(stateKey);
    }

    const slotHadCurrentRev = stateMode === "full" || workerAlreadyCurrent;
    if (stateMode !== "skip") {
      // Clear server's cached-cwd claim before dispatch; worker is about to replace/mutate its local cache,
      // so any concurrent write or execution error can never leave a stale cwd claim on this slot.
      slot.cachedStateKey = undefined;
      slot.cachedStateRev = undefined;
    }

    const timer = setTimeout(() => {
      if (slot.currentReq?.reqId !== job.reqId) return;
      slot.currentReq = null;
      slot.busy = false;
      killWorker(slot, 250);
      removeSlot(slot);
      job.resolve({
        isError: true,
        text: `Error: Script exceeded ${HARD_WATCHDOG_MS / 1000}s hard watchdog limit (below 180s MCP timeout). Worker was terminated cleanly; other sessions unaffected. Use your host's background shell tool or bg()/bgRead() for long builds/deploys.`,
      });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
    }, HARD_WATCHDOG_MS);

    slot.currentReq = {
      reqId: job.reqId,
      resolve: job.resolve,
      timer,
      stateKey,
      stateMode,
      baseStateRev: currentRev,
      slotHadCurrentRev,
    };

    try {
      slot.proc.send({
        type: "run",
        reqId: job.reqId,
        code: job.code,
        workdir: job.workdir,
        stateKey,
        stateMode,
        stateRev: currentRev,
        slotHadCurrentRev,
        stateSnapshot,
      });
    } catch (err: any) {
      clearTimeout(timer);
      slot.currentReq = null;
      slot.busy = false;
      killWorker(slot, 100);
      removeSlot(slot);
      job.resolve({ isError: true, text: `Error dispatching to worker: ${err?.message || String(err)}` });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
    }
  };

  void run();
}

function acquirePoolWorker(preferredStateKey?: string): WorkerSlot | null {
  if (preferredStateKey) {
    const rev = stateRevByCwd.get(preferredStateKey) ?? 0;
    for (let i = pool.length - 1; i >= 0; i--) {
      const s = pool[i];
      if (!s.busy && !s.dead && s.cachedStateKey === preferredStateKey && s.cachedStateRev === rev) return s;
    }
  }
  for (let i = pool.length - 1; i >= 0; i--) {
    const s = pool[i];
    if (!s.busy && !s.dead) return s;
  }
  if (pool.length < MAX_POOL_WORKERS) {
    return spawnWorker(false);
  }
  return null;
}

function pumpPendingQueue() {
  while (pendingQueue.length > 0) {
    const peek = pendingQueue[0];
    const slot = acquirePoolWorker(resolveStateKey(peek.workdir));
    if (!slot) break;
    const job = pendingQueue.shift()!;
    dispatchToSlot(slot, job);
  }
}

function prewarmWorker() {
  if (shuttingDown) return;
  if (pool.length === 0) {
    try {
      spawnWorker(false);
    } catch {}
  }
}

function executeInPool(code: string, workdir: string | undefined): Promise<ExecResult> {
  const reqId = ++nextReqId;
  if (usesBgApi(code)) {
    return new Promise<ExecResult>((resolve) => {
      bgQueue = bgQueue
        .catch(() => {})
        .then(
          () =>
            new Promise<void>((done) => {
              let slot: WorkerSlot;
              try {
                slot = bgSlot && !bgSlot.dead ? bgSlot : spawnWorker(true);
              } catch (err: any) {
                resolve({ isError: true, text: `Error spawning bg worker: ${err?.message || String(err)}` });
                done();
                return;
              }
              dispatchToSlot(slot, {
                reqId,
                code,
                workdir,
                resolve: (res) => {
                  resolve(res);
                  done();
                },
              });
            })
        );
    });
  }

  return new Promise<ExecResult>((resolve) => {
    const job: PendingJob = { reqId, code, workdir, resolve };
    let slot: WorkerSlot | null;
    try {
      slot = acquirePoolWorker(resolveStateKey(workdir));
    } catch (err: any) {
      resolve({ isError: true, text: `Error spawning worker: ${err?.message || String(err)}` });
      return;
    }
    if (slot) {
      dispatchToSlot(slot, job);
    } else {
      pendingQueue.push(job);
    }
  });
}

// Non-blocking initial spill-dir cleanup + periodic worker reap & hourly spill sweep.
const initSweepTimer = setTimeout(sweepSpillDir, 1_000);
(initSweepTimer as any).unref?.();
let lastSpillSweepMs = Date.now();

const reapTimer = setInterval(() => {
  const now = Date.now();
  let idleCount = 0;
  for (let i = pool.length - 1; i >= 0; i--) {
    const s = pool[i];
    if (!s.busy && !s.dead) {
      idleCount++;
      if (idleCount > 1 && now - s.lastUsedMs > IDLE_REAP_MS) {
        killWorker(s, 300);
        pool.splice(i, 1);
      }
    }
  }
  if (now - lastSpillSweepMs > 60 * 60 * 1000) {
    lastSpillSweepMs = now;
    sweepSpillDir();
  }
}, 60_000);
(reapTimer as any).unref?.();

process.on("SIGINT", () => {
  void killAllWorkersGraceful(250).finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void killAllWorkersGraceful(250).finally(() => process.exit(0));
});

let buf = "";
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

    const { id, method, params } = req;
    if (method === "initialize") {
      prewarmWorker();
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "neon-codemode", version: VERSION },
          instructions: SERVER_INSTRUCTIONS,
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
        continue;
      }
      const p = executeInPool(params?.arguments?.code || "", params?.arguments?.cwd)
        .then((res) => {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: res.isError,
              content: [{ type: "text", text: res.text }],
            },
          });
        })
        .catch((err: any) => {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Error executing script: ${err?.message || String(err)}` }],
            },
          });
        })
        .finally(() => {
          inFlight.delete(p);
        });
      inFlight.add(p);
    } else if (id !== undefined) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  }
});

process.stdin.on("end", () => {
  Promise.allSettled([...inFlight])
    .then(() => killAllWorkersGraceful(300))
    .finally(() => process.exit(0));
});