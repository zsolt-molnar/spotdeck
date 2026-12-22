# `.ai/`: shared AI config for Cursor and Google Antigravity

This folder is the **single source of truth** for SpotDeck coding agents. Tool folders only hold symlinks or generated files. **Never edit them directly.**

```text
.ai/
  context/project-instructions.md   # ambient repo map → AGENTS.md & GEMINI.md
  rules/*.md                        # → .cursor/rules/*.mdc + .agents/rules/*.md
  skills/<name>/SKILL.md            # → .cursor/skills + .agents/skills
  skills/<name>/scripts/            # optional helper scripts, linked with the skill
  agents/<name>.md                  # → .cursor/agents + .agents/agents (linked, or generated per tool)
  workflows/*.md                    # → .agents/workflows + .cursor/commands
  hooks/                            # shared shell hooks (Biome format, secret protect)
```

## How each tool loads it

| Tool | Instructions | Skills | Agents | Rules | Workflows / Commands | Hooks |
| --- | --- | --- | --- | --- | --- | --- |
| Cursor | `AGENTS.md` | `.cursor/skills` + `.agents/skills` | `.cursor/agents` | `.cursor/rules/*.mdc` | `.cursor/commands` | `.cursor/hooks.json` |
| Antigravity | `AGENTS.md` + `GEMINI.md` | `.agents/skills` | `.agents/agents` | `.agents/rules` | `.agents/workflows` | `.agents/hooks.json` |

`→` = relative symlink or generated file from `npm run ai:sync`.

### Cursor: load everything once

Turn off **Cursor Settings → Agents → Third-Party Imports** so skills are not listed twice.

## Workflow

| Task | Do |
| --- | --- |
| Edit instructions | `.ai/context/project-instructions.md` |
| Add/edit a rule | `.ai/rules/<name>.md` (frontmatter: `description`, optional `globs`, `alwaysApply`) |
| Add/edit a skill | `.ai/skills/<name>/SKILL.md` (frontmatter: `name` equal to the folder, one-line `description` saying what it does and when to use it, optional `metadata.triggers`) |
| Add/edit an agent | `.ai/agents/<name>.md` |
| Give an agent different frontmatter per tool | Put it in `cursor:` and `antigravity:` blocks, as in `trading-quant-specialist.md` |
| Add/edit a workflow | `.ai/workflows/<name>.md` |
| After any change | `npm run ai:sync`, then commit symlinks / generated files |
| Verify | `npm run ai:check` (also checks skill frontmatter) |

## Requirements

Symlinks need `git config core.symlinks true` (default on macOS/Linux).
