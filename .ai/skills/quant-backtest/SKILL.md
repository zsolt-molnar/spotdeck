---
name: quant-backtest
description: Validates SpotDeck candle-driven strategies and presets on 2 years of 1d and 4h historical candles, explains diagnostic flags and proposes preset or strategy fixes for approval. Use when backtesting presets, checking for overfitting, or asking whether a strategy would have made money.
metadata:
  triggers: "backtest presets, validate strategy, historical backtest, out-of-sample, overfit, tune preset"
---

# Quant backtest

Follow the **Backtest-Driven Tuning Loop** in the `trading-quant-specialist` agent (`.ai/agents/trading-quant-specialist.md`). It holds the ranking rules, the fix for each flag, and the approval gate.

## Run

```bash
npm run backtest:fetch -- --days=730
npm run --silent backtest -- --strategy=all --preset=all --days=730 --json
```

- Scope it with `--strategy=daily_trend_breakout`, `--preset=standard_20d`, `--interval=1440|240`, or `--pair=BTC/USD`. Add `--taker-only` for a cautious comparison.
- JSON goes to stdout; progress and a Markdown summary go to stderr.
- If the candle cache is empty, stale, or incomplete, ask the user to run `npm run backtest:fetch`.

## Read

- `results` are sorted best first by out-of-sample profit factor, expectancy, and drawdown.
- Each result has `inSample`, `outOfSample`, `overall`, `byPair`, and `flags`. A flag gives `code`, `severity`, `metric`, `threshold`, and `hint`.
- `null` means not measurable, not zero.
- Repeat the limits in `assumptions` when you report results.

## Finish

Show the findings table and exact diffs, then **stop for approval**. Never edit presets or strategy code before it. If no change is supported by the evidence, say so.

To review trades that already happened, use `review-trades`. To change the backtest engine, use `strategy-backtester`.
