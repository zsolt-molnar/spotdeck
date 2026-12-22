---
description: Run SpotDeck QA — ai sync, Biome, typecheck, tests, dry-run smoke boot
---

# /qa-check

1. `npm run ai:sync && npm run ai:check`
2. `npm run format` then `npm run check`
3. `npm run typecheck`
4. `npm test`
5. Smoke-boot server with `DRY_RUN=true` and blank keys (expect healthy `/api/health`)
