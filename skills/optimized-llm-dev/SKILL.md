---
name: optimized-llm-dev
description: >-
  Optimize repositories, verification loops, worktree harnesses, and multi-agent
  workflows for LLM coding agents. Use when auditing a codebase for agent
  readiness, designing AGENTS.md or seam indexes, building fast honest
  quick/full verification gates, setting up isolated worktrees with warm build
  caches, or structuring parallel subagents and diff audits.
---

# Optimized LLM Development

Engineering a repository so LLM agents ship fast, verifiable, zero-regression changes follows one principle: **cut context waste, tighten feedback loops, and isolate concurrency**. Every optimization targets a concrete bottleneck — context bloat, slow or dishonest checks, cross-agent merge collisions, or model/tool mismatch.

## Workflow

Execute these four steps in order. Each step ends on a checkable criterion.

### 1. Diagnose the bottleneck
Measure where agent turns and wall-clock time actually go before changing anything:
- **Context load**: count lines in always-loaded instructions (`AGENTS.md`/`CLAUDE.md`) and list the top 20 largest production files.
- **Verification loop**: time one edit-to-signal cycle (`check`, focused seam test, full CI gate) and check whether failures require scrolling past truncated passing logs.
- **Concurrency & isolation**: check whether agents edit a shared checkout, rebuild cold caches per branch, or collide on shared files/monoliths.
- **Review & drift**: check compiler/linter warning count, skipped/ignored test governance, and whether stale flags or duplicated config exist.

*Done when:* you have named the single highest-leverage bottleneck with a baseline number (file size, wall-clock seconds, warning count, or conflict rate).

### 2. State the 4-line contract before editing
Before modifying any file, state:
1. the exact task;
2. the owning **seam** and exact files;
3. the focused acceptance command; and
4. whether runtime behavior can change.

Edit one owning seam per PR. Keep refactoring, hygiene, and behavior changes in separate, reviewable commits.

*Done when:* every planned edit maps to one seam and has one executable acceptance command.

### 3. Apply the targeted playbook
Load only the reference file matching the active branch:

| Bottleneck branch | Disclosed reference | Primary levers |
| :--- | :--- | :--- |
| Monoliths, bloated `AGENTS.md`, hidden config, flaky tests | [`references/repo-architecture.md`](references/repo-architecture.md) | File-size budgets, generated `seam-map`, context pointers, typed config, deterministic fixtures |
| Slow feedback loops, noisy test output, dishonest skips | [`references/verification-gates.md`](references/verification-gates.md) | Two-tier `quick`/`full` gate, `PASS`/`FAIL`/`SKIP` contract, ignored-test allowlist, receipt reuse |
| Branch collisions, cold rebuilds, subagent waste, review lag | [`references/worktrees-and-orchestration.md`](references/worktrees-and-orchestration.md) | Isolated sibling worktrees, `_warm-main` CoW cache seeding, model routing, read-only Tier-1 diff audit |

*Done when:* every change in the chosen branch is wired into automation (CI, gate script, or harness) rather than left as an unenforced convention.

### 4. Verify with before/after evidence
Run the focused acceptance command first, then the repo's full gate once at PR time. Record the measured delta against Step 1's baseline, plus any `SKIP` lines honestly.

*Done when:* zero new compiler/linter warnings exist, every targeted check reports `PASS`, any remaining `SKIP` is explicitly reported, and a follow-up cleanup date or delete path exists for any temporary knob.

## Universal Invariants

Apply across every branch:

- **Single source of truth.** Put every policy, invariant, config key, and adapter in one typed location. Let the environment (`--help`, manifests, schemas) hold facts a one-command lookup already answers; put unwritten conventions, trade-offs, and traps in docs.
- **Zero-warning baseline.** Keep builds, formatters, and linters at zero warnings (`-D warnings`, `shellcheck`, strict typecheck) so agents immediately spot regressions without triaging pre-existing noise.
- **Honest verification.** A build alone proves compilation, never correctness. Never let a missing dependency report `PASS`; emit `SKIP` with the exact missing prerequisite. Never re-run a flaky gate solely to obtain a green line — diagnose and fix the nondeterminism.
- **Positive, tight guidance.** Write agent instructions as target behaviors paired with binary completion checks. Delete sentences that restate default model behavior (no-ops) and prune stale rules aggressively to prevent **sediment**.
- **Evidence before attribution.** Base performance and reliability claims on measured profiles, production histograms, or controlled A/B comparisons against a baseline — never on intuition or uncontrolled runs.
