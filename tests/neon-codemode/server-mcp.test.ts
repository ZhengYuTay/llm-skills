import { describe, test, expect } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const SERVER_PATH = path.resolve(import.meta.dir, "../../plugins/neon-codemode/server.ts");

function startServer() {
  const proc = Bun.spawn(["bun", "run", SERVER_PATH], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const pending = new Map<number, (msg: any) => void>();
  (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && pending.has(msg.id)) {
            const fn = pending.get(msg.id)!;
            pending.delete(msg.id);
            fn(msg);
          }
        } catch {}
      }
    }
  })();
  let id = 1;
  const rpc = (method: string, params: any = {}) =>
    new Promise<any>((resolve) => {
      const reqId = id++;
      pending.set(reqId, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }) + "\n");
    });
  const close = async () => {
    try { proc.stdin.end(); } catch {}
    await proc.exited;
  };
  return { rpc, close, proc };
}

describe("neon-codemode MCP server & worker pool", () => {
  test("initialize, concurrency, concurrent read-only state safety, and stale-worker skip->cached regression", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-mcp-"));
    const srv = startServer();
    try {
      const init = await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      expect(init.result.serverInfo.name).toBe("neon-codemode");
      const expectedVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(SERVER_PATH), "plugin.json"), "utf8")).version;
      expect(init.result.serverInfo.version).toBe(expectedVersion);
      expect(init.result.instructions).toContain("execute");

      const tools = await srv.rpc("tools/list");
      expect(tools.result.tools[0].name).toBe("execute");
      expect(tools.result.tools[0].inputSchema.required).toEqual(["cwd", "code"]);

      // Concurrent pool execution: 2 x 220ms sleeps complete in <430ms
      const t0 = performance.now();
      const [c1, c2] = await Promise.all([
        srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "await Bun.sleep(220); return 'a';" } }),
        srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "await Bun.sleep(220); return 'b';" } }),
      ]);
      expect(c1.result.content[0].text.trim()).toBe("a");
      expect(c2.result.content[0].text.trim()).toBe("b");
      expect(performance.now() - t0).toBeLessThan(430);

      // Exact refuter repro #1: stale worker A runs skip-mode then reads/mutates state after worker B wrote
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.arr = [1]; return 'seed';" } });
      await Promise.all([
        srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "await Bun.sleep(150); return 'holdA';" } }),
        (async () => {
          await Bun.sleep(20);
          return srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.arr.push(2); return 'pushB';" } });
        })(),
      ]);
      // Keep worker B busy, force skip-mode on stale worker A, then push 3 on worker A
      const holdB = srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "await Bun.sleep(300); return 'holdB';" } });
      await Bun.sleep(20);
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return process.pid;" } });
      const readOnA = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.arr.push(3); return JSON.stringify(state.arr);" } });
      await holdB;
      expect(JSON.parse(readOnA.result.content[0].text.trim())).toEqual([1, 2, 3]);
      const finalCheck = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return JSON.stringify(state.arr);" } });
      expect(JSON.parse(finalCheck.result.content[0].text.trim())).toEqual([1, 2, 3]);

      // Concurrent read-only access must NOT clobber concurrent mutation
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.arr = [1]; return 'reset';" } });
      const pRead = srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "const n = state.arr.length; await Bun.sleep(120); return n;" } });
      await Bun.sleep(20);
      const pWrite = srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.arr.push(2); return 'w';" } });
      await Promise.all([pRead, pWrite]);
      const afterRace = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return JSON.stringify(state.arr);" } });
      expect(JSON.parse(afterRace.result.content[0].text.trim())).toEqual([1, 2]);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("native objects in state (Map, Set, Buffer, structuredClone, Bun.hash, Promise, hasOwnProperty, nested forEach, key cap) work identically to vanilla JS", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-native-"));
    const srv = startServer();
    try {
      await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      await srv.rpc("tools/call", {
        name: "execute",
        arguments: {
          cwd: tmp,
          code: `
            state.map = new Map([["a", { n: 1 }]]);
            state.set = new Set([10, 20]);
            state.buf = Buffer.from("hello-buf");
            state.o = { a: 1 };
            state.origHash = String(Bun.hash(state.buf));
            return "ok";
          `,
        },
      });
      const r1 = await srv.rpc("tools/call", {
        name: "execute",
        arguments: {
          cwd: tmp,
          code: `
            const entries = [];
            for (const [k, v] of state.map) entries.push([k, v.n]);
            const setArr = [...state.set];
            const keys = [...state.map.keys()];
            const copyMap = new Map(state.map);
            fs.writeFileSync("b.bin", state.buf);
            const bufCopy = Buffer.from(state.buf).toString();
            const td = new TextDecoder().decode(state.buf);
            const hNow = String(Bun.hash(state.buf));
            const cloned = structuredClone(state.o);
            const hasOwn = state.o.hasOwnProperty("a");
            const strO = String(state.o);
            state.p = Promise.resolve(77);
            const pVal = await state.p;
            state.b = state.map;
            state.map.forEach((v) => { v.n = 9; });
            return JSON.stringify({
              entries, setArr, keys, copySize: copyMap.size,
              bufCopy, td, hashEq: hNow === state.origHash,
              cloned, hasOwn, strO, pVal,
            });
          `,
        },
      });
      expect(r1.result.isError).toBe(false);
      const d = JSON.parse(r1.result.content[0].text.trim().split("\n")[0]);
      expect(d.entries).toEqual([["a", 1]]);
      expect(d.setArr).toEqual([10, 20]);
      expect(d.keys).toEqual(["a"]);
      expect(d.copySize).toBe(1);
      expect(d.bufCopy).toBe("hello-buf");
      expect(d.td).toBe("hello-buf");
      expect(d.hashEq).toBe(true);
      expect(d.cloned).toEqual({ a: 1 });
      expect(d.hasOwn).toBe(true);
      expect(d.strO).toBe("[object Object]");
      expect(d.pVal).toBe(77);

      // Verify nested map.forEach mutation synced across workers!
      const hold = srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "await Bun.sleep(150); return 'h';" } });
      await Bun.sleep(20);
      const r2 = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return state.map.get('a').n;" } });
      await hold;
      expect(r2.result.content[0].text.trim()).toBe("9");

      // Overwriting existing key with uncloneable function deletes key instead of reverting
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.ephemeral = 'old';" } });
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "state.ephemeral = () => 1;" } });
      const checkEph = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return String(state.ephemeral);" } });
      expect(checkEph.result.content[0].text.trim()).toBe("undefined");

      // Key cap (MAX_STATE_KEYS = 128) is enforced in worker cache too
      await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "for (let i = 0; i < 140; i++) state['k' + i] = i; return 'filled';" } });
      const keyCount = await srv.rpc("tools/call", { name: "execute", arguments: { cwd: tmp, code: "return Object.keys(state).length;" } });
      expect(Number(keyCount.result.content[0].text.trim())).toBeLessThanOrEqual(128);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("bg() detached process group is reaped cleanly on server shutdown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-bg-"));
    const srv = startServer();
    let childPid = 0;
    try {
      await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      const r = await srv.rpc("tools/call", {
        name: "execute",
        arguments: { cwd: tmp, code: `const j = bg("sleep 60"); return JSON.stringify(j);` },
      });
      const parsed = JSON.parse(r.result.content[0].text.trim());
      childPid = parsed.pid;
      expect(childPid).toBeGreaterThan(0);
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    await Bun.sleep(100);
    let alive = false;
    try {
      process.kill(childPid, 0);
      alive = true;
    } catch {}
    if (alive) {
      try { process.kill(-childPid, "SIGKILL"); } catch {}
      try { process.kill(childPid, "SIGKILL"); } catch {}
    }
    expect(alive).toBe(false);
  });

  test("regression: multi-cwd concurrent writes, throwing getter, revoked Proxy, LRU eviction, Buffer, and bg() URL/spread", async () => {
    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-r2-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-r2-b-"));
    const extraDirs: string[] = [];
    const srv = startServer();
    try {
      await srv.rpc("initialize", { protocolVersion: "2024-11-05" });
      const exec = (cwd: string, code: string) =>
        srv.rpc("tools/call", { name: "execute", arguments: { cwd, code } }).then((r: any) => ({
          isError: Boolean(r.result.isError),
          text: String(r.result.content[0].text ?? "").trim(),
        }));

      // Blocker 1a: multi-cwd concurrent B write must NEVER lose A's state
      await exec(tmpA, "state.arr = [1, 2, 3]; return 1;");
      const slowB = exec(tmpB, "state.x = 1; await Bun.sleep(250); return 1;");
      await Bun.sleep(40);
      await exec(tmpB, "state.y = 2; return 1;");
      await slowB;
      const appendA = await exec(tmpA, "state.arr = (state.arr ?? []).concat(4); return JSON.stringify(state.arr);");
      expect(appendA.text).toBe("[1,2,3,4]");
      const persistedA = await exec(tmpA, "return JSON.stringify(state.arr);");
      expect(persistedA.text).toBe("[1,2,3,4]");

      // Blocker 1b + revoked Proxy: throwing getter or revoked Proxy in B must NOT corrupt A or subsequent reads
      await exec(tmpB, "state.bad = { get x() { throw new Error('g'); } }; return 1;");
      const afterBadA = await exec(tmpA, "return JSON.stringify(state.arr);");
      expect(afterBadA.text).toBe("[1,2,3,4]");
      await exec(tmpA, "const r = Proxy.revocable({}, {}); r.revoke(); state.revoked = r.proxy; return 1;");
      const afterRevoked = await exec(tmpA, "return JSON.stringify(state.arr) + ':' + String(state.revoked);");
      expect(afterRevoked.text).toBe("[1,2,3,4]:undefined");

      // Blocker 2: LRU cwd eviction (>24 cwds) must NEVER resurrect OLD state from a worker's stale cache
      await exec(tmpA, "state.v = 'OLD'; return 1;");
      const holdW0 = exec(tmpB, "await Bun.sleep(350); return 1;");
      await Bun.sleep(30);
      for (let i = 0; i < 26; i++) {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-evict-"));
        extraDirs.push(d);
        await exec(d, "state.n = " + i + "; return 1;");
      }
      await exec(tmpA, "state.v = 'NEW'; return 1;");
      await holdW0;
      const afterEvict = await exec(tmpA, "return String(state.v);");
      expect(afterEvict.text).toBe("NEW");

      // Blocker 3: Buffer in state stays a real Buffer (toString('utf8') & readUInt32BE work)
      await exec(tmpA, "state.buf = Buffer.from('hello'); state.u32 = Buffer.from([0, 0, 1, 2]); return 1;");
      const bufRes = await exec(tmpA, "return JSON.stringify({ isBuf: Buffer.isBuffer(state.buf), str: state.buf.toString('utf8'), u32: state.u32.readUInt32BE(0) });");
      expect(JSON.parse(bufRes.text)).toEqual({ isBuf: true, str: "hello", u32: 258 });

      // Blocker 4: bg() after URL // and inside {...bg()} routes to bgSlot so bgRead() finds the job
      const urlBg = await exec(tmpA, "const u = 'http://localhost:9'; const j = bg('echo url_ok'); return j.id;");
      const urlRead = await exec(tmpA, `return (await bgRead(${JSON.stringify(urlBg.text)}, { waitMs: 3000 })).output.trim();`);
      expect(urlRead.isError).toBe(false);
      expect(urlRead.text).toContain("url_ok");

      const spreadBg = await exec(tmpA, "const j = { ...bg('echo spread_ok') }; return j.id;");
      const spreadRead = await exec(tmpA, `return (await bgRead(${JSON.stringify(spreadBg.text)}, { waitMs: 3000 })).output.trim();`);
      expect(spreadRead.isError).toBe(false);
      expect(spreadRead.text).toContain("spread_ok");

      // Round 3 regression: late orphaned async writes (failed mapAsync/Promise.all, setTimeout, held object ref)
      // must NEVER corrupt cached state on same or other workers; Object.defineProperty must sync across workers.
      const job = (bad: string) =>
        `state.done=[]; await mapAsync(['a','b','c'], async (f)=>{ if(f===${JSON.stringify(bad)}) throw new Error('x'); await Bun.sleep(120); state.done.push(f); }); return state.done.join();`;
      await exec(tmpA, job("a"));
      await exec(tmpA, job("none"));
      expect((await exec(tmpA, "return state.done.join();")).text).toBe("a,b,c");

      await exec(tmpA, "state.zr={}; await Promise.all([(async()=>{await Bun.sleep(120);state.zr.t='STALE'})(),Promise.reject(new Error('l'))]);");
      await exec(tmpA, "state.zr={t:'PASS'}; await Bun.sleep(240); return 1;");
      expect((await exec(tmpA, "return state.zr.t;")).text).toBe("PASS");

      await exec(tmpA, "const ref = state.zr; setTimeout(()=>{ref.t='STALE'}, 80); return ref.t;");
      await Bun.sleep(180);
      expect((await exec(tmpA, "return state.zr.t;")).text).toBe("PASS");

      await exec(tmpA, "state.zp='OLD'; setTimeout(()=>{state.zp='LATE'}, 80); return 1;");
      await exec(tmpA, "state.zp='NEW'; return 1;");
      await Bun.sleep(180);
      expect((await exec(tmpA, "return state.zp;")).text).toBe("NEW");

      await exec(tmpA, "Object.defineProperty(state,'dp',{value:42,enumerable:true,writable:true,configurable:true}); return 1;");
      const holdDp = exec(tmpA, "await Bun.sleep(180); console.log(1);");
      await Bun.sleep(30);
      const dpOther = await exec(tmpA, "return String(state.dp);");
      await holdDp;
      expect(dpOther.text).toBe("42");

      // Opus R4 NB1: partial Object.defineProperty(state, 'o', { enumerable: false }) on unread object key preserves value
      await exec(tmpA, "state.nb1 = { keep: 123 }; return 1;");
      await exec(tmpA, "Object.defineProperty(state, 'nb1', { enumerable: false }); return 1;");
      expect((await exec(tmpA, "return JSON.stringify(state.nb1);")).text).toBe('{"keep":123}');
    } finally {
      await srv.close();
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      for (const d of extraDirs) fs.rmSync(d, { recursive: true, force: true });
    }
  });
});