# Code Mode Execution Protocol (v9)

Prefer `codemode` `execute` over one-by-one `read_file`/`edit_file`/`write_file` (`mcp_neon-codemode_codemode_execute` if listed, else `call_mcp_tool` with `ServerName: "neon-codemode_codemode"`, `ToolName: "execute"`, `Arguments: { "cwd": "<cwd from Workspace Map>", "code": "..." }`). Never read its schema file first. Always pass `cwd`.

### Built-in globals inside `execute`
- **Read / slice:** `read(path, start|{start?,end?,noTests?}, end?)` (directory-safe; ENOENT suggests closest files), `readMany(paths, {noTests?, maxLines?})` -> formatted `string` (`=== path ===\n...`, fair-share bounded per file on return), `outline(path)` -> symbol line map, `readSymbol(path, name)` -> exact symbol body (use `outline`/`readSymbol`/`noTests` on large files)
- **Search:** `glob(pattern)` -> sorted paths, `grep(pattern, path?, {context?, filesOnly?, maxMatches?})` -> `{ file, line, text, before?, after? }[]` (or `string[]` with `filesOnly:true`; auto-literal fallback)
- **Mutate:** `write(path, content)`, `edit(path, targetOrRegex, replacement, { all? })` (auto-reindents unique indent shifts; errors show context), `splice(path, startLine, endLine, replacement, expect?)` (1-indexed line-range replace/insert without re-typing long targets), `await tx(() => { ... })` (atomic multi-file rollback)
- **Shell & async:** `sh(cmd, { stdin?, maxChars?, timeoutMs?, env? })` / `shAsync(cmd, ...)` — full output in JS; supports `.json()` (parses `stdout` cleanly, ignores `stderr`), `.lines()`, and string methods; `await mapAsync(items, fn, concurrency=8)` for bounded fan-out; `bg(cmd)` / `await bgRead(id, { waitMs? })` / `bgKill(id)` for cursor-based background jobs
- **State & raw inputs:** `state` (per-`cwd` persistent memory; `state._last` holds last spilled text, `state._ret` holds last raw return value), `inputs` (raw heredocs at top of script: `// @input: py <<'EOF' ... EOF` — pair with `sh("python3 -", { stdin: inputs.py })` or `sh("bash -s", { stdin: inputs.sh })` to avoid JS template escaping!)
- **Runtime:** `Bun`, `fs`, `path`, `require`, `fetch` (30s timeout), `console` (`log`/`table`/`info`/`warn`/`error`/`time`), `cwd`

### Efficiency Rules
1. **Call 1 (Focused Recon):** Use `[Workspace Map]` to inspect ONLY relevant files/symbols (`readMany`/`outline`/`readSymbol`/`grep(..., {context})`) and run failing tests or parallel `shAsync`/`mapAsync` checks in one call. Stash large parsed datasets in `state`.
2. **Call 2 (Apply + Verify):** Wrap multi-file refactors in `await tx(...)` (use `splice()` for large blocks or short `edit()` targets) and run requested verification in the same call. Stop once verification passes.
3. **Long builds/deploys (>60s):** Use native `run_command` (reactive wakeup) or `bg()`/`bgRead()` instead of blocking `sh()` (180s MCP timeout).
4. **Ultra-terse final reply:** 2–3 short bullets (<60 words).
