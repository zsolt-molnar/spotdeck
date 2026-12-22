---
# DO NOT EDIT DIRECTLY — edit in /.ai and run npm run ai:sync
description: SpotDeck React trading deck UI conventions
globs: apps/web/**/*.{ts,tsx}
trigger: glob
---
# Frontend trading UI

- Import domain/API/WS types only from `@spotdeck/shared`.
- Dark terminal aesthetic: `zinc-950` / `slate-900`, lucide icons.
- The UI shows the server's paper/live mode and never switches it. In live mode, engine start and **Close** position need the confirmation modal (`confirmLiveTrading`).
- Format prices, amounts and P&L with `utils/format.ts`; never render raw decimal strings.
- Sync WebSocket events into React Query cache; reconnect automatically.
- Never display or request API keys / PEM paths in the UI.
