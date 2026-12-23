---
name: strategy-backtester
description: Designs and runs deterministic SpotDeck strategy replays over cached 4h and 1d candles, with Decimal bid/ask fills, next-bar-open execution, maker and taker fees, and overfitting checks. Use when backtesting, comparing parameters or validating a strategy change on history.
metadata:
  triggers: "backtest, replay, historical simulation, parameter sweep, overfitting, walk-forward"
---

# Strategy backtester

To test presets on 2 years of `1d` and `4h` history, use `quant-backtest` (`npm run backtest`). This skill is for extending that engine or writing custom replays. Build on what exists instead of writing a second engine:

- `replayPair` in `apps/server/src/backtest/backtest-engine.ts` runs one pair through the real strategy (`onCandleClose` + `onTick`), `RiskManager`, `WorkingOrderManager`, and paper exchange on cached `1d` (`1440m`) and `4h` (`240m`) candles. Metrics are in `backtest-metrics.ts` and flags in `backtest-diagnostics.ts`, both pure.
- `createRig` in `apps/server/tests/helpers/harness.ts` runs the real strategy (`daily_trend_breakout`, `daily_ma_trend`, or `swing_pullback`), `RiskManager`, `WorkingOrderManager`, and paper exchange on fake prices/candles.
- Respect strategy-specific timeframes, warm-up, and knobs when replaying:
  - `daily_trend_breakout` (`1d`): warm-up `max(breakoutDays, atrPeriod) + 1` daily bars; `breakoutDays`, `atrPeriod`, `atrExitMultiple`, `hardStopPct`.
  - `daily_ma_trend` (`1d`): warm-up `slowPeriod + confirmCloses` daily bars; `mode` (`ema_cross` | `price_vs_sma`), `fastPeriod`, `slowPeriod`, `confirmCloses`, `atrStopMultiple`.
  - `swing_pullback` (`1d` + `4h`): warm-up `trendEmaDays` daily bars + `atrPeriod + 2` 4h bars; `trendEmaDays`, `atrPeriod`, `pullbackAtrMultiple`, `stopAtrMultiple`, `targetAtrMultiple`, `maxHoldHours`.

To judge trades that already happened, use `review-trades`. To write a strategy, use `create-trading-strategy`.

## Replay rules

- **Deterministic:** same input, same output. Derive clock from bar timestamps, sort ascending, and use an in-memory SQLite database.
- **Clock:** pass `clock` to `WorkingOrderManager` and `PaperExchangeProvider`, and `now` to `RiskManager`, or timeouts, `maxHoldHours`, and cooldowns will be wrong. Settle bar-open maker probes at `placedAt` (not `placedAt + 1_000`), otherwise `openedAt` shifts 1s past bar boundaries and `maxHoldHours` `time_stop` exits miss `onCandleClose` and sell at the next bar's `candle.low`.
- **Zero look-ahead:** evaluate `onCandleClose` only on closed bars up to bar `i`, and simulate order execution at **bar `i + 1` open**. For multi-timeframe strategies (`swing_pullback`), feed `1d` bars only once `dailyBar.start + DAY_MS <= primaryBarCloseTime`.
- **Fills:** taker buys at `ask`, taker sells at `bid`; never at `mid`. A resting maker order placed at bar `i + 1` open fills at 0% only if bar `i + 1`'s low (buy) or high (sell) reaches its limit price; otherwise buys cancel after timeout and sells fall back to market at bar close.
- **Intra-bar stops & targets:** always check bar `low` (protective stops) BEFORE bar `high` (profit targets) so adverse moves are never optimistically skipped. When `candle.high` reaches `targetExitPrice`, clamp the intra-bar trigger mid to `ceilToStep(targetExitPrice, PRICE_TICK)` (not `candle.high`) so maker TP sells can fill when the bar trades higher and taker TP fills do not overshoot to the wick.
- **Drawdown %:** measure peak-to-trough percentage relative to peak total equity (re-based per segment at `c[0]`), never fixed initial capital, so spot Buy & Hold drawdowns stay bounded in `[0%, 100%]`.
- **Fees:** use `Decimal`. Maker 0 and taker 9 bps match the paper exchange; check the real account's rates.
- **Gaps:** report them. Do not interpolate prices.

Paper maker fills ignore queue position and partial fills, so maker results are optimistic. Always show a `--taker-only` run beside them.

## Overfitting checks

1. Split by time: 70% in-sample, 30% out-of-sample. Tune on the earlier part, and validate once on the later part.
2. Compare with current presets and buy-and-hold.
3. Perturb each tuned value by ~20%. If performance collapses, reject it.
4. Report how many variants were tried.
5. Follow the sample-size limits in `trading-quant-specialist`. Below 15 closed trades, do not tune.

## Report

Give the period, pairs, interval, gaps, trade count, net P&L after fees per quote currency, maximum drawdown, win rate, and maker share for both IS and OOS. Never apply parameters automatically; present exact diffs for approval.
