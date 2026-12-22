---
# DO NOT EDIT DIRECTLY — edit in /.ai and run npm run ai:sync
description: Backend exchange adapters, engine loop, risk gates, SQLite
globs: apps/server/**/*.ts
trigger: glob
---
# Backend exchange adapters

- Implement new venues behind `IExchangeProvider`; register via `provider.factory.ts`.
- Keep Revolut X types inside `apps/server/src/providers/revolut-x/`.
- Engine tick loop: recursive `setTimeout` only — never `setInterval`.
- Every live/paper order passes `RiskManager` before submission.
- Persist orders and ticks to `data/spotdeck.sqlite` (WAL).
- Generate UUID v4 `clientOrderId` before every order; implement lost-reply lookup on POST timeout.
