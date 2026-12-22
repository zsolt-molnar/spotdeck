---
# DO NOT EDIT DIRECTLY — edit in /.ai and run npm run ai:sync
description: SpotDeck financial safety — Decimal math, Zod, Biome, no any
trigger: always_on
---
# Core financial safety

- Use `decimal.js` (`Decimal`) for all prices, balances, and sizes. Persist and transport as strings.
- Validate all external input with Zod schemas from `@spotdeck/shared`.
- Keep Biome clean: no `any`, no unused vars, format on save.
- Prefer fail-closed risk gates over optimistic fills.
- Log structured fields with Pino; never log secrets or PEM material.
