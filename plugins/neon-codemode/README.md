# neon-codemode

A lightweight, zero-dependency plugin for Antigravity (AGY), Claude Code, and T3 Code that brings OpenCode `full_codemode`-style batching using only official customization surfaces (a local stdio MCP server, a dual-host `SessionStart` hook, and a lean execution protocol).

## What's Included

- **`server.ts` + `worker.ts` + `runner.ts` (`codemode` MCP server, `v1.2.0`, concurrent warm worker pool + rev-cached IPC state):** Thin MCP stdio host with isolated JSON-RPC `stdout` (captures user `process.stdout.write`/`stderr.write` into tool output so scripts can never corrupt MCP framing) that hot-reloads local `./runner.ts` on `mtime` changes (eliminating stale-process errors across long-lived threads while keeping `state` and `bgJobs` alive). Runs async JS/TS in Bun inside a shadow-safe `{ ... }` scope with `process.chdir(cwd)`, lazy TypeScript transpilation via built-in `Bun.Transpiler`, `cwd`-relative `require()` and dynamic `import()`, a `150s` soft script deadline (below AGY's 180s MCP timeout), abort-safe `shAsync` pipe cleanup, unescaped-backtick `SyntaxError` hints, and `30s` default `fetch` timeouts:
  - **Read & structural slice:** `read(path, start|{start?,end?,around?,radius?,noTests?}, end?)` (directory-safe, `Did you mean:` sibling hints on `ENOENT`), `readMany(paths, {noTests?, maxLines?})` (fair-share bounded formatted `string`), `skeleton(pathOrPaths, {noTests?})` (signature/type-only file view with original `Lstart-Lend` markers — 4×–14× smaller than `read()` on large Rust/TS/Py files), `outline(path)` (symbol line map for Rust, TS/JS including multi-line arrows & class methods, C/C++, Go, Python), `readSymbol(path, nameOrNames)` (single or batched exact, substring, and qualified `Owner::member` / `Owner.member` symbol lookup with token-ranked suggestions)
  - **Search:** `glob(pattern)`, `grep(pattern, path?, {context?, filesOnly?, maxMatches?})` (string or `RegExp`, auto-literal `rg -F` fallback, complete per-hit `before`/`after` arrays even across adjacent matches, deduplicated compact output)
  - **Atomic mutation:** `write(path, content)`, `edit(path, targetOrRegex, replacement, { all?, near? })` (CRLF-safe, unique indent-shift auto-reindent, `{ near: lineOrSymbol }` duplicate disambiguation, whitespace-mismatch & ±3-line context diagnostics), `editSymbol(path, name, replacement)` (unambiguous structural symbol replacement with nested auto-indent), `splice(path, startLine, endLine, replacement, expect?)`, `applyEdits(ops)` (synchronous atomic multi-file batch editor that collects ALL mismatches in one pass before rolling back), `await tx(() => { ... }, { collectErrors? })` (atomic multi-file rollback on error; guards `sh`/`shAsync`/`bg` when errors are pending)
  - **Shell & async fan-out:** `sh(cmd, { stdin?, maxChars?, timeoutMs?, env? })` and `shAsync(cmd, ...)` keep full untruncated output in JS memory (up to 4 MB unless `maxChars` is set), expose `.code` / `.exitCode` / `.status` / `.ok` / `.json()` / `.lines()` / `.summary()` (and automatic distillation in `console.log(sh(...))` for noisy >5.5KB Rust/TS/Bun/Py/Go build/test logs & large `git diff`s while spilling full raw output to `state._last`) plus string methods, coerce `ShResult` in `stdin`/`write`/`edit`/`splice`, and auto-bound MCP output under 9,800 UTF-8 bytes (strictly below AGY's 10,240B ceiling); plus `await mapAsync(items, fn, concurrency=8)` and cursor-based `bg(cmd)` / `await bgRead(id, { waitMs? })` / `bgKill(id)` (ring-buffered, cleaned up on exit)
  - **Session state & raw inputs:** `state` (bounded per-`cwd` persistent object; `state._last` holds last truncated full output; `state._ret` holds last return value), OpenCode-style `// @input: name <<'EOF'` raw heredoc blocks (`inputs.<name>`)
  - **Runtime:** `Bun`, `fs`, `path`, `require`, dynamic `import()` (bound to `cwd`), `fetch` (30s timeout), `console` (`log`/`table`/`info`/`warn`/`error`/`time`), `cwd`
- **`hooks/session-start.ts` (`SessionStart` hook):** Injects a compact, cache-safe `[Workspace Map]` once at session start (full tracked file list for repos ≤65 files; directory counts + root files for monorepos; top-level listing for non-git directories).
- **`bin/bun-exec.sh`:** Hardened bootstrapper that locates `bun` across common paths (`~/.bun/bin`, Homebrew, `/usr/local/bin`). If missing, it downloads a **pinned** Bun release (`v1.4.5`) directly from GitHub Releases over HTTPS/TLS 1.2+, **verifies its hardcoded SHA-256 checksum** before extracting only the `bun` binary (never `curl | bash`), and keeps MCP JSON-RPC `stdout` clean. Set `NEON_CODEMODE_NO_AUTO_INSTALL=1` to forbid downloads entirely.
- **`rules/AGENTS.md`:** Pins the `execute` MCP call signature (eliminating lazy schema-read turns) and encodes the 2-call recon → apply+verify workflow.

## Security & Supply-Chain Guarantees

- **Zero external npm dependencies:** Pure Bun/Node built-ins only (`no package.json`, `no node_modules`), fully auditable plain TypeScript + shell.
- **No remote script execution:** Never runs `curl | bash`. Auto-install uses pinned GitHub release zips verified against hardcoded SHA-256 digests, staged inside user-private (`umask 077`) directories under `$HOME/.bun/`.
- **Private spill files:** Truncated tool outputs saved to disk are written inside a per-UID `0700` directory with `0600` file permissions.
- **Zero telemetry / zero background network calls:** `server.ts` and `hooks/session-start.ts` make no network requests of their own.

## Requirements

- `sh` and `curl` (auto-installs pinned [Bun](https://bun.sh/) if missing)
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

### Claude Code (`claude`) / T3 Code (Claude threads)

Add this repository as a Claude Code plugin marketplace and install `neon-codemode`:

```bash
claude plugin marketplace add ZhengYuTay/llm-skills
claude plugin install neon-codemode@llm-skills
```

Toggle anytime with `claude plugin disable neon-codemode@llm-skills` / `claude plugin enable neon-codemode@llm-skills`, or update with `claude plugin update neon-codemode@llm-skills`.

## Benchmark Summary (`gemini-4-neon-high`)

Measured on a frozen 4-task TypeScript/Bun suite (multi-file bugfix with noisy logs, 13-site signature refactor, 2,500-line incident log + PII audit, and escaping-heavy Markdown/heredoc feature). Every run below scored **4/4 (100%)** deterministic pass rate.

### Fresh Same-Day Head-to-Head (`agy 1.5.25`, Dec 7, 2026)

| Variant | Wall-Clock (4 tasks) | Tool Time | LLM Turns | Tool Calls | Total Input (Uncached + Cached) | Output Tokens |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock AGY `1.5.25` baseline (plugin disabled) | `283.9s` | `224.0s` | `29` | `73` | `534.3k` (`121.6k` + `412.7k`) | `19.4k` |
| `neon-codemode v0.9.7` (`agy 1.5.25`) | `156.0s` (-45%, 1.82×) | `4.5s` (-98%) | `12` (-59%) | `8` (-89%) | `195.9k` (-63%) (`80.8k` + `115.1k`) | `15.3k` (-21%) |
| `neon-codemode v1.0.0` (`agy 1.5.25`) | `148.0s` (-48%, 1.92×) | `3.8s` (-98%) | `12` (-59%) | `8` (-89%) | `191.2k` (-64%) (`67.6k` + `123.6k`) | `13.5k` (-30%) |
| `neon-codemode v1.0.1` (`agy 1.5.25`) | `139.1s` (-51%, 2.04×) | `5.1s` (-98%) | `12` (-59%) | `8` (-89%) | `188.8k` (-65%) (`54.0k` + `134.8k`) | `13.5k` (-31%) |
| `neon-codemode v1.0.2` (`agy 1.5.25`, no reply-length cap) | `170.2s` (-40%, 1.67×) | `4.3s` (-98%) | `12` (-59%) | `8` (-89%) | `196.5k` (-63%) (`72.1k` + `124.3k`) | `16.9k` (-13%) |
| **`neon-codemode v1.0.x` Mean (`n=3`, `agy 1.5.25`)** | **`152.4s` (-46%, 1.86×)** | **`4.4s` (-98%)** | **`12.0` (-59%)** | **`8.0` (-89%)** | **`192.2k` (-64%)** (`64.6k` + `127.6k`) | **`14.6k` (-25%)** |

Per-task wall-clock on `agy 1.5.25` (stock → `v0.9.7`):
- **13-site refactor (`t2`):** `115.1s` (35 tools) → `43.6s` (2 tools) — **-62%**
- **2,500-line log + code audit (`t3`):** `89.0s` (17 tools) → `43.8s` (2 tools) — **-51%**
- **Multi-file billing bugfix (`t1`):** `53.8s` (13 tools) → `41.5s` (2 tools) — **-23%**
- **Small single-feature (`t4`):** `26.1s` (8 tools) → `27.1s` (2 tools) — **+4%** wall-clock (flat on tiny tasks; still cuts turns `5 → 3` and total input `67.4k → 46.5k`)

### Conservative Multi-Run Aggregate & Historical Progression

| Variant | Pass Rate | Wall-Clock | LLM Turns | Tool Calls | Total Input | Uncached Input | Output Tokens |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Stock AGY baseline (Dec 1, 2026) | `4/4` | `347.1s` | `28` | `78` | `504.7k` | `134.3k` | `19.8k` |
| Stock AGY `1.5.25` baseline (Dec 7, 2026) | `4/4` | `283.9s` | `29` | `73` | `534.3k` | `121.6k` | `19.4k` |
| Rules + `SessionStart` only (no MCP) | `4/4` | `259.0s` | `21` | `27` | `346.4k` | `86.9k` | `14.1k` |
| Native 2-call rules only (no MCP) | `4/4` | `195.7s` | `14` | `13` | `221.1k` | `68.9k` | `16.1k` |
| **`neon-codemode v0.9.x` Mean (`n=9` runs)** | **`36/36`** | **`162.4s`** | **`12.4`** | **`8.4`** | **`199.5k`** | **`80.3k`** | **`13.7k`** |
| `neon-codemode v0.9.x` Worst-Case (`n=9`, incl. API spike) | `36/36` | `264.9s` | `14` | `10` | `225.8k` | `92.2k` | `15.3k` |

**Trade-offs & notes:**
- Stock AGY `1.5.25` sped up wall-clock by 18% vs Dec 1 (`347.1s → 283.9s`), but still uses **73 tool calls**, **29 LLM turns**, and **534.3k input tokens** — codemode's core advantage (batching round-trips and avoiding quadratic prompt re-sends) remains **-89% tools**, **-59% turns**, and **-63% total input tokens**.
- Tool output characters are higher under codemode (`50.0k` vs `37.8k` on `agy 1.5.25`) because Call 1 intentionally batches reads upfront rather than scattering dozens of tiny tool calls.
- Live production telemetry across **18,967 calls / 349 threads** (Dec 1–7, 2026): **97.03% success rate** post-`v0.9` (`11,574 / 11,928`), **3.49 ops/call** (`70.4%` multi-op), **0 AGY hard truncations** post-`v0.9` (max `9,956B` vs `10,240B` ceiling).