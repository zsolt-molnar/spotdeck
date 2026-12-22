---
name: debug-execution
description: Traces one SpotDeck order or pair through SQLite, server logs and chart markers. Use when an order is stuck, missing, rejected, partially filled or unknown after a timeout (408), or when a fill has no chart marker.
metadata:
  triggers: "clientOrderId, stuck order, 408, ORDER_OUTCOME_UNKNOWN, post-only rejected, partial fill, missing marker"
---

# Debug execution

Diagnose read-only first. **Never resend an order whose outcome is unknown**; it may already exist on the exchange.

## 1. Collect the evidence

Start from a `clientOrderId`, or find one by pair:

```bash
Q=.ai/skills/db-hygiene/scripts/db-check.sh
$Q --sql "SELECT client_order_id, side, order_type, status, reason, reject_reason, created_at FROM orders_log WHERE pair = 'SOL/USD' ORDER BY id DESC LIMIT 20"
$Q --sql "SELECT * FROM orders_log WHERE client_order_id = '<id>'"
$Q --sql "SELECT * FROM risk_rejections WHERE pair = 'SOL/USD' ORDER BY id DESC LIMIT 20"
$Q --sql "SELECT * FROM strategy_positions WHERE pair = 'SOL/USD'"
```

`mode` is `dry_run` or `live`. Neither log is saved, so ask the user for captured output:

- **stdout:** Pino errors and exchange warnings.
- **UI log console:** `LOG` events from `bus.log`. These do not reach stdout.

Search by pair and time as well as id, because most lines do not carry the id.

## 2. Match the symptom

| Symptom | Meaning | Look at |
| --- | --- | --- |
| Only in `risk_rejections` | `RiskManager` blocked it; it never reached the exchange | `reasons` |
| In neither table | No signal, or the exchange refused it with an error | `Order skipped on` (UI log), or `Request error` (stdout) for a user's **Close** |
| `pending`, empty `exchange_order_id` | Outcome unknown (`ORDER_OUTCOME_UNKNOWN`) after 408, 5xx or a network error | `submit` in `revolut-x.provider.ts` |
| `Recovered order after POST failure` | The lost reply was found by `clientOrderId`; this is normal | Fees and fill on the row |
| `rejected`, "Post-only order would cross the book" | The price moved; no fill and no fee | Limit price against `price_ticks` |
| `cancelled` with `executed_base_amount` above 0 | Partial fill, then cancelled; the filled part counts | `settle` in `working-order-manager.ts` |
| "the exchange has no record of the order" (UI log) | Dropped after 3 empty lookups and at least 30 s | Exchange order history |

Repeated strategy rejections with the same cause are saved once per 60 seconds, so counts are a lower bound.

## 3. Missing chart marker

`toMarkers` in `apps/web/src/components/PriceChartCard.tsx` draws an order only if all of these hold:

- its pair is the active pair
- it has `averageFillPrice` and a positive `executedBaseAmount`
- it is among the orders returned by `GET /api/orders`
- it is not older than the loaded ticks (60 s of slack)

If the row meets all four, check `ORDER_EVENT` handling in `useBotSocket.ts`.

## 4. Report

State the timeline with ids and timestamps, the root cause, and what is still unproven. For a code fix, reproduce it first in Vitest with `apps/server/tests/helpers/harness.ts`, then follow `adapt-code`.
