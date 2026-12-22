---
name: review-trades
description: Analyzes data/spotdeck.sqlite transaction history, MFE/MAE excursions, maker fill efficiency, and risk rejections, then recommends or applies evidence-based strategy and RiskManager improvements.
---

# Review trades

Follow the constraints, decision matrix and output format of the `trading-quant-specialist` agent (`.ai/agents/trading-quant-specialist.md`).

## Mode

- "analyze", "review", or no keyword: review only. Change no code or settings.
- "fix", "apply" or "improve": implement the recommendations.

## 1. Run the report

```bash
npm run quant:report -- --json
```

Optional flags: `--mode=paper|live|all`, `--since-hours=168`, `--pair=SOL/USD`. To pipe the JSON, use `npm run --silent quant:report -- --json`; the Markdown summary goes to stderr.

Never compute P&L or rates with SQLite `AVG()` or `SUM()`. Amounts are Decimal strings.

How to read it:

- `sample` gives the sample-size regime for each mode. Obey it.
- `results` are split by mode and quote currency. Never add different currencies, or paper to live.
- `null` means there is nothing to measure, not zero.
- `source: reconstructed` marks manual trades matched first-in, first-out. They are historical only, because manual trading was removed. Do not tune the strategy on them.
- Exit reason `user_close` means the user pressed **Close**. It says nothing about the exit settings.
- `winnersCaptureOfMfePct` covers the whole holding period, not only the time after the trail armed.
- `entryTimeoutRatePct` also counts entries cancelled by pausing or stopping the engine.
- Mention anything listed in `dataQuality`. Those fills are missing from P&L.

Read the current `strategyId` and parameters from `config` in `GET /api/state`. If the server is not running, read `runtime_settings` in the database; anything not saved there uses `DEFAULT_PARAMS_BY_STRATEGY[strategyId]` in `packages/shared/src/api.schemas.ts` (`DEFAULT_CONFIG` in `apps/server/src/engine/runtime-config.ts`).

Recognize all 3 regime strategies when interpreting entry reasons, excursions, and tuning knobs:

- `threshold_dip` (`dip_rebound_buy`): neutral/choppy dip & rebound — tune `lookbackMinutes`, `dipPct`, `reboundConfirmPct`, `takeProfitPct`, `trailDropPct`, `stopLossPct`, `maxHoldMinutes`.
- `bull_momentum` (`momentum_breakout_buy`): bullish EMA trend breakout — tune `fastEmaTicks`, `slowEmaTicks`, `breakoutLookbackMinutes`, `breakoutBufferPct`, `takeProfitPct`, `trailDropPct`, `stopLossPct`, `maxHoldMinutes`. Check whether entries happened before EMA warm-up or chased extended breakouts (`breakoutBufferPct` too wide vs too narrow).
- `bear_capitulation` (`capitulation_bounce_buy`): bearish capitulation bounce — tune `lookbackMinutes`, `flushDropPct`, `stabilizeTicks`, `reboundConfirmPct`, `takeProfitPct`, `trailDropPct`, `stopLossPct`, and mandatory `maxHoldMinutes` (`>= 1`). Inspect `time_stop` exit share and whether `stabilizeTicks` prevented falling-knife entries.

## 2. Inspect flagged problems

- `riskRejections` groups `RISK_REJECTED` events by cause. Strategy repeats of the same cause within 60 seconds are saved once, so counts are a lower bound.
- For details, query only the flagged rows, read-only:

```bash
sqlite3 -readonly data/spotdeck.sqlite "SELECT created_at, pair, side, reasons FROM risk_rejections ORDER BY id DESC LIMIT 20"
sqlite3 -readonly data/spotdeck.sqlite "SELECT * FROM orders_log WHERE client_order_id = '<id>'"
```

## 3. Write the Quant Diagnostic Report

1. Ledger Scorecard
2. Root-Cause Findings
3. Proposed Action Plan: (A) config changes, (B) code patches
4. Verification

Rank recommendations by expected effect and state the trade-off of each. If the evidence supports no change, say so.

## 4. Finish

- **Review only:** stop after the ranked recommendations and the exact `/api/config` JSON and diff. Wait for approval.
- **Fix:** implement the patch, add a Vitest regression test that reproduces the failure from the ledger sample, then run `npm run check`, `npm run typecheck` and `npm test`. Never change `DRY_RUN`.
