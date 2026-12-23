# SpotDeck — Project Instructions

SpotDeck is a modular spot crypto trading bot with a real-time Web Control Deck.
Primary exchange: **Revolut X** (`revolut_x`). Default mode: **paper / DRY_RUN**.

## Package map

| Package | Path | Role |
| --- | --- | --- |
| `spotdeck` | repo root | Workspaces, Biome, AI sync, husky |
| `@spotdeck/shared` | `packages/shared` | Domain types, Zod REST schemas, WS events |
| `@spotdeck/server` | `apps/server` | Exchange adapters, engine, risk, SQLite, Fastify + WS |
| `@spotdeck/web` | `apps/web` | React trading deck (no secrets) |

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start server + web |
| `npm run ai:sync` | Sync `.ai/` → Cursor + Antigravity targets |
| `npm run ai:check` | Verify AI config has no drift |
| `npm run format` | Biome format + fix |
| `npm run check` | Biome lint/format check |
| `npm run typecheck` | TypeScript across workspaces |
| `npm test` | Vitest |
| `npm run build` | Build all packages |
| `npm run generate-keys` | Generate Ed25519 PEM pair for Revolut X |
| `npm run quant:report` | Read-only trade ledger report (add `-- --json` for JSON) |
| `npm run backtest:fetch` | Download 2 years (`--days=730`) of `1d` & `4h` candles to `data/candles.sqlite` |
| `npm run backtest` | Replay candle-driven presets on cached `1d`/`4h` candles and flag weaknesses (add `-- --json` for JSON) |

To review trades or tune the strategy, use `/review-trades`, `/quant-backtest` or the `trading-quant-specialist` agent.

## Five Golden Invariants

1. **Never use JS `number` math for money/crypto** — always `Decimal` (`decimal.js`) and strings at API boundaries.
2. **Default `DRY_RUN=true`** — live mode is set only by `.env` plus a restart, needs valid keys, and requires `confirmLiveTrading: true` on engine start and position closes.
3. **Never import provider-specific types outside `apps/server/src/providers/<name>/`.**
4. **Never expose API keys, PEM contents, or secret paths** in logs, REST responses, or WebSocket events.
5. **Always generate a UUID v4 `clientOrderId`** before order submission for idempotency.

## Security boundary

All API keys, Ed25519 PEM signing, and order execution live strictly on `@spotdeck/server`.
`@spotdeck/web` never receives keys or PEM paths.

## AI config maintenance

Edit only under `.ai/`, then run `npm run ai:sync`. See `.ai/README.md`.

**Human-in-the-loop self-learning:** when a task reveals a reusable lesson, end the response with a **Skill Proposal** (format in `.ai/rules/30-self-learning-skills.md`).
Never create, edit, or delete `.ai/` skills, rules, agents, or context without explicit user approval.
