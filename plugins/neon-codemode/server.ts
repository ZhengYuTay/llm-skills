import * as path from "path";

const VERSION = "1.1.4";
const WORKER_PATH = path.join(import.meta.dir, "worker.ts");
const MAX_POOL_WORKERS = 12;
const MAX_STATE_CWDS = 24;
const MAX_STATE_KEYS = 128;
const IDLE_REAP_MS = 180_000;
const HARD_WATCHDOG_MS = 160_000;
const BG_USAGE_RE = /\b(?:bg|bgRead|bgKill)\s*\(/;

const stateByCwd = new Map<string, Map<string, unknown>>();

function resolveStateKey(workdir?: string): string | undefined {
  if (workdir && workdir.trim()) return path.resolve(workdir);
  const cur = process.cwd();
  const idx = cur.indexOf(`${path.sep}.agents${path.sep}`);
  if (idx > 0) return cur.slice(0, idx);
  if (cur.includes(`${path.sep}.gemini${path.sep}config${path.sep}plugins`)) {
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
    if (oldest !== undefined) stateByCwd.delete(oldest);
  }
  s = new Map<string, unknown>();
  stateByCwd.set(cwdKey, s);
  return s;
}

function applyStateDiff(
  cwdKey: string | undefined,
  stateSet?: Record<string, unknown>,
  stateDel?: string[],
  stateTouch?: string[]
) {
  if (!cwdKey) return;
  const hasSet = stateSet && Object.keys(stateSet).length > 0;
  const hasDel = stateDel && stateDel.length > 0;
  const hasTouch = stateTouch && stateTouch.length > 0;
  if (!hasSet && !hasDel && !hasTouch) return;
  const s = hasSet || hasDel ? getOrCreateCwdState(cwdKey) : stateByCwd.get(cwdKey);
  if (!s) return;
  if (stateTouch) {
    for (const k of stateTouch) {
      if (s.has(k)) {
        const v = s.get(k);
        s.delete(k);
        s.set(k, v);
      }
    }
  }
  if (stateDel) {
    for (const k of stateDel) s.delete(k);
  }
  if (stateSet) {
    for (const [k, v] of Object.entries(stateSet)) {
      // Refresh LRU position on write as well as initial insert
      s.delete(k);
      s.set(k, v);
    }
  }
  if (s.size > MAX_STATE_KEYS) {
    let toDrop = s.size - MAX_STATE_KEYS;
    for (const k of s.keys()) {
      if (toDrop <= 0) break;
      if (k === "_last" || k === "_ret") continue;
      s.delete(k);
      toDrop--;
    }
  }
}

function getStateSnapshot(cwdKey: string | undefined): Record<string, unknown> | undefined {
  if (!cwdKey) return undefined;
  const s = stateByCwd.get(cwdKey);
  if (!s) return undefined;
  // Refresh LRU order
  stateByCwd.delete(cwdKey);
  stateByCwd.set(cwdKey, s);
  const copy: Record<string, unknown> = Object.create(null);
  for (const [k, v] of s.entries()) copy[k] = v;
  return copy;
}

// Reserve real process.stdout exclusively for MCP JSON-RPC frames so nothing
// can ever corrupt the protocol stream.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
(process.stdout as any).write = (chunk: any, encodingOrCb?: any, cb?: any): boolean => {
  return (process.stderr.write as any)(chunk, encodingOrCb, cb);
};

function send(msg: Record<string, unknown>) {
  rawStdoutWrite(JSON.stringify(msg) + "\n");
}

const TOOL_DEF = {
  name: "execute",
  description:
    "Run a JS/TS script in Bun inside the workspace to batch file reads, symbol slicing, grep/glob, atomic edits, log parsing, and sync/parallel/background shell commands in one turn. " +
    "Always pass `cwd` (from `[Workspace Map]`). " +
    "Globals: read(path,start|{start?,end?,noTests?},end?), readMany(paths,{noTests?,maxLines?})->string, skeleton(pathOrPaths,{noTests?})->string (signature/type view), outline(path)->string, readSymbol(path,nameOrNames)->string, write(path,content), edit(path,targetOrRegex,rep,{all?,near?}), editSymbol(path,name,rep), splice(path,start,end,rep,expect?), applyEdits(ops) (atomic multi-error batch), tx(fn,{collectErrors?}), glob(pattern), grep(pattern,path?,{context?,filesOnly?,maxMatches?}), sh/shAsync(cmd,{stdin?,timeoutMs?,env?}) with .json() (stdout-only)/.lines()/.summary(), mapAsync(items,fn,conc?), bg/bgRead/bgKill, state (state._last, state._ret), inputs (`// @input: name <<'EOF'`), fetch (30s timeout), fs, path, Bun, require, cwd.",
  inputSchema: {
    type: "object",
    properties: {
      cwd: { type: "string", description: "Workspace root path (from `[Workspace Map] cwd=...`)." },
      code: { type: "string", description: "Async JS/TS script body (top-level await supported). May begin with `// @input: name <<'EOF'` raw blocks." },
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

function killWorker(slot: WorkerSlot) {
  if (slot.dead) return;
  slot.dead = true;
  try {
    slot.proc.send({ type: "shutdown" });
  } catch {}
  try {
    slot.proc.kill("SIGKILL");
  } catch {}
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
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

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

  const proc = Bun.spawn([process.execPath, "run", WORKER_PATH], {
    cwd: process.cwd(),
    stdout: "ignore",
    stderr: "pipe",
    ipc(msg: any) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        slot.ready = true;
        resolveReady();
        return;
      }
      if (msg.type === "result") {
        const cur = slot.currentReq;
        if (!cur || cur.reqId !== msg.reqId) return;
        clearTimeout(cur.timer);
        slot.currentReq = null;
        slot.busy = false;
        slot.lastUsedMs = Date.now();
        applyStateDiff(msg.stateKey, msg.stateSet, msg.stateDel, msg.stateTouch);
        cur.resolve({ isError: Boolean(msg.isError), text: String(msg.text ?? "") });
        if (!slot.isBg) pumpPendingQueue();
      }
    },
  });

  slot.proc = proc;
  drainStderr(slot, proc.stderr as ReadableStream<Uint8Array>);

  proc.exited.then((code) => {
    slot.dead = true;
    removeSlot(slot);
    if (!slot.ready) {
      rejectReady(new Error(`Worker exited before ready (code ${code})${slot.stderrTail ? `: ${slot.stderrTail.trim()}` : ""}`));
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
    const stateSnapshot = getStateSnapshot(stateKey);

    const timer = setTimeout(() => {
      if (slot.currentReq?.reqId !== job.reqId) return;
      slot.currentReq = null;
      slot.busy = false;
      killWorker(slot);
      removeSlot(slot);
      job.resolve({
        isError: true,
        text: `Error: Script exceeded ${HARD_WATCHDOG_MS / 1000}s hard watchdog limit (below 180s MCP timeout). Worker was terminated cleanly; other sessions unaffected. Use native run_command or bg()/bgRead() for long builds/deploys.`,
      });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
    }, HARD_WATCHDOG_MS);

    slot.currentReq = { reqId: job.reqId, resolve: job.resolve, timer };

    try {
      slot.proc.send({
        type: "run",
        reqId: job.reqId,
        code: job.code,
        workdir: job.workdir,
        stateKey,
        stateSnapshot,
      });
    } catch (err: any) {
      clearTimeout(timer);
      slot.currentReq = null;
      slot.busy = false;
      killWorker(slot);
      removeSlot(slot);
      job.resolve({ isError: true, text: `Error dispatching to worker: ${err?.message || String(err)}` });
      if (!slot.isBg && !shuttingDown) pumpPendingQueue();
    }
  };

  void run();
}

function acquirePoolWorker(): WorkerSlot | null {
  // LIFO for warm cache locality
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
    const slot = acquirePoolWorker();
    if (!slot) break;
    const job = pendingQueue.shift()!;
    dispatchToSlot(slot, job);
  }
}

function prewarmWorker() {
  if (shuttingDown) return;
  if (pool.length === 0) {
    spawnWorker(false);
  }
}

function executeInPool(code: string, workdir: string | undefined): Promise<ExecResult> {
  const reqId = ++nextReqId;
  if (BG_USAGE_RE.test(code)) {
    // Route bg()/bgRead()/bgKill() to the dedicated sticky bgWorker so jobs persist
    // across calls without blocking the normal worker pool.
    return new Promise<ExecResult>((resolve) => {
      bgQueue = bgQueue.then(
        () =>
          new Promise<void>((done) => {
            const slot = bgSlot && !bgSlot.dead ? bgSlot : spawnWorker(true);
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
    const slot = acquirePoolWorker();
    if (slot) {
      dispatchToSlot(slot, job);
    } else {
      pendingQueue.push(job);
    }
  });
}

// Periodically reap excess idle pool workers while keeping 1 warm worker ready.
const reapTimer = setInterval(() => {
  const now = Date.now();
  let idleCount = 0;
  for (let i = pool.length - 1; i >= 0; i--) {
    const s = pool[i];
    if (!s.busy && !s.dead) {
      idleCount++;
      if (idleCount > 1 && now - s.lastUsedMs > IDLE_REAP_MS) {
        killWorker(s);
        pool.splice(i, 1);
      }
    }
  }
}, 60_000);
(reapTimer as any).unref?.();

function killAllWorkers() {
  shuttingDown = true;
  clearInterval(reapTimer);
  for (const s of [...pool]) killWorker(s);
  pool.length = 0;
  if (bgSlot) {
    killWorker(bgSlot);
    bgSlot = null;
  }
}

process.on("SIGINT", () => {
  killAllWorkers();
  process.exit(0);
});
process.on("SIGTERM", () => {
  killAllWorkers();
  process.exit(0);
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
  Promise.allSettled([...inFlight]).then(() => {
    killAllWorkers();
    process.exit(0);
  });
});