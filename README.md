# llm-skills

Skills and plugins for high-velocity, low-variance LLM software engineering.

## Skills

| Skill | Description |
| :--- | :--- |
| [`optimized-llm-dev`](skills/optimized-llm-dev/SKILL.md) | Optimize repositories, verification loops, worktree harnesses, and multi-agent workflows for LLM coding agents. |

## Plugins

| Plugin | Description |
| :--- | :--- |
| [`neon-codemode`](plugins/neon-codemode/README.md) | Local Bun Code Mode MCP server, `SessionStart` workspace map hook, and 2-call execution protocol for Antigravity (AGY) & T3 Code (~2.25× faster, -62% uncached input tokens). |

## Structure

```text
llm-skills/
├── plugin.json
├── README.md
├── plugins/
│   └── neon-codemode/
│       ├── plugin.json
│       ├── mcp_config.json
│       ├── hooks.json
│       ├── server.ts
│       ├── runner.ts
│       ├── bin/
│       │   └── bun-exec.sh
│       ├── hooks/
│       │   └── session-start.ts
│       ├── rules/
│       │   └── AGENTS.md
│       └── README.md
└── skills/
    └── optimized-llm-dev/
        ├── SKILL.md
        └── references/
            ├── repo-architecture.md
            ├── verification-gates.md
            └── worktrees-and-orchestration.md
```

## Installation

### Skills (Claude Code / Codex / Open Agent Skills / Antigravity)

Copy or symlink `skills/optimized-llm-dev` into your agent's skills directory:

- **Project-local:** `.agents/skills/optimized-llm-dev` (or `.claude/skills/optimized-llm-dev`)
- **Global (Antigravity / Gemini):** `~/.gemini/config/skills/optimized-llm-dev`
- **Global (Claude Code):** `~/.claude/skills/optimized-llm-dev`
- **Global (Codex):** `~/.codex/skills/optimized-llm-dev`

Or via [`skills` CLI](https://github.com/vercel-labs/skills) once accessible to your Git credentials:

```bash
npx skills add ZhengYuTay/llm-skills
```

### Antigravity / T3 Code Plugins

Install [`neon-codemode`](plugins/neon-codemode/README.md) (auto-installs `bun` if missing; uses `rg` for `grep()`):

```bash
agy plugin install ./plugins/neon-codemode
```

Or copy it directly into `~/.gemini/config/plugins/neon-codemode`.
