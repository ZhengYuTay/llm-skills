import * as fs from "fs";
import * as path from "path";
import { serialize as v8Serialize, deserialize as v8Deserialize } from "v8";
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

function hashCloneable(val: unknown): bigint | null {
  try {
    return Bun.hash(v8Serialize(val));
  } catch {
    return null;
  }
}

function sanitizeForIpc(val: unknown, seen = new WeakMap<object, unknown>(), depth = 0): unknown {
  try {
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
    if (val instanceof Date) return new Date(val.getTime());
    if (val instanceof RegExp) return new RegExp(val.source, val.flags);
    // Preserve Buffer prototype (structuredClone downgrades Buffer to plain Uint8Array)
    if (Buffer.isBuffer(val)) return Buffer.from(val);
    if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) {
      try {
        return structuredClone(val);
      } catch {
        return UNCLONEABLE;
      }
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
      // Keep Object.prototype so hasOwnProperty()/toString() work, while defineProperty prevents __proto__ pollution.
      const out: Record<string, unknown> = {};
      seen.set(obj, out);
      for (const k of Object.keys(val as Record<string, unknown>)) {
        let propVal: unknown;
        try {
          propVal = (val as Record<string, unknown>)[k];
        } catch {
          return UNCLONEABLE;
        }
        const sv = sanitizeForIpc(propVal, seen, depth + 1);
        if (sv !== UNCLONEABLE) {
          Object.defineProperty(out, k, { value: sv, enumerable: true, writable: true, configurable: true });
        }
      }
      return out;
    }

    // Fallback for other structured-cloneable built-ins (e.g. URL, Error)
    try {
      return structuredClone(val);
    } catch {
      return UNCLONEABLE;
    }
  } catch {
    // Handles revoked Proxies and exotic host objects that throw on prototype/property traps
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
  stateMode?: "skip" | "cached" | "full";
  stateRev?: number;
  slotHadCurrentRev?: boolean;
  stateSnapshot?: Record<string, unknown>;
}

interface ShutdownRequest {
  type: "shutdown";
}

type WorkerMsg = RunRequest | ShutdownRequest;

// Worker-local immutable state cache keyed by cwd.
// Objects are stored as immutable v8.serialize bytes (never shared live refs across calls!),
// and each call receives its own isolated callState container that materializes objects lazily
// on first read. This keeps unused/skip calls at ~0ms AND makes late orphaned async writes
// (e.g. failed mapAsync/Promise.all or lingering setTimeout) 100% incapable of corrupting state!
interface CachedEntry {
  isPrimitive: boolean;
  prim?: unknown;
  // Immutable serialized bytes of the object (lazy-populated on first read if arriving fresh from IPC)
  buf?: Buffer | null;
  // Fresh unshared object from IPC stateSnapshot before first materialization
  rawFresh?: unknown;
  // Fallback for rare structured-cloneable objects where v8.serialize throws (e.g. Blob, SharedArrayBuffer)
  fallback?: unknown;
  hash: bigint | null;
}

function makeCachedEntry(sanitizedVal: unknown, isFreshFromIpc = false): CachedEntry {
  if (sanitizedVal === null || typeof sanitizedVal !== "object") {
    return { isPrimitive: true, prim: sanitizedVal, hash: null };
  }
  if (isFreshFromIpc) {
    // Defer v8.serialize until a call actually reads this key (0ms if untouched).
    return { isPrimitive: false, rawFresh: sanitizedVal, buf: undefined, hash: null };
  }
  try {
    const buf = v8Serialize(sanitizedVal);
    return { isPrimitive: false, buf, hash: Bun.hash(buf) };
  } catch {
    return { isPrimitive: false, buf: null, fallback: sanitizedVal, hash: null };
  }
}

function materializeEntry(entry: CachedEntry): { val: unknown; hash: bigint | null } {
  if (entry.isPrimitive) return { val: entry.prim, hash: null };
  if (entry.rawFresh !== undefined) {
    // Hand the fresh IPC object to this call while freezing an immutable byte copy for future calls.
    const handed = entry.rawFresh;
    entry.rawFresh = undefined;
    try {
      const buf = v8Serialize(handed);
      entry.buf = buf;
      entry.hash = Bun.hash(buf);
    } catch {
      entry.buf = null;
      try {
        entry.fallback = structuredClone(handed);
      } catch {
        entry.fallback = handed;
      }
      entry.hash = null;
    }
    return { val: handed, hash: entry.hash };
  }
  if (entry.buf) {
    return { val: v8Deserialize(entry.buf), hash: entry.hash };
  }
  try {
    return { val: structuredClone(entry.fallback), hash: null };
  } catch {
    return { val: entry.fallback, hash: null };
  }
}

let localCacheKey: string | undefined;
let localCacheEntries: Map<string, CachedEntry> | null = null;

function clearLocalCache() {
  localCacheKey = undefined;
  localCacheEntries = null;
}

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

      const { reqId, code, workdir, stateKey, stateMode = "full", slotHadCurrentRev = false, stateSnapshot } = msg;
      // Per-call isolated container: late async code can ONLY ever touch this call's detached container/clones!
      const callState: Record<string, unknown> = Object.create(null);
      const callEntries = new Map<string, CachedEntry>();
      const unmaterializedKeys = new Set<string>();
      const initialKeys = new Set<string>();
      const readObjectHashes = new Map<string, bigint | null>();

      if (stateMode === "cached") {
        if (!stateKey || localCacheKey !== stateKey || !localCacheEntries) {
          clearLocalCache();
          sendMsg({
            type: "result",
            reqId,
            isError: true,
            text: "Error: Internal worker state cache mismatch (expected cached cwd does not match worker cache)",
            workerCacheSynced: false,
            workerCacheCleared: true,
          });
          return;
        }
        for (const [k, entry] of localCacheEntries) {
          initialKeys.add(k);
          if (entry.isPrimitive) {
            callState[k] = entry.prim;
          } else {
            callEntries.set(k, entry);
            unmaterializedKeys.add(k);
          }
        }
      } else if (stateMode === "full") {
        const nextEntries = new Map<string, CachedEntry>();
        if (stateSnapshot && typeof stateSnapshot === "object") {
          for (const [k, v] of Object.entries(stateSnapshot)) {
            const entry = makeCachedEntry(v, true);
            nextEntries.set(k, entry);
            initialKeys.add(k);
            if (entry.isPrimitive) {
              callState[k] = entry.prim;
            } else {
              callEntries.set(k, entry);
              unmaterializedKeys.add(k);
            }
          }
        }
        if (stateKey) {
          localCacheKey = stateKey;
          localCacheEntries = nextEntries;
        } else {
          clearLocalCache();
        }
      }
      // stateMode === "skip": empty callState; keep localCache intact and collect only _last/_ret.

      const dirtyKeys = new Set<string>();
      const deletedKeys = new Set<string>();
      const touchedKeys = new Set<string>();
      let callEnded = false;

      const materializeForCall = (prop: string) => {
        if (!unmaterializedKeys.has(prop)) return;
        unmaterializedKeys.delete(prop);
        const entry = callEntries.get(prop);
        if (!entry) return;
        const { val, hash } = materializeEntry(entry);
        Object.defineProperty(callState, prop, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
        if (!callEnded && !dirtyKeys.has(prop) && !readObjectHashes.has(prop)) {
          readObjectHashes.set(prop, hash);
        }
      };

      const trackedState = new Proxy(callState, {
        get(target, prop, receiver) {
          if (typeof prop === "string") {
            if (unmaterializedKeys.has(prop)) {
              materializeForCall(prop);
              if (!callEnded) touchedKeys.add(prop);
            } else if (!callEnded && Object.prototype.hasOwnProperty.call(target, prop)) {
              touchedKeys.add(prop);
            }
          }
          return Reflect.get(target, prop, receiver);
        },
        set(target, prop, value) {
          if (typeof prop === "string") {
            unmaterializedKeys.delete(prop);
            if (!callEnded) {
              dirtyKeys.add(prop);
              touchedKeys.add(prop);
              deletedKeys.delete(prop);
            }
          }
          return Reflect.set(target, prop, value);
        },
        defineProperty(target, prop, descriptor) {
          if (typeof prop === "string") {
            if (
              unmaterializedKeys.has(prop) &&
              !("value" in descriptor) &&
              !("get" in descriptor) &&
              !("set" in descriptor)
            ) {
              materializeForCall(prop);
            } else {
              unmaterializedKeys.delete(prop);
            }
            if (!callEnded) {
              dirtyKeys.add(prop);
              touchedKeys.add(prop);
              deletedKeys.delete(prop);
            }
          }
          return Reflect.defineProperty(target, prop, descriptor);
        },
        deleteProperty(target, prop) {
          if (typeof prop === "string") {
            unmaterializedKeys.delete(prop);
            if (!callEnded) {
              dirtyKeys.delete(prop);
              touchedKeys.delete(prop);
              deletedKeys.add(prop);
            }
          }
          return Reflect.deleteProperty(target, prop);
        },
        has(target, prop) {
          return Reflect.has(target, prop) || (typeof prop === "string" && unmaterializedKeys.has(prop));
        },
        ownKeys(target) {
          if (unmaterializedKeys.size === 0) return Reflect.ownKeys(target);
          const keys = new Set<string | symbol>(Reflect.ownKeys(target));
          for (const k of unmaterializedKeys) keys.add(k);
          return [...keys];
        },
        getOwnPropertyDescriptor(target, prop) {
          if (typeof prop === "string" && unmaterializedKeys.has(prop)) {
            return { configurable: true, enumerable: true, writable: true, value: undefined };
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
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
        // Freeze tracking immediately: any orphaned async work resuming after this point is detached.
        callEnded = true;

        let effectiveKey = stateKey;
        let finalStateObj: Record<string, unknown> = callState;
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

        // Check if any read-only-accessed materialized object was mutated in place (e.g. arr.push, map.forEach)
        if (usedTracked) {
          for (const [k, beforeHash] of readObjectHashes) {
            if (dirtyKeys.has(k) || !Object.prototype.hasOwnProperty.call(callState, k)) continue;
            const afterHash = hashCloneable(callState[k]);
            if (beforeHash === null || afterHash === null || afterHash !== beforeHash) {
              dirtyKeys.add(k);
            }
          }
        }

        const stateSet: Record<string, unknown> = Object.create(null);
        const stateDel: string[] = [];
        const stateTouch: string[] = [];

        if (effectiveKey) {
          if (usedTracked) {
            const committedEntries = new Map<string, CachedEntry>();
            for (const k of dirtyKeys) {
              if (Object.prototype.hasOwnProperty.call(callState, k)) {
                const sv = sanitizeForIpc(callState[k]);
                if (sv !== UNCLONEABLE) {
                  stateSet[k] = sv;
                  committedEntries.set(k, makeCachedEntry(sv, false));
                } else {
                  delete callState[k];
                  if (initialKeys.has(k)) deletedKeys.add(k);
                }
              }
            }
            for (const k of initialKeys) {
              if (!unmaterializedKeys.has(k) && !Object.prototype.hasOwnProperty.call(callState, k)) {
                deletedKeys.add(k);
              }
            }
            for (const k of deletedKeys) {
              if (!unmaterializedKeys.has(k) && !Object.prototype.hasOwnProperty.call(callState, k)) {
                stateDel.push(k);
              }
            }
            for (const k of touchedKeys) {
              if (!dirtyKeys.has(k) && (unmaterializedKeys.has(k) || Object.prototype.hasOwnProperty.call(callState, k))) {
                stateTouch.push(k);
              }
            }

            // Update worker-local immutable cache only for trusted modes
            const shouldUpdateCache =
              localCacheKey === effectiveKey &&
              localCacheEntries &&
              (stateMode === "full" || stateMode === "cached" || (stateMode === "skip" && slotHadCurrentRev));
            if (shouldUpdateCache && localCacheEntries) {
              for (const [k, entry] of committedEntries) {
                localCacheEntries.set(k, entry);
              }
              for (const k of stateDel) {
                localCacheEntries.delete(k);
              }
            }
          } else {
            for (const k of Object.keys(finalStateObj)) {
              const sv = sanitizeForIpc(finalStateObj[k]);
              if (sv !== UNCLONEABLE) stateSet[k] = sv;
            }
            clearLocalCache();
          }
        }

        const workerCacheSynced = Boolean(
          effectiveKey &&
            usedTracked &&
            localCacheKey === effectiveKey &&
            localCacheEntries &&
            (stateMode === "full" || stateMode === "cached" || (stateMode === "skip" && slotHadCurrentRev))
        );

        sendMsg({
          type: "result",
          reqId,
          isError: res.isError,
          text: res.text,
          timedOut: Boolean((res as any).timedOut),
          stateKey: effectiveKey,
          stateSet,
          stateDel,
          stateTouch,
          workerCacheSynced,
        });
      } catch (err: any) {
        callEnded = true;
        clearLocalCache();
        sendMsg({
          type: "result",
          reqId,
          isError: true,
          text: `Error executing runner: ${err?.message || String(err)}`,
          workerCacheSynced: false,
          workerCacheCleared: true,
        });
      }
    });

    sendMsg({ type: "ready" });
  });