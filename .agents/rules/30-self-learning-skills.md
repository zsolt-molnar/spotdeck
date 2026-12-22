---
# DO NOT EDIT DIRECTLY — edit in /.ai and run npm run ai:sync
description: Human-in-the-loop self-learning — propose skill updates, never apply them without approval
trigger: always_on
---
# Human-in-the-loop self-learning

## Hard constraint

NEVER auto-create, auto-edit, or auto-delete any file under `.ai/skills/`, `.ai/rules/`, `.ai/agents/`, or `.ai/context/` without explicit user confirmation. A direct user request for that specific change counts as confirmation; approval of one proposal does not cover any other change.

## When to propose a skill update or new skill

- A non-obvious exchange API quirk was discovered (e.g. undocumented Revolut X enum, rate-limit header, precision/rounding edge case).
- A recurring bug pattern or concurrency/SQLite/charting footgun was fixed and could reoccur.
- A new repeatable operational workflow or diagnostic query took multiple steps to figure out.
- Existing skill instructions are outdated, incomplete, or conflict with current code.

## Do not propose for

One-off typos, trivial refactors, temporary debugging notes, or task-specific details that will not recur.

## Required prompt format

Finish the main task first, then append this at the end of the response:

```
**Skill Proposal (approval required):**
- Action: Update `.ai/skills/<name>/SKILL.md` | Create `.ai/skills/<new-name>/SKILL.md`
- Why: <1-sentence concrete lesson/quirk discovered>
- Draft addition: <2–4 bullet summary of what will be added>
Reply "approve skill" to apply and run `npm run ai:sync`.
```

## After approval

Only after the user explicitly approves, edit the canonical file under `.ai/` (never `.cursor/` or `.agents/` directly), then run `npm run ai:sync && npm run ai:check`.
