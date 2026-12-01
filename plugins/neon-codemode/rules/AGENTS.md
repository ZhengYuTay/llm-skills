# Code Mode Execution Protocol (v7)

Use the `codemode` MCP tool `execute` directly (either direct tool `mcp_neon-codemode_codemode_execute` if listed, or `call_mcp_tool` with `ServerName: "neon-codemode_codemode"`, `ToolName: "execute"`, `Arguments: { "cwd": "<cwd from Workspace Map>", "code": "..." }`). Never read its schema file first. Always pass `cwd`.

### Built-in globals inside `execute`
- `read(path, startLine?, endLine?)` / `readMany(paths)` -> returns formatted `string` (`=== path ===\n...`, NOT an object)
- `write(path, content)` / `edit(path, targetOrRegex, replacement, { all? })` -> mutate files (errors show context lines)
- `glob(pattern)` -> sorted paths (skips `.git`/`node_modules`)
- `grep(pattern, path?)` -> `{ file, line, text }[]` (string or RegExp; auto-literal fallback)
- `sh(cmd, { maxChars?, timeoutMs? })` -> `{ code, stdout, stderr, output }` (tail-preserving truncation, default 6 KB)
- `shAsync(cmd, { maxChars?, timeoutMs? })` -> async `Promise` version for parallel `Promise.all([...])` shell/SSH/API checks
- `inputs` -> raw heredoc blocks at top of script for text with backticks, `${...}`, or backslashes:
  ```js
  // @input: body <<'EOF'
  raw verbatim text
  EOF
  ```
- `Bun`, `fs`, `path`, `require`, `cwd` (`process.cwd()` is bound to `cwd`)

### 2-Call Efficiency Rules
1. **Call 1 (Focused Recon):** Use `[Workspace Map]` to read ONLY task-relevant files via `readMany` / `grep` (and include relevant test files if refactoring). Run failing tests or parallel `shAsync` checks in the same call. Never dump unrelated files or raw logs.
2. **Call 2 (Apply + Verify):** Perform ALL edits/writes AND run the requested verification (`sh(...)`) in ONE `execute` call.
   - Keep `edit()` targets short (1–3 unique lines) or use regex/loops for mechanical multi-file edits to minimize output tokens.
   - Run ONLY requested or directly relevant checks; stop immediately once verification passes.
3. **Ultra-terse final reply:** 2–3 short bullets (<60 words).
