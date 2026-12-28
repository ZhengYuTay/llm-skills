# Code Mode Execution Protocol (v11)

Prefer `codemode` `execute` over one-by-one `read_file`/`edit_file`/`write_file` (`mcp_neon-codemode_codemode_execute` if listed, else `call_mcp_tool` with `ServerName: "neon-codemode_codemode"`, `ToolName: "execute"`, `Arguments: { "cwd": "<cwd from Workspace Map>", "code": "..." }`). Never read its schema file first. Always pass `cwd`.

### Built-in globals inside `execute`
- **Read / slice:** `read(path, start|{start?,end?,around?,radius?,noTests?}, end?)` (dir-safe; ENOENT suggests closest files), `readMany(paths, {noTests?, maxLines?})` -> fair-share bounded `string`, `skeleton(pathOrPaths, {noTests?})` -> signature/type view with `Lstart-Lend` markers (5–15× smaller than `read()` on >200-line files), `outline(path)` -> symbol line map, `readSymbol(path, nameOrNames)` -> exact symbol body/bodies
- **Search:** `glob(pattern)` -> `.gitignore`-respecting sorted paths, `grep(pattern, path?, {context?, filesOnly?, maxMatches?})` -> `{ file, line, text, before?, after? }[]` (or `string[]` with `filesOnly:true`; auto-literal fallback on regex parse error)
- **Mutate:** `write(path, content)`, `edit(path, targetOrRegex, replacement, { all?, near? })` (auto-reindents unique indent shifts; `{ near: lineOrSymbol }` disambiguates duplicates), `editSymbol(path, name, replacement)`, `splice(path, startLine, endLine, replacement, expect?)`, `applyEdits([{ path, target?|symbol?|start/end, replace, near?, all?, expect? }])` (atomic multi-file batch reporting ALL mismatches before rollback), `await tx(() => { ... }, { collectErrors? })`
- **Shell & async:** `sh(cmd, { stdin?, timeoutMs?, env? })` / `shAsync(cmd, ...)` — full output in JS; `.ok`/`.code`/`.output`, `.json({allowNonZero?})` (stdout-only), `.tryJson(fallback?)`, `.lines()`, `.summary()`, and string methods; `await mapAsync(items, fn, concurrency=8)`; `bg(cmd)` / `await bgRead(id, { waitMs? })` / `bgKill(id)`
- **State & raw inputs:** `state` (per-`cwd` JSON/cloneable persistent memory; `ShResult` auto-unboxes to string; `state._last`, `state._ret`), `inputs` (standalone top-level `// @input: name <<'EOF'` closed by unindented `EOF` — use for bash/python scripts or text with backticks/`$` to avoid JS template escaping!)
- **Runtime:** `Bun`, `fs`, `path`, `require`, `fetch` (30s timeout), `console` (`log`/`table`/`info`/`warn`/`error`/`time`), `cwd`

### Efficiency Rules
1. **Call 1 (Focused Recon):** Use `[Workspace Map]` + `skeleton()`/`readSymbol()`/`read({around,radius})`/`readMany()`/`grep(..., {context})` and parallel `shAsync`/`mapAsync` checks in one call. Stash large parsed datasets in `state`.
2. **Call 2 (Apply + Verify):** Use `applyEdits(...)` or `await tx(...)` (`editSymbol()`/`splice()`/`edit(..., { near })`) and run verification with `.summary()` in the same call. Stop once verification passes.
3. **Long builds/deploys (>60s):** Use native `run_command` (reactive wakeup) or `bg()`/`bgRead()` instead of blocking `sh()` (180s MCP timeout).