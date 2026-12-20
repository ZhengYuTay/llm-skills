import * as fs from "fs";
import * as path from "path";
import type { BgJob, HostContext } from "./runner.ts";

const RUNNER_PATH = path.join(import.meta.dir, "runner.ts");
let cachedMtime = -1;
let cachedRunner: typeof import("./runner.ts") | null = null;

async function getRunner(): Promise<typeof import("./runner.ts")> {
  const mtime = fs.statSync(RUNNER_PATH).mtimeMs;
  if (cachedRunner && mtime === cachedMtime) return cachedRunner;
  const mod = (await import(`${RUNNER_PATH}?v=${mtime}`)) as typeof import("./runner.ts");
  cachedRunner = mod;
  cachedMtime = mtime;
  return mod;
}

const bgJobs = new Map<string, BgJob>();
let bgSeq = 0;

function killAllBgJobs() {
  for (const job of bgJobs.values()) {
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
  }
}

process.on("SIGINT", () => {
  killAllBgJobs();
  process.exit(0);
});
process.on("SIGTERM", () => {
  killAllBgJobs();
  process.exit(0);
});

const UNCLONEABLE = Symbol("uncloneable");

function sanitizeForIpc(val: unknown, seen = new WeakMap<object, unknown>(), depth = 0): unknown {
  if (val === null || val === undefined) return val;
  const t = typeof val;
  if (t === "boolean" || t === "number" || t === "string" || t === "bigint") return val;
  if (t === "function" || t === "symbol") return UNCLONEABLE;
  if (val instanceof String) return String(val);
  // Unbox neon-codemode ShResult objects so state.out = sh(...) stays a usable string across workers.
  if (
    typeof (val as any).output === "string" &&
    typeof (val as any).code === "number" &&
    typeof (val as any).summary === "function" &&
    typeof (val as any).lines === "function"
  ) {
    return (val as any).output;
  }
  if (val instanceof Number) return Number(val);
  if (val instanceof Boolean) return Boolean(val);
  if (
    val instanceof Date ||
    val instanceof RegExp ||
    val instanceof ArrayBuffer ||
    ArrayBuffer.isView(val)
  ) {
    return val;
  }
  if (depth > 24) return UNCLONEABLE;
  const obj = val as object;
  if (seen.has(obj)) return seen.get(obj);

  if (Array.isArray(val)) {
    const arr: unknown[] = [];
    seen.set(obj, arr);
    for (let i = 0; i < val.length; i++) {
      const sv = sanitizeForIpc(val[i], seen, depth + 1);
      arr.push(sv === UNCLONEABLE ? undefined : sv);
    }
    return arr;
  }

  if (val instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(obj, out);
    for (const [k, v] of val.entries()) {
      const sk = sanitizeForIpc(k, seen, depth + 1);
      const sv = sanitizeForIpc(v, seen, depth + 1);
      if (sk !== UNCLONEABLE && sv !== UNCLONEABLE) out.set(sk, sv);
    }
    return out;
  }

  if (val instanceof Set) {
    const out = new Set<unknown>();
    seen.set(obj, out);
    for (const v of val.values()) {
      const sv = sanitizeForIpc(v, seen, depth + 1);
      if (sv !== UNCLONEABLE) out.add(sv);
    }
    return out;
  }

  const proto = Object.getPrototypeOf(val);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = {};
    seen.set(obj, out);
    for (const k of Object.keys(val as Record<string, unknown>)) {
      const sv = sanitizeForIpc((val as Record<string, unknown>)[k], seen, depth + 1);
      if (sv !== UNCLONEABLE) out[k] = sv;
    }
    return out;
  }

  // Fallback for other structured-cloneable built-ins (e.g. URL, Error)
  try {
    return structuredClone(val);
  } catch {
    return UNCLONEABLE;
  }
}

function sendMsg(msg: Record<string, unknown>) {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

interface RunRequest {
  type: "run";
  reqId: number;
  code: string;
  workdir?: string;
  stateKey?: string;
  stateSnapshot?: Record<string, unknown>;
}

interface ShutdownRequest {
  type: "shutdown";
}

type WorkerMsg = RunRequest | ShutdownRequest;

// Pre-warm runner module before advertising readiness so first call has 0ms import cost.
getRunner()
  .catch(() => {})
  .finally(() => {
    process.on("message", async (msg: WorkerMsg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "shutdown") {
        killAllBgJobs();
        process.exit(0);
      }
      if (msg.type !== "run") return;

      const { reqId, code, workdir, stateKey, stateSnapshot } = msg;
      const rawState: Record<string, unknown> = Object.create(null);
      const initialKeys = new Set<string>();
      if (stateSnapshot && typeof stateSnapshot === "object") {
        for (const [k, v] of Object.entries(stateSnapshot)) {
          rawState[k] = v;
          initialKeys.add(k);
        }
      }

      const dirtyKeys = new Set<string>();
      const deletedKeys = new Set<string>();
      const touchedKeys = new Set<string>();

      const trackedState = new Proxy(rawState, {
        get(target, prop, receiver) {
          const val = Reflect.get(target, prop, receiver);
          if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(target, prop)) {
            touchedKeys.add(prop);
            if (val !== null && typeof val === "object") {
              // Objects/arrays may be mutated in place (e.g. state.arr.push(...))
              dirtyKeys.add(prop);
            }
          }
          return val;
        },
        set(target, prop, value, receiver) {
          if (typeof prop === "string") {
            dirtyKeys.add(prop);
            touchedKeys.add(prop);
            deletedKeys.delete(prop);
          }
          return Reflect.set(target, prop, value, receiver);
        },
        deleteProperty(target, prop) {
          if (typeof prop === "string") {
            dirtyKeys.delete(prop);
            touchedKeys.delete(prop);
            deletedKeys.add(prop);
          }
          return Reflect.deleteProperty(target, prop);
        },
      });

      const stateByCwd = new Map<string, Record<string, unknown>>();
      if (stateKey) {
        stateByCwd.set(stateKey, trackedState);
      }

      const host: HostContext = {
        stateByCwd,
        bgJobs,
        nextBgId: () => `bg_${++bgSeq}`,
        skipStatePrune: true,
      };

      try {
        const runner = await getRunner();
        const res = await runner.runCode(code, workdir, host);

        // Compute minimal state diff (if runner created a new entry under a resolved key, capture it too)
        let effectiveKey = stateKey;
        let finalStateObj: Record<string, unknown> = rawState;
        let usedTracked = true;

        if (!effectiveKey || !stateByCwd.has(effectiveKey)) {
          const firstEntry = stateByCwd.entries().next().value;
          if (firstEntry) {
            effectiveKey = firstEntry[0];
            if (firstEntry[1] !== trackedState) {
              finalStateObj = firstEntry[1];
              usedTracked = false;
            }
          }
        }

        const stateSet: Record<string, unknown> = {};
        const stateDel: string[] = [];
        const stateTouch: string[] = [];

        if (effectiveKey) {
          if (usedTracked) {
            for (const k of dirtyKeys) {
              if (Object.prototype.hasOwnProperty.call(rawState, k)) {
                const sv = sanitizeForIpc(rawState[k]);
                if (sv !== UNCLONEABLE) stateSet[k] = sv;
              }
            }
            for (const k of initialKeys) {
              if (!Object.prototype.hasOwnProperty.call(rawState, k)) {
                deletedKeys.add(k);
              }
            }
            for (const k of deletedKeys) {
              if (!Object.prototype.hasOwnProperty.call(rawState, k)) {
                stateDel.push(k);
              }
            }
            for (const k of touchedKeys) {
              if (!dirtyKeys.has(k) && Object.prototype.hasOwnProperty.call(rawState, k)) {
                stateTouch.push(k);
              }
            }
          } else {
            for (const k of Object.keys(finalStateObj)) {
              const sv = sanitizeForIpc(finalStateObj[k]);
              if (sv !== UNCLONEABLE) stateSet[k] = sv;
            }
          }
        }

        sendMsg({
          type: "result",
          reqId,
          isError: res.isError,
          text: res.text,
          stateKey: effectiveKey,
          stateSet,
          stateDel,
          stateTouch,
        });
      } catch (err: any) {
        sendMsg({
          type: "result",
          reqId,
          isError: true,
          text: `Error loading runner: ${err?.message || String(err)}`,
        });
      }
    });

    sendMsg({ type: "ready" });
  });