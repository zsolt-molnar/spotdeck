---
name: adapt-code
description: Guards everyday SpotDeck code changes with provider and strategy boundaries, Decimal math, DRY_RUN safety and targeted tests. Use when fixing or refactoring existing server, engine, strategy or shared code.
metadata:
  triggers: "fix, refactor, change engine, change strategy, change provider, Decimal"
---

# Adapt code

For new features use the specific skill instead: `exchange-adapter-scaffolder`, `create-trading-strategy`, `risk-policy-builder`, `api-ws-contract-sync` or `ui-terminal-components`.

## Boundaries

- **Provider:** exchange-specific types and quirks stay in `apps/server/src/providers/<name>/`. The engine sees only `IExchangeProvider`.
- **Strategy:** `onTick` only proposes a signal. Holdings change only in the order callbacks, after a confirmed fill.
- **Orders:** every order goes through `RiskManager.check`, then `WorkingOrderManager`. Do not call `place*Order` from anywhere else.
- **Queue:** ticks, position closes and cancels run one at a time in `BotEngine.enqueue`. Do not call `enqueue` from inside a queued task; it deadlocks.

## Rules

- Use `d`, `dStr`, `floorToStep` and `ceilToStep` from `apps/server/src/utils/decimal.ts`. No `Number()`, `parseFloat` or `+` on money.
- Create the UUID v4 `clientOrderId` before submitting, and keep it across retries.
- Never change `DRY_RUN`, weaken `confirmLiveTrading`, or edit `.env`.
- A new database column must be nullable or have a default, and must be added to `ORDER_COLUMNS_ADDED` in `sqlite.ts`, so existing databases migrate.

## Steps

1. Write a failing test for a bug before fixing it.
2. Make the smallest change that fixes it.
3. Run the matching test file, for example `npm test --workspace=@spotdeck/server -- working-orders`.
4. If you touched `.ai/`, run `npm run ai:sync`.
5. Finish with `daily-gate`.
