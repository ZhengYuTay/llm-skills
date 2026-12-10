import * as fs from "fs";
import * as path from "path";
import type { BgJob, HostContext } from "./runner.ts";

const stateByCwd = new Map<string, Record<string, unknown>>();
const bgJobs = new Map<string, BgJob>();
let bgSeq = 0;

const host: HostContext = {
  stateByCwd,
  bgJobs,
  nextBgId: () => `bg_${++bgSeq}`,
};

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

// Hot-reload local ./runner.ts whenever its mtime changes so long-lived threads pick up fixes immediately
// without losing in-memory `state` or `bgJobs`!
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

// Reserve real process.stdout exclusively for MCP JSON-RPC frames so user scripts
// or imported modules calling process.stdout.write() can never corrupt the protocol stream.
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
    "Globals: read(path,start|{start?,end?,noTests?},end?), readMany(paths,{noTests?,maxLines?})->string, skeleton(pathOrPaths,{noTests?})->string (signature/type view), outline(path)->string, readSymbol(path,nameOrNames)->string, write(path,content), edit(path,targetOrRegex,rep,{all?,near?}), editSymbol(path,name,rep), splice(path,start,end,rep,expect?), applyEdits(ops) (atomic multi-error batch), tx(fn,{collectErrors?}), glob(pattern), grep(pattern,path?,{context?,filesOnly?,maxMatches?}), sh/shAsync(cmd,{stdin?,maxChars?,timeoutMs?,env?}) with .json()/.lines()/.summary(), mapAsync(items,fn,conc?), bg/bgRead/bgKill, state (state._last, state._ret), inputs (`// @input: name <<'EOF'`), fetch (30s timeout), fs, path, Bun, require, cwd.",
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
            serverInfo: { name: "neon-codemode", version: "1.0.6" },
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
        try {
          const runner = await getRunner();
          const res = await runner.runCode(params?.arguments?.code || "", params?.arguments?.cwd, host);
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: res.isError,
              content: [{ type: "text", text: res.text }],
            },
          });
        } catch (err: any) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Error loading runner: ${err?.message || String(err)}` }],
            },
          });
        }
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
  queue.then(() => {
    killAllBgJobs();
    process.exit(0);
  });
});
