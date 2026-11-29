# Repository Architecture for LLM Agents

Design the codebase so an agent locates the owning **seam** in one jump, reads it without truncation, and modifies it without breaking distant callers.

## 1. Module Size Budgets & Monolith Decomposition

Large files inflate context windows, trigger tool-read truncation, and create merge magnets when parallel agents run.

- **Enforce an automated `file-budget` check** in CI/gate:
  - New source/doc files: hard ceiling (e.g., `<= 1,500` lines; target `< 1,000` lines for production modules).
  - Existing monoliths (`> 2,000` lines): cap net growth per PR (e.g., `<= +250` lines) so new features land in sibling modules instead of fattening the monolith.
- **Extract tests into sibling files** (`foo_tests.rs`, `foo.test.ts`, `test_foo.py`) instead of embedding 3,000-line inline test blocks inside production files. Agents reading production code skip test tokens until they actually edit tests.
- **Split by cohesive responsibility, never arbitrary line counts**:
  - Keep a thin `mod.rs` / `index.ts` re-exporting the exact prior public surface.
  - Keep internal helpers `pub(super)` / module-private — zero accidental visibility widening.
  - Group closely related types, invariants, and helpers together (co-location).

## 2. Generated Seam Map (`seam-map.md`)

Eliminate blind repository grepping with one generated, CI-checked architectural index:

- Run a deterministic generator script (`gen_seam_map.py --write` / `--check`) that indexes production files (excluding test/fixture files):
  - Top N largest modules with exact line counts and relative links.
  - Primary types, traits/interfaces, entry points, and exact line ranges per subsystem.
- Agents read the relevant section of `seam-map.md` first and jump directly to `file:start-end` instead of scanning 15 files.
- Keep it fresh in the gate (`--check`) so line ranges stay accurate as code evolves.

## 3. Context-Pointer Discipline (`AGENTS.md` / `CLAUDE.md`)

Always-loaded instruction files spend tokens and attention on every single turn across every session.

- **Keep root `AGENTS.md` short** (ideally 80–200 lines): domain pointers, before-editing contract, durable invariants, and the one verification command.
- **Push branch-specific material behind sharp context pointers**:
  - State *what* the target doc contains and *when* to open it (one trigger per distinct branch).
  - Read giant specs/runbooks by heading/anchor only, never top-to-bottom.
- **Never cache cheap environment lookups**: directory trees, script lists, and dependency versions rot quickly and cost zero effort to inspect directly. Document *why*, unwritten invariants, and sharp traps instead.
- **Separate policy from live state**: documents describe contracts and history, never current production state. Always read live git/runtime state before acting on live systems.

## 4. Typed Configuration & Single Owning Seams

Parallel agents break systems fastest when configuration or policy is duplicated across layers.

- Route all runtime knobs through **one typed, startup-validated config struct/schema**. Reject unknown, malformed, or conflicting values fail-closed at startup; prohibit hidden ad-hoc `env::var` / `process.env` fallbacks deep inside leaf modules.
- Give every critical invariant (admission gates, sizing caps, serialization rules, auth checks) **one predicate function** called by both evaluation and execution paths, backed by named gate tests.
- Maintain a machine-checked index of active work or findings if multiple agents share long-running initiatives, keeping ownership explicit and deleting records once work ships.

## 5. Deterministic Offline Fixtures & Golden Tests

Agents iterate 10x faster when correctness is verifiable locally without network, clock, or live-service flakiness.

- Require a deterministic unit test, golden snapshot, or offline replay fixture for every behavior change.
- Pin external protocol/upstream specs as read-only reference oracles tested for exact parity against local implementations; advance pins only after the parity gate passes.
- Design tests with zero wall-clock sleeps, zero shared mutable process globals (or explicit serialization guards when process-wide metrics/logs are asserted), and ephemeral loopback ports (`127.0.0.1:0`).
