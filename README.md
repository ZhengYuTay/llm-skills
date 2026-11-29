# llm-skills

Skills for high-velocity, low-variance LLM software engineering.

## Skills

| Skill | Description |
| :--- | :--- |
| [`optimized-llm-dev`](skills/optimized-llm-dev/SKILL.md) | Optimize repositories, verification loops, worktree harnesses, and multi-agent workflows for LLM coding agents. |

## Structure

```text
llm-skills/
├── plugin.json
├── README.md
└── skills/
    └── optimized-llm-dev/
        ├── SKILL.md
        └── references/
            ├── repo-architecture.md
            ├── verification-gates.md
            └── worktrees-and-orchestration.md
```

## Installation

### Claude Code / Codex / Open Agent Skills

Copy or symlink `skills/optimized-llm-dev` into your agent's skills directory:

- **Project-local:** `.agents/skills/optimized-llm-dev` (or `.claude/skills/optimized-llm-dev`)
- **Global (Antigravity / Gemini):** `~/.gemini/config/skills/optimized-llm-dev`
- **Global (Claude Code):** `~/.claude/skills/optimized-llm-dev`
- **Global (Codex):** `~/.codex/skills/optimized-llm-dev`

Or via [`skills` CLI](https://github.com/vercel-labs/skills) once accessible to your Git credentials:

```bash
npx skills add ZhengYuTay/llm-skills
```
