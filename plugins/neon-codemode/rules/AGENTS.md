# Code Mode Execution Protocol (v10)

Prefer `codemode` `execute` over one-by-one `read_file`/`edit_file`/`write_file` (`mcp_neon-codemode_codemode_execute` if listed, else `call_mcp_tool` with `ServerName: "neon-codemode_codemode"`, `ToolName: "execute"`, `Arguments: { "cwd": "<cwd from Workspace Map>", "code": "..." }`). Never read its schema file first. Always pass `cwd`.

### Built-in globals inside `execute`
- **Read / slice:** `read(path, start|{start?,end?,noTests?}, end?)` (directory-safe; ENOENT suggests closest files), `readMany(paths, {noTests?, maxLines?})` -> fair-share bounded `string`, `skeleton(pathOrPaths, {noTests?})` -> signature/type-only file view with `Lstart-Lend` markers (5–15× smaller than `read()` on large files), `outline(path)` -> symbol line map, `readSymbol(path, nameOrNames)` -> exact symbol body/bodies
- **Search:** `glob(pattern)` -> sorted paths, `grep(pattern, path?, {context?, filesOnly?, maxMatches?})` -> `{ file, line, text, before?, after? }[]` (or `string[]` with `filesOnly:true`; auto-literal fallback)
- **Mutate:** `write(path, content)`, `edit(path, targetOrRegex, replacement, { all?, near? })` (auto-reindents unique indent shifts; `{ near: lineOrSymbol }` resolves duplicate targets), `editSymbol(path, name, replacement)` (structural symbol replace), `splice(path, startLine, endLine, replacement, expect?)`, `applyEdits([{ path, target?|symbol?|start/end, replace, near?, all?, expect? }])` (atomic multi-file batch that reports ALL mismatches in one shot before rollback), `await tx(() => { ... }, { collectErrors? })`
- **Shell & async:** `sh(cmd, { stdin?, maxChars?, timeoutMs?, env? })` / `shAsync(cmd, ...)` — full output in JS; supports `.json()`, `.lines()`, `.summary()` (distills compiler/test/git-diff noise), and string methods; `await mapAsync(items, fn, concurrency=8)`; `bg(cmd)` / `await bgRead(id, { waitMs? })` / `bgKill(id)`
- **State & raw inputs:** `state` (per-`cwd` persistent memory; `state._last`, `state._ret`), `inputs` (`// @input: name <<'EOF' ... EOF` — use for bash/python scripts or code/text containing backticks/`$` to avoid JS template escaping!)
- **Runtime:** `Bun`, `fs`, `path`, `require`, `fetch` (30s timeout), `console` (`log`/`table`/`info`/`warn`/`error`/`time`), `cwd`

### Efficiency Rules
1. **Call 1 (Focused Recon):** Use `[Workspace Map]` + `skeleton()`/`readSymbol()`/`readMany()`/`grep(..., {context})` and parallel `shAsync`/`mapAsync` checks in one call. Stash large parsed datasets in `state`.
2. **Call 2 (Apply + Verify):** Use `applyEdits(...)` or `await tx(...)` (`editSymbol()`/`splice()`/`edit(..., { near })`) and run verification with `.summary()` in the same call. Stop once verification passes.
3. **Long builds/deploys (>60s):** Use native `run_command` (reactive wakeup) or `bg()`/`bgRead()` instead of blocking `sh()` (180s MCP timeout).
4. **Ultra-terse final reply:** 2–3 short bullets (<60 words).