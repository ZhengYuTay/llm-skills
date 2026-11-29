# Isolated Worktrees, Warm Caches & Multi-Agent Orchestration

Running multiple LLM agents in parallel breaks down fast if they share a checkout, rebuild gigabytes from scratch, or burn flagship-model tokens on grep work. Structure workspace isolation and delegation mechanically.

## 1. Isolated Sibling Worktrees

- **Leave the primary repository checkout untouched**; never run `git stash` (git stashes are repository-wide and corrupt concurrent agents' work).
- **Place worktrees outside the repo root** (e.g., `~/.worktrees/<repo>/<slug>`). Nesting worktrees inside the main repo breaks tools that walk parent directories (`Cargo.toml`, `package.json`, `pyproject.toml`, `.eslintrc`).
- **Branch fresh off `origin/main`** for every independent task via one idempotent helper script (`mkwt.sh <dir> <branch> origin/main`).
- **Detach HEAD before handoff**: when a separate agent or PR automation checks out the pushed branch in its own worktree, detach HEAD in the authoring worktree (`git checkout --detach HEAD`) immediately after `git push` so git never rejects the checkout with "branch already used by worktree".
- **Clean up deterministically after merge**: remove submodules/nested dirs cleanly, run `git worktree remove --force <dir>`, and refresh `_warm-main`.

## 2. Zero-Copy Build-Cache Seeding (`_warm-main`)

Cold rebuilds kill parallel worktree velocity. Solve it once at the filesystem layer:

1. Maintain one clean, detached `_warm-main` worktree synced to `origin/main` with up-to-date compiled artifacts (`target/`, `.venv/`, build caches).
2. When `mkwt.sh` creates a new worktree, clone build directories with copy-on-write (zero extra disk blocks, near-instant):
   - macOS (APFS): `cp -cR "$_WARM/target" "$WT/target"`
   - Linux (Btrfs/XFS): `cp --reflink=auto -a "$_WARM/target" "$WT/target"`
3. Attach local git submodules at the exact pinned commit SHA (`git ls-tree HEAD <submodule>`) from `_warm-main` instead of re-cloning over the network.

Result: every fresh worktree compiles incremental deltas in seconds instead of waiting minutes for cold dependency builds.

## 3. Disjoint Ownership & Conflict Prevention

- **Partition parallel agents by seam/directory**: keep hygiene, refactoring, and tooling agents 100% disjoint from active feature or performance hot-path files.
- **Verify mergeability against fresh `origin/main` before pushing**:
  ```bash
  git fetch origin main
  git merge-tree --write-tree origin/main HEAD >/dev/null
  ```
  If `origin/main` touched overlapping files, rebase and re-run verification before opening the PR.
- **Avoid shared-file merge magnets**: only touch generated index files (like `seam-map.md`) in PRs that actually alter indexed production files; keep test-only PRs strictly scoped to test files.

## 4. Model Routing & Pre-Seeded Subagent Briefs

Match model capability and tool permissions to the job:

| Task class | Model tier | Sandbox / Tools |
| :--- | :--- | :--- |
| Codebase search, log/SQL queries, PR creation boilerplate | Fast / low-cost (`haiku`, `flash`, `mini`) | Read-only or minimal shell |
| Focused single-seam implementation & tests | Standard / strong coding model | Isolated worktree |
| Architecture, concurrency, lock/unsafe/math/money paths, hard bugs | Flagship / deep-reasoning model | Full verification access |

- **Pre-seed every subagent brief** with: exact worktree path, exact file paths + line numbers, the owning seam, explicit non-goals (files not to touch), the exact verification command, and the expected output format.
- **Batch and react, never poll**: issue independent reads/edits in parallel, run slow builds/subagents asynchronously, and wait for completion wakeups instead of running `sleep` loops.

## 5. Single-Pass Read-Only Tier-1 Diff Audit

Before running an expensive full test suite on non-trivial diffs, dispatch a **read-only code-only audit subagent** (zero `cargo`/`git`/build commands) against the exact diff and touched files:

- **What it checks in seconds**:
  - Semantic equivalence on refactors (operator precedence, short-circuit order, drop/lock order, slice bounds).
  - Ownership/lifetime traps (use-after-move, leftover `unused_mut`, redundant borrows).
  - Unintended visibility widening (`pub` leaking internals), dead code, and formatting churn on untouched files.
  - Money, auth, signing, wire-codec, concurrency, and invariant preservation.
- **Block only on real defects**: runtime bugs, invariant/security/data-loss issues, compiler/linter failures, or missing critical tests — never nitpick style preferences.
- **Fix small audit findings yourself** immediately rather than spawning another round-trip delegate, then verify cleanly before running `gate full`.

## 6. Evidence-Driven Iteration & Anti-Sediment Discipline

- Every optimization or experimental flag declares: **one metric** it must move, **one decision window**, and **one delete path**. Delete unused flags past their decision date instead of leaving them parked behind dead conditionals.
- Judge A/B experiments strictly against a concurrent **control baseline**, and verify first that the deployed artifact actually reads the new knob (via a moved metric or startup attestation log).
- Cap autonomous exploration with explicit guardrails: canary on one instance first, bounded blast radius / bleed cap, automated stop rule, audit log entry, and instant rollback path.
