# Code Mode Execution Protocol (v8)

Use the `codemode` MCP tool `execute` directly (`mcp_neon-codemode_codemode_execute` if listed, else `call_mcp_tool` with `ServerName: "neon-codemode_codemode"`, `ToolName: "execute"`, `Arguments: { "cwd": "<cwd from Workspace Map>", "code": "..." }`). Never read its schema file first. Always pass `cwd`.

### Built-in globals inside `execute`
- **Read / slice:** `read(path, start|{start?,end?,noTests?}, end?)`, `readMany(paths, {noTests?})` -> formatted `string` (`=== path ===\n...`, NOT an object), `outline(path)` -> symbol line map, `readSymbol(path, name)` -> exact symbol body (use `outline`/`readSymbol`/`noTests` on large files instead of dumping 1,000+ lines)
- **Search:** `glob(pattern)` -> sorted paths, `grep(pattern, path?)` -> `{ file, line, text }[]` (string or RegExp; auto-literal fallback)
- **Mutate:** `write(path, content)`, `edit(path, targetOrRegex, replacement, { all? })` (errors show context), `await tx(() => { ... })` (atomic multi-file rollback on error)
- **Shell:** `sh(cmd, { maxChars?, timeoutMs? })` (full output in JS for `JSON.parse`/filtering; auto-bounded on return), `shAsync(cmd, ...)` for `Promise.all`, `bg(cmd)` / `await bgRead(id, { waitMs? })` / `bgKill(id)` for cursor-based background jobs
- **State & raw inputs:** `state` (per-`cwd` persistent memory across calls; `state._last` holds last truncated full output), `inputs` (raw heredocs at top of script: `// @input: body <<'EOF' ... EOF`)
- **Runtime:** `Bun`, `fs`, `path`, `require`, `cwd` (`process.cwd()` is bound to `cwd`)

### Efficiency Rules
1. **Call 1 (Focused Recon):** Use `[Workspace Map]` to inspect ONLY relevant files/symbols (`outline`/`readSymbol`/`readMany`/`grep`) and run failing tests or parallel `shAsync` checks in one call. Stash large parsed datasets in `state` instead of printing raw logs.
2. **Call 2 (Apply + Verify):** Wrap multi-file refactors in `await tx(...)` (keep `edit()` targets short or use regex/loops) and run requested verification in the same call. Stop once verification passes.
3. **Long builds/deploys (>60s):** Use native `run_command` (reactive wakeup) or `bg()`/`bgRead()` instead of blocking `sh()` (180s MCP timeout).
4. **Ultra-terse final reply:** 2–3 short bullets (<60 words).
