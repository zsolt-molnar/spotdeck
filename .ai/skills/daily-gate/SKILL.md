---
name: daily-gate
description: Runs the quick SpotDeck quality gate (AI config drift, Biome, typecheck, scoped Vitest). Use before finishing a change, committing or handing over work.
metadata:
  triggers: "run checks, verify, before commit, is it green, quality gate"
---

# Daily gate

Run from the repo root and stop at the first failure:

```bash
npm run ai:check && npm run check && npm run typecheck
```

Then run the tests for what changed. The word after `--` filters by file name:

| Changed | Command |
| --- | --- |
| Risk rules | `npm test --workspace=@spotdeck/server -- risk-manager` |
| Order lifecycle | `npm test --workspace=@spotdeck/server -- working-orders` |
| Revolut X adapter | `npm test --workspace=@spotdeck/server -- revolut-x` |
| Paper fills | `npm test --workspace=@spotdeck/server -- paper-provider` |
| Strategy | `npm test --workspace=@spotdeck/server -- threshold-dip` |
| Routes, auth, config | `npm test --workspace=@spotdeck/server -- engine-api runtime-config` |
| `.ai/` or the sync script | `npm test --workspace=@spotdeck/server -- ai-sync` |
| Web | `npm test --workspace=@spotdeck/web` |
| `packages/shared`, or unsure | `npm test` |

- Drift in `ai:check`: run `npm run ai:sync`. Fix conflicts by hand in `.ai/`.
- Biome errors: run `npm run format`, then check again.
- `ERROR` lines in passing engine tests are expected; they test refusals. Trust the Vitest summary.
- Never skip, delete or loosen a failing test to get a green result.

Before a release or live deploy, run the full `/qa-check` workflow instead.

Report each command with pass or fail, and say what was not run.
