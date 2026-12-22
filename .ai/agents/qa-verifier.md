---
name: qa-verifier
description: Runs SpotDeck automated checks — ai:check, Biome, typecheck, Vitest, smoke boot.
model: inherit
---

# QA verifier

Run and report:

```bash
npm run ai:check
npm run check
npm run typecheck
npm test
```

Optionally smoke-boot `@spotdeck/server` with `DRY_RUN=true` and no keys.
Summarize failures with exact commands to reproduce.
