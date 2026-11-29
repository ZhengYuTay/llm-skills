# Tight, Honest Verification Gates

An agent's reliability scales with the speed and honesty of its verification loop. Slow loops cause agents to batch risky edits; verbose logs get truncated; dishonest skips hide regressions.

## 1. Three-Speed Verification Loop

Give agents three explicit tiers and teach when to use each:

| Tier | When to run | Target latency | Scope |
| :--- | :--- | :--- | :--- |
| **Focused seam** | Every edit iteration | 2–15s | Typecheck (`cargo check`, `tsc --noEmit`) + single-seam tests |
| **`gate quick`** | Before each commit | 15–60s | Formatter, diff whitespace check, lints, docs links, file budget, fast unit/script tests |
| **`gate full`** | Once per PR before push | 2–10m | Full workspace build (`-D warnings`), all test targets, golden replays, parity, integration tests |

- **Silence passing noise**: configure test runners for failure-first output (`cargo nextest run --status-level=fail --final-status-level=fail`, `cargo test -q`, `pytest -q`, `vitest run --reporter=dot`). When 3,500 tests pass and 1 fails, the failure stays inside the tool's output window without overflowing to disk.
- **Use fast profiles for microbenchmarks/dev checks** (e.g., `--profile bench-fast` with thin LTO / fewer codegen units) instead of waiting on full fat-LTO release builds during iteration.

## 2. The Honest Output Contract

Build one canonical entry point (`scripts/gate <tier>`) that prints **one parseable summary line per step** prefixed with exactly one status token:

- `PASS <step> <metrics>` — check ran to completion and succeeded (e.g., `PASS lib-tests passed=3500 failed=0`).
- `FAIL <step> <reason> (log: <path>)` — check failed; point straight to the failure log.
- `SKIP <step> <exact reason>` — required input/service was absent (e.g., no local DB, no RPC). **Never emit `PASS` when a prerequisite is missing.**
- `NOTE <info>` — diagnostic metadata (e.g., receipt cache reuse counts, git HEAD + `dirty_paths=0`).

Print the exact `head: <sha> dirty_paths=<n>` header at gate start so every PR body cites an immutable, clean-tree receipt.

## 3. Honesty Guards Against Agent Shortcuts

Without structural guards, agents under pressure can accidentally mask failures:

- **Ignored-test allowlist**: fail the gate whenever any skipped/ignored test (`#[ignore]`, `.skip`, `@pytest.mark.skip`) is absent from a tracked allowlist file (`ignored_tests.txt`). Adding a new skip requires an explicit diff review.
- **Golden update discipline**: require an explicit `--update-golden` flag (never auto-overwrite goldens during normal test runs) and document the reason in the commit message.
- **Fixture drift check**: compare local binary/schema fixtures against upstream or mainnet reality when reachable; emit `FAIL` on stale fixtures and `SKIP` (never `PASS`) when offline.
- **Zero-skip PR reporting**: require PR descriptions to quote every `SKIP` line verbatim so reviewers know what was not exercised.

## 4. Parallel Disjoint Lanes & Receipt Caching

Make `gate full` fast enough that agents never hesitate to run it:

- **Split `gate full` into disjoint parallel lanes** that share no build locks:
  1. Primary compiler/workspace build & unit tests.
  2. Secondary crates, Python/JS tools, docs link checks, and schema/UI checks.
  3. Parity / external-fixture / integration container suites.
  Provide a `GATE_SERIAL=1` escape hatch for memory-constrained machines.
- **Content-addressed receipt reuse**: hash the relevant git tree/inputs per step into a persistent `GATE_RECEIPTS_DIR` (e.g., `~/.cache/<repo>-gate-receipts`). When `gate quick` already verified clean inputs on the same commit, `gate full` reuses those receipts automatically instead of re-running identical checks.
- **Ephemeral local service harnesses**: start disposable integration dependencies (e.g., ClickHouse/Postgres in Docker with a read-only low-memory config mounted) on dedicated loopback ports, health-check before running integration tests, and tear them down when done.
- **Never overlap two full gates** on the same host — serialize heavy full-suite runs while letting lightweight edits/reviews proceed in parallel.
