---
name: strategy-backtester
description: Designs and runs deterministic SpotDeck strategy replays over saved ticks or candles, with Decimal bid/ask fills, maker and taker fees and overfitting checks. Use when backtesting, comparing parameters or validating a strategy change on history.
metadata:
  triggers: "backtest, replay, historical simulation, parameter sweep, overfitting, walk-forward"
---

# Strategy backtester

**There is no backtest command yet.** Build on what exists instead of writing a second engine:

- `createRig` in `apps/server/tests/helpers/harness.ts` runs the real strategy (`threshold_dip`, `bull_momentum`, or `bear_capitulation`), `RiskManager`, `WorkingOrderManager` and paper exchange on fake prices.
- `price_ticks` holds bid and ask, but only for the last 14 days and only while the engine was running. Export ticks you want to keep.
- Respect strategy-specific warm-up and knobs when replaying:
  - `threshold_dip`: warm-up 3 ticks; `lookbackMinutes`, `dipPct`, `reboundConfirmPct`.
  - `bull_momentum`: warm-up `slowEmaTicks` ticks (`fastEmaTicks < slowEmaTicks`) plus prior `breakoutLookbackMinutes` samples for `rollingHigh` and `breakoutBufferPct`. Seed history before the evaluation window so EMA warm-up is not distorted.
  - `bear_capitulation`: warm-up 3 ticks; `lookbackMinutes`, `flushDropPct`, `stabilizeTicks`, `reboundConfirmPct`, and mandatory `maxHoldMinutes` (`>= 1`) time-stop.

To judge trades that already happened, use `review-trades`. To write a strategy, use `create-trading-strategy`.

## Replay rules

- **Deterministic:** same input, same output. Take the time from the tick, sort by `ts`, seed any randomness, and use an in-memory database.
- **Known clock gap:** some order timestamps, and defaults in `RiskManager` and `WorkingOrderManager`, use `Date.now()`. Use Vitest fake timers set to each tick's time, or timeouts and cooldowns will be wrong.
- **No look-ahead:** decide on tick N using ticks up to N only. A candle signal may trade from the next candle.
- **Fills:** taker buys at `ask`, taker sells at `bid`; never at `mid`. A resting maker order fills only when the opposite side reaches its price.
- **Candles:** the order of high and low is unknown. If both the stop and the target were hit, assume the stop. Add an explicit spread assumption.
- **Fees:** use `Decimal`. Maker 0 and taker 9 bps match the paper exchange; check the real account's rates.
- **Gaps:** report them. Do not interpolate prices.

Paper maker fills ignore queue position and partial fills, so maker results are optimistic. Always show a taker-only run beside them.

## Overfitting checks

1. Split by time: tune on the earlier part, and run the later part once at the end.
2. Compare with the current parameters and with doing nothing.
3. Move each tuned value by about 20%. If the result collapses, reject it.
4. Report how many combinations were tried.
5. Follow the sample-size limits in the `trading-quant-specialist` agent. Below 15 closed trades, do not tune.

## Report

Give the period, pairs, gaps, trade count, net P&L after fees per quote currency, maximum drawdown, win rate and maker share, for both halves. Never apply parameters automatically; give the exact `/api/config` JSON for approval.
