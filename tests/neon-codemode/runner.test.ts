import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import { runCode } from "../../plugins/neon-codemode/runner.ts";

let tmp: string;
let host: { stateByCwd: Map<string, Record<string, unknown>>; bgJobs: Map<string, any>; nextBgId: () => string };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ncm-unit-"));
  let seq = 0;
  host = { stateByCwd: new Map(), bgJobs: new Map(), nextBgId: () => `bg_${++seq}` };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function runOk(code: string, workdir = tmp) {
  const res = await runCode(code, workdir, host);
  if (res.isError) throw new Error(`Expected OK, got error: ${res.text}`);
  return res.text;
}

describe("neon-codemode runner", () => {
  test("read, around/radius, dir-listing, and ENOENT sibling hints", async () => {
    fs.writeFileSync(path.join(tmp, "alpha.txt"), Array.from({ length: 20 }, (_, i) => `line_${i + 1}`).join("\n") + "\n");
    const sliced = await runOk(`return read("alpha.txt", { around: 10, radius: 2 });`);
    expect(sliced).toContain("8: line_8");
    expect(sliced).toContain("12: line_12");
    expect(sliced).not.toMatch(/^1: line_1$/m);

    const dir = await runOk(`return read(".");`);
    expect(dir).toContain("alpha.txt");

    const miss = await runCode(`read("alph.txt");`, tmp, host);
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain("Did you mean");
    expect(miss.text).toContain("alpha.txt");
  });

  test("outline/readSymbol/skeleton handles TS inline object return types, Python docstrings, Rust const unsafe, Go generics, and shebang scripts", async () => {
    fs.writeFileSync(
      path.join(tmp, "sample.ts"),
      [
        "export function pair(a: number): { x: number; y: { z: string } } {",
        "  const x = a + 1;",
        "  return { x, y: { z: String(x) } };",
        "}",
        "export const arrowObj = (n: number): { ok: boolean } => {",
        "  return { ok: n > 0 };",
        "};",
      ].join("\n") + "\n"
    );
    const tsSym = await runOk(`return readSymbol("sample.ts", ["pair", "arrowObj"]);`);
    expect(tsSym).toContain("return { x, y: { z: String(x) } };");
    expect(tsSym).toContain("return { ok: n > 0 };");

    fs.writeFileSync(
      path.join(tmp, "doc.py"),
      ['def real_fn():', '    """', 'def fake_in_doc():', '    pass', '    """', '    return 42'].join("\n") + "\n"
    );
    const pyOut = await runOk(`return outline("doc.py");`);
    expect(pyOut).toContain("real_fn");
    expect(pyOut).not.toContain("fake_in_doc");

    fs.writeFileSync(path.join(tmp, "lib.rs"), "pub const unsafe fn fast_ptr() -> usize {\n  0\n}\n#[cfg(test)]\nmod tests {\n  #[test] fn t() {}\n}\n");
    const rsOut = await runOk(`return outline("lib.rs") + "\\n---\\n" + skeleton("lib.rs");`);
    expect(rsOut).toContain("fast_ptr");
    expect(rsOut).toContain("[test L4-L7");

    fs.writeFileSync(path.join(tmp, "gen.go"), "package p\ntype Box[T any] struct {\n  V T\n}\nfunc Map[T any, U any](s []T) []U {\n  return nil\n}\n");
    const goOut = await runOk(`return outline("gen.go");`);
    expect(goOut).toContain("Box");
    expect(goOut).toContain("Map");

    fs.writeFileSync(path.join(tmp, "cli-tool"), "#!/usr/bin/env bash\nhelper() {\n  cat <<'EOF'\n  { unbalanced\nEOF\n  echo ok\n}\n");
    const shOut = await runOk(`return outline("cli-tool");`);
    expect(shOut).toContain("helper");

    // GNU/BSD-style C multi-line return type + forward declaration exclusion
    fs.writeFileSync(
      path.join(tmp, "topo.c"),
      [
        "/* forward declaration must not be listed */",
        "static int",
        "forward_only(int x,",
        "             int y);",
        "",
        "fd_topo_t *",
        "fd_topob_new( void * mem,",
        "              char const * app_name ) {",
        "  return mem;",
        "}",
        "",
        "static inline ulong",
        "fd_topob_tile_uses( fd_topo_t * topo ) {",
        "  return 1;",
        "}",
      ].join("\n")
    );
    const cOut = await runOk(`return outline("topo.c");`);
    expect(cOut).toContain("fd_topob_new");
    expect(cOut).toContain("fd_topob_tile_uses");
    expect(cOut).not.toContain("forward_only");
    const cSym = await runOk(`return readSymbol("topo.c", "fd_topob_new");`);
    expect(cSym).toContain("fd_topo_t *");
    expect(cSym).toContain("return mem;");
  });

  test("parseInputBlocks supports CRLF and throws cleanly on unclosed delimiters", async () => {
    const ok = await runOk("// @input: msg <<'EOF'\r\nhello world\r\nEOF\r\nreturn inputs.msg;\r\n");
    expect(ok.trim()).toBe("hello world");

    const bad = await runCode("// @input: msg <<'EOF'\nnever closed\nreturn inputs.msg;\n", tmp, host);
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("Unclosed // @input: msg");
  });

  test("rewriteDynamicImports does not corrupt strings after postfix ++ / --", async () => {
    const out = await runOk(`let i = 1; const r = i++ / 2; const s = "a / b"; const t = "import('x')"; return t + ":" + r;`);
    expect(out.trim()).toBe("import('x'):0.5");
  });

  test("edit auto-reindent deletes cleanly on empty replacement & multi-match line numbers are exact", async () => {
    fs.writeFileSync(path.join(tmp, "del.ts"), "function a() {\n  const x = 1;\n  return x;\n}\n");
    await runOk(`edit("del.ts", "    const x = 1;", "");`);
    expect(fs.readFileSync(path.join(tmp, "del.ts"), "utf8")).toBe("function a() {\n  return x;\n}\n");

    fs.writeFileSync(path.join(tmp, "dup.ts"), "a\nb\nx\nc\nx\n");
    const dupErr = await runCode(`edit("dup.ts", "x", "y");`, tmp, host);
    expect(dupErr.isError).toBe(true);
    expect(dupErr.text).toContain("L3: x");
    expect(dupErr.text).toContain("L5: x");
  });

  test("tx() preserves binary rollback and applyEdits() collects all errors inside tx()", async () => {
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x01]);
    fs.writeFileSync(path.join(tmp, "img.bin"), bin);
    fs.writeFileSync(path.join(tmp, "a.ts"), "const a = 1;\n");
    const err = await runCode(`
      await tx(() => {
        write("img.bin", Buffer.from([1, 2, 3]));
        applyEdits([
          { path: "a.ts", target: "missing_1", replace: "x" },
          { path: "a.ts", target: "missing_2", replace: "y" },
        ]);
      });
    `, tmp, host);
    expect(err.isError).toBe(true);
    expect(err.text).toContain("collected 2 edit error(s)");
    expect(Buffer.compare(fs.readFileSync(path.join(tmp, "img.bin")), bin)).toBe(0);
  });

  test("glob respects .gitignore and grep does not downgrade regex on EACCES/IO exit 2", async () => {
    spawnSync("git", ["init"], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, ".gitignore"), "ignored_dir/\n");
    fs.mkdirSync(path.join(tmp, "ignored_dir"));
    fs.writeFileSync(path.join(tmp, "ignored_dir", "skip.rs"), "fn skip() {}\n");
    fs.writeFileSync(path.join(tmp, "keep.rs"), "fn keep() {}\n");
    const g = JSON.parse((await runOk(`return JSON.stringify(glob("**/*.rs"));`)).trim());
    expect(g).toEqual(["keep.rs"]);

    fs.writeFileSync(path.join(tmp, "match.txt"), "foo line\nbar line\n");
    const unreadable = path.join(tmp, "unreadable.txt");
    fs.writeFileSync(unreadable, "secret\n");
    fs.chmodSync(unreadable, 0o000);
    try {
      const hits = JSON.parse((await runOk(`return JSON.stringify(grep("foo|bar"));`)).trim());
      expect(hits.length).toBe(2);
    } finally {
      fs.chmodSync(unreadable, 0o644);
    }
  });

  test("sh.json({allowNonZero}), sh.tryJson(), shAsync grandchild drain, and auto-distill sets state._last", async () => {
    const out = JSON.parse(
      (await runOk(`
        const r = sh("printf '%s' '{\\\"ok\\\":false}'; exit 1");
        return JSON.stringify({
          allow: r.json({ allowNonZero: true }),
          fb: r.tryJson({ fallback: 1 }),
          okTry: sh("printf '%s' '{\\\"a\\\":2}'").tryJson(null),
        });
      `)).trim()
    );
    expect(out.allow).toEqual({ ok: false });
    expect(out.fb).toEqual({ fallback: 1 });
    expect(out.okTry).toEqual({ a: 2 });

    // Auto-distilled ShResult return populates state._last
    const bigDiff = await runOk(`return sh("python3 -c 'print(\\\"diff --git a/x b/x\\\\n\\\" + \\\"+line\\\\n\\\" * 2000)'");`);
    expect(bigDiff).toContain("state._last");
    const st = host.stateByCwd.get(fs.realpathSync(tmp)) || host.stateByCwd.get(tmp);
    expect(typeof st?._last).toBe("string");
    expect((st?._last as string).length).toBeGreaterThan(5500);
  });

  test("headTail emits cut line range hint and never emits 0 chars cut", async () => {
    fs.writeFileSync(path.join(tmp, "big.txt"), Array.from({ length: 400 }, (_, i) => `val_${i + 1}_${"z".repeat(40)}`).join("\n"));
    const out = await runOk(`return read("big.txt", 1, 400);`);
    expect(out).not.toContain("0 chars cut");
    expect(out).toMatch(/\[\.\.\.\s+\d+\s+chars\s*\/\s*~L\d+-L\d+\s+cut/);
  });

  test("glob handles **/* (no .git/node_modules), gitignored files, hidden dotfiles, ./, ../, absolute, and explicit dist/ dirs", async () => {
    spawnSync("git", ["init"], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, ".gitignore"), "src/b.gen.ts\ndist/\nnode_modules/\n");
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "dist"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "node_modules/pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(tmp, "src/b.gen.ts"), "export const b = 2;\n");
    fs.writeFileSync(path.join(tmp, "dist/bundle.js"), "console.log(1);\n");
    fs.writeFileSync(path.join(tmp, "node_modules/pkg/index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(tmp, ".github/workflows/ci.yml"), "name: ci\n");

    const all = JSON.parse((await runOk(`return JSON.stringify(glob("**/*"));`)).trim());
    expect(all.some((f: string) => f.startsWith(".git/"))).toBe(false);
    expect(all.some((f: string) => f.startsWith("node_modules/"))).toBe(false);
    expect(all).toContain("src/a.ts");

    const ts = JSON.parse((await runOk(`return JSON.stringify(glob("**/*.ts"));`)).trim());
    expect(ts).toEqual(["src/a.ts"]);

    const gh = JSON.parse((await runOk(`return JSON.stringify(glob(".github/workflows/*.yml"));`)).trim());
    expect(gh).toEqual([".github/workflows/ci.yml"]);

    const dotRel = JSON.parse((await runOk(`return JSON.stringify(glob("./src/*.ts"));`)).trim());
    expect(dotRel).toContain("./src/a.ts");

    const distJs = JSON.parse((await runOk(`return JSON.stringify(glob("dist/**/*.js"));`)).trim());
    expect(distJs).toEqual(["dist/bundle.js"]);

    const absGlob = JSON.parse((await runOk(`return JSON.stringify(glob(${JSON.stringify(path.join(tmp, "src/*.ts"))}));`)).trim());
    expect(absGlob.some((f: string) => f.endsWith("src/a.ts"))).toBe(true);

    const braceIgnored = JSON.parse((await runOk(`return JSON.stringify(glob("{src,dist}/*"));`)).trim());
    expect(braceIgnored).toContain("src/a.ts");
    expect(braceIgnored).toContain("dist/bundle.js");
  });

  test("tx() allows try/catch recovery around applyEdits()", async () => {
    fs.writeFileSync(path.join(tmp, "a.ts"), "const a = 1;\n");
    const out = await runOk(`
      return await tx(() => {
        try {
          applyEdits([{ path: "a.ts", target: "missing", replace: "x" }]);
        } catch (e) {
          edit("a.ts", "const a = 1;", "const a = 2;");
          return "recovered";
        }
      });
    `);
    expect(out).toContain("recovered");
    expect(fs.readFileSync(path.join(tmp, "a.ts"), "utf8")).toBe("const a = 2;\n");

    // Partial batch inside caught applyEdits() must roll back its own good edits too
    fs.writeFileSync(path.join(tmp, "b.ts"), "const b = 1;\n");
    await runOk(`
      await tx(() => {
        try {
          applyEdits([
            { path: "a.ts", target: "const a = 2;", replace: "const a = 99;" },
            { path: "a.ts", target: "missing_target", replace: "x" },
            { path: "b.ts", target: "const b = 1;", replace: "const b = 99;" },
          ]);
        } catch {}
      });
    `);
    expect(fs.readFileSync(path.join(tmp, "a.ts"), "utf8")).toBe("const a = 2;\n");
    expect(fs.readFileSync(path.join(tmp, "b.ts"), "utf8")).toBe("const b = 1;\n");

    // tx(..., { collectErrors: true }) with multiple failed applyEdits + edit collects all 3 errors
    const collected = await runCode(`
      await tx(() => {
        applyEdits([{ path: "a.ts", target: "nope1", replace: "x" }]);
        applyEdits([{ path: "b.ts", target: "nope2", replace: "x" }]);
        edit("a.ts", "nope3", "x");
      }, { collectErrors: true });
    `, tmp, host);
    expect(collected.isError).toBe(true);
    expect(collected.text).toContain("collected 3 edit error(s)");

    // Blocker 5: tx() snapshot error on 0200 write-only file must rethrow EACCES and NEVER delete the file
    const woPath = path.join(tmp, "wo.txt");
    fs.writeFileSync(woPath, "secret");
    fs.chmodSync(woPath, 0o200);
    try {
      const woRes = await runCode(`await tx(() => { write("wo.txt", "overwrite"); throw new Error("boom"); });`, tmp, host);
      expect(woRes.isError).toBe(true);
      expect(fs.existsSync(woPath)).toBe(true);
    } finally {
      fs.chmodSync(woPath, 0o600);
    }
    expect(fs.readFileSync(woPath, "utf8")).toBe("secret");
  });

  test("shAsync preserves late output from short background child & large state._ret preserves Array type", async () => {
    const out = await runOk(`const r = await shAsync("(sleep 0.2; echo late) & echo early"); return r.trim();`);
    expect(out).toContain("early");
    expect(out).toContain("late");

    await runOk(`return Array.from({ length: 40000 }, (_, i) => "item_" + i);`);
    const st = host.stateByCwd.get(fs.realpathSync(tmp)) || host.stateByCwd.get(tmp);
    expect(Array.isArray(st?._ret)).toBe(true);
    expect((st?._ret as unknown[]).length).toBe(40000);
  });
  test("process.exit(0) and process.exit(2) are intercepted cleanly", async () => {
    const ok = await runOk(`console.log("before"); process.exit(0); console.log("after");`);
    expect(ok).toContain("before");
    expect(ok).not.toContain("after");
    const fail = await runCode(`console.log("log1"); process.exit(2);`, tmp, host);
    expect(fail.isError).toBe(true);
    expect(fail.text).toContain("log1");
    expect(fail.text).toContain("process.exit(2)");
  });
});