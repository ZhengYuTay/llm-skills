# neon-codemode

A lightweight, zero-dependency Antigravity (AGY) plugin that brings OpenCode `full_codemode`-style batching to AGY and T3 Code using only official customization surfaces (a local stdio MCP server, a `SessionStart` hook, and a lean `AGENTS.md` rule).

## What's Included

- **`server.ts` (`codemode` MCP server):** Single `execute` tool running async JS/TS in Bun with `process.chdir(cwd)` bound per call and built-in:
  - `read(path, startLine?, endLine?)`, `readMany(paths)` (formatted `string`), `write(path, content)`
  - `edit(path, targetOrRegex, replacement, { all? })` with whitespace-mismatch & ±3-line context diagnostics
  - `glob(pattern)`, `grep(pattern, path?)` (string or `RegExp`, auto-literal `rg -F` fallback)
  - `sh(cmd, { maxChars?, timeoutMs? })` (6 KB default, 30/70 head-tail) and `shAsync(cmd, ...)` for `Promise.all` parallel shell/SSH/API checks
  - OpenCode-style `// @input: name <<'EOF'` raw heredoc blocks (`inputs.<name>`)
  - `Bun`, `fs`, `path`, `require`, `cwd`
- **`hooks/session-start.ts` (`SessionStart` hook):** Injects a compact, cache-safe `[Workspace Map]` once at session start (full tracked file list for repos ≤65 files; directory counts + root files for monorepos; top-level listing for non-git directories).
- **`bin/bun-exec.sh`:** Hardened bootstrapper that locates `bun` across common paths (`~/.bun/bin`, Homebrew, `/usr/local/bin`). If missing, it downloads a **pinned** Bun release (`v1.4.5`) directly from GitHub Releases over HTTPS/TLS 1.2+, **verifies its hardcoded SHA-256 checksum** before extracting only the `bun` binary (never `curl | bash`), and keeps MCP JSON-RPC `stdout` clean. Set `NEON_CODEMODE_NO_AUTO_INSTALL=1` to forbid downloads entirely.
- **`rules/AGENTS.md`:** Pins the `execute` MCP call signature (eliminating lazy schema-read turns) and encodes the 2-call recon → apply+verify workflow.

## Security & Supply-Chain Guarantees

- **Zero external npm dependencies:** Pure Bun/Node built-ins only (`no package.json`, `no node_modules`), fully auditable in ~450 lines of plain TypeScript + shell.
- **No remote script execution:** Never runs `curl | bash`. Auto-install uses pinned GitHub release zips verified against hardcoded SHA-256 digests, staged inside user-private (`umask 077`) directories under `$HOME/.bun/`.
- **Private spill files:** Truncated tool outputs saved to disk are written inside a per-UID `0700` directory with `0600` file permissions.
- **Zero telemetry / zero background network calls:** `server.ts` and `hooks/session-start.ts` make no network requests of their own.

## Requirements

- `sh` and `curl` (auto-installs [Bun](https://bun.sh/) if missing)
- [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg` on `PATH`, used by `grep()`)

## Installation

### Antigravity CLI (`agy`) / T3 Code

Clone this repository and install the plugin directly:

```bash
agy plugin install ./plugins/neon-codemode
```

Or copy/symlink it into your global Antigravity plugins directory (shared with T3 Code when symlinked):

```bash
cp -R plugins/neon-codemode ~/.gemini/config/plugins/neon-codemode
```

Verify installation:

```bash
agy plugin list
```

Toggle anytime with `agy plugin disable neon-codemode` / `agy plugin enable neon-codemode`.

## Benchmark Summary (Gemini 4 Neon High)

Measured across a 4-task TypeScript/Bun suite (multi-file bugfix with noisy logs, 13-site signature refactor, 2,500-line incident log + PII audit, and escaping-heavy Markdown/heredoc feature), 100% deterministic pass rate across all runs:

| Variant | Wall-Clock (4 tasks) | LLM Turns | Tool Calls | Uncached Input | Output Tokens |
| :--- | ---: | ---: | ---: | ---: | ---: |
| Stock AGY baseline | `347.1s` | `28` | `78` | `134.3k` | `19.8k` |
| Rules + `SessionStart` only (no MCP) | `195.7s` (-44%) | `14` | `13` | `68.9k` | `16.1k` |
| `neon-codemode` v0.6.0 (2-trial avg) | `154.1s` (-56%, 2.25×) | `13.5` | `9.5` | `50.5k` (-62%) | `12.7k` (-36%) |
| **`neon-codemode` v0.7.0 (prod-hardened)** | **`156.7s` (-55%, 2.22×)** | **`13`** | **`9`** | **`57.9k` (-57%)** | **`12.2k` (-39%)** |
