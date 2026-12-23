# SpotDeck — Strategies, Presets & 2-Year Backtest Report

- **Generated:** 2026-12-23
- **Trade ledger (`data/spotdeck.sqlite`):** 0 closed trades (`dry_run`: 0, `live`: 0, no open inventory)
- **Configuration:** 3 strategies, 5 active presets (2 retired: `fast_10d`, `trend_pullback_4h`)

**Bottom line:** 4 of 5 presets made money in the backtest and `deep_swing_4h` lost. Only `sma_50_filter` is convincing enough to paper trade. Nothing is proven outside the backtest.

---

## 1. Strategies

All strategies are **long-only spot** (no leverage, no shorting, no martingale) and evaluate signals on closed candles.

| Strategy ID | Timeframes | Entry logic | Exit logic |
| --- | --- | --- | --- |
| `daily_trend_breakout` | `1d` | Buys when the daily close is strictly above the prior `breakoutDays` high. | Tracks the highest close since entry and sells on a daily close below `highestClose - atrExitMultiple * ATR(atrPeriod)`. Optional intrabar `hardStopPct` market stop (`0` = disabled in all presets). |
| `daily_ma_trend` | `1d` | `ema_cross`: buys when `EMA(fastPeriod)` crosses above `EMA(slowPeriod)` for `confirmCloses` closes.<br>`price_vs_sma`: buys when the daily close is above `SMA(slowPeriod)` for `confirmCloses` closes. | `ema_cross`: sells when the fast EMA is below the slow EMA for `confirmCloses` closes.<br>`price_vs_sma`: sells when the daily close is below `SMA(slowPeriod)` for `confirmCloses` closes.<br>Optional `atrStopMultiple` intrabar stop (`0` = disabled in all presets). |
| `swing_pullback` | `1d` + `4h` | Arms only when the `1d` close is above `EMA(trendEmaDays)`. On a `4h` close, buys after a pullback of at least `pullbackAtrMultiple * ATR` from the prior `atrPeriod`-bar high, followed by a bullish reversal candle (`close > open` and `close > previous close`). | First to hit, checked on `4h` closes and on ticks:<br>1. `stop_loss`: `entry - stopAtrMultiple * ATR` (market)<br>2. `time_stop`: `maxHoldHours` elapsed (market)<br>3. `target_take_profit`: `entry + targetAtrMultiple * ATR` (maker-preferred) |

---

## 2. Presets

All presets watch `BTC/USD`, `ETH/USD` and `SOL/USD` and share these execution settings: `executionMode: maker_prefer`, `estimatedTakerFeeBps: 9`, `makerEntryTimeoutSec: 40`, `makerExitTimeoutSec: 25`.

| Preset ID | Label | Strategy | Default? | Max spread / cooldown | Key parameters |
| --- | --- | --- | --- | --- | --- |
| `standard_20d` | Standard 20d | `daily_trend_breakout` | Yes | 0.25% / 60s | `breakoutDays: 20`, `atrPeriod: 14`, `atrExitMultiple: 3.0`, `hardStopPct: 0` |
| `slow_40d` | Slow 40d | `daily_trend_breakout` | No | 0.25% / 60s | `breakoutDays: 40`, `atrPeriod: 14`, `atrExitMultiple: 3.0`, `hardStopPct: 0` |
| `ema_20_50` | EMA 20/50 Cross | `daily_ma_trend` | Yes | 0.25% / 60s | `mode: ema_cross`, `fastPeriod: 20`, `slowPeriod: 50`, `confirmCloses: 1`, `atrStopMultiple: 0` |
| `sma_50_filter` | SMA 50 Filter | `daily_ma_trend` | No | 0.25% / 60s | `mode: price_vs_sma`, `slowPeriod: 50`, `confirmCloses: 1`, `atrStopMultiple: 0` |
| `deep_swing_4h` | Deep Swing 4h | `swing_pullback` | Yes | 0.30% / 90s | `trendEmaDays: 50`, `atrPeriod: 14`, `pullbackAtrMultiple: 2.8`, `stopAtrMultiple: 1.5`, `targetAtrMultiple: 3.5`, `maxHoldHours: 72` |

### Retired presets

| Preset | Strategy | Net, maker / taker-only | Why it was removed |
| --- | --- | ---: | --- |
| `fast_10d` | `daily_trend_breakout` | -$96.01 / -$104.35 | Whipsawed; lost money on all 3 pairs |
| `trend_pullback_4h` | `swing_pullback` | -$175.53 / -$222.37 | Overtraded with a high stop-out rate |

### Market regime advisor

Read-only advice on the deck, based on 24h of 15m candles. It never changes the engine configuration.

| Detected regime | Recommended strategy | Recommended preset | Note |
| --- | --- | --- | --- |
| `bearish_flush` | `daily_ma_trend` | `sma_50_filter` | Stays in cash below SMA50 |
| `bullish`, pullback of 0.75% or less | `daily_trend_breakout` | `slow_40d` | |
| `bullish`, pullback over 0.75% | `daily_trend_breakout` | `standard_20d` | |
| `low_vol` | `daily_ma_trend` | `ema_20_50` | |
| `choppy` (catch-all) | `swing_pullback` | `deep_swing_4h` | **Recommends a losing preset** |

---

## 3. Backtest setup

- **Window:** 2024-12-23 08:00 UTC to 2026-12-23 00:00 UTC (730 days, common to the `1d` and `4h` runs)
- **Split (70/30 by trade close time):**
  - In-sample (IS): 2024-12-23 08:00 to 2026-05-18 02:24 UTC
  - Out-of-sample (OOS): 2026-05-18 02:24 to 2026-12-23 00:00 UTC
- **Capital:** $100 per pair, $300 maximum deployed. Pairs are replayed independently.
- **Data:** Coinbase `1d` (native, no gaps) and `4h` (aggregated from `1h`, one 240-minute gap) as a proxy for Revolut X
- **Execution:**
  - Signals are evaluated on candle close and filled at the next bar open (no lookahead)
  - Spread 0.05%
  - Maker-prefer: 0 bps maker, 9 bps taker. Maker fills are optimistic: they ignore queue position.
  - Taker-only stress test: 9 bps on every entry and exit
  - Intrabar checks look at the bar low before the bar high; take-profit fills are clamped to the target
  - Drawdown % is measured against the running equity peak
- **Buy & Hold, equal weight BTC/ETH/SOL:**

| Window | Overall | Max drawdown | IS | OOS |
| --- | ---: | ---: | ---: | ---: |
| `1d` | -57.47% | 70.84% | -37.05% | -31.55% |
| `4h` | -56.58% | 72.05% | -35.83% | -31.55% |

---

## 4. Results over 2 years ($300 deployed)

Ranked by overall net profit. PF = profit factor (gross profit divided by gross loss).

### Maker-prefer

| Preset | Trades (W/L) | Win % | Net $ | Net % | PF | Expectancy $ | Max DD | Fees $ | Maker % | Avg hold |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `sma_50_filter` | 56 (13/43) | 23.2 | +135.06 | +45.02 | 1.95 | +2.41 | $133.15 (28.23%) | 0.00 | 100.0 | 17.1d |
| `slow_40d` | 18 (8/10) | 44.4 | +40.60 | +13.53 | 1.47 | +2.26 | $94.36 (26.05%) | 0.00 | 100.0 | 33.7d |
| `ema_20_50` | 19 (6/13) | 31.6 | +25.68 | +8.56 | 1.25 | +1.35 | $136.83 (33.18%) | 0.00 | 100.0 | 43.3d |
| `standard_20d` | 25 (11/14) | 44.0 | +10.63 | +3.54 | 1.07 | +0.43 | $150.31 (39.85%) | 0.00 | 100.0 | 34.6d |
| `deep_swing_4h` | 250 (102/148) | 40.8 | -93.17 | -31.06 | 0.79 | -0.37 | $145.02 (46.84%) | 18.53 | 58.2 | 1.7d |

### Taker-only stress test

| Preset | Trades | Net $ | Net % | PF | Expectancy $ | Max DD | Fees $ | Change vs maker $ |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `sma_50_filter` | 56 | +124.34 | +41.45 | 1.83 | +2.22 | $139.08 (29.75%) | 10.20 | -10.72 |
| `slow_40d` | 18 | +37.20 | +12.40 | 1.43 | +2.07 | $96.00 (26.58%) | 3.27 | -3.40 |
| `ema_20_50` | 19 | +22.05 | +7.35 | 1.21 | +1.16 | $138.88 (33.75%) | 3.44 | -3.63 |
| `standard_20d` | 25 | +5.95 | +1.98 | 1.04 | +0.24 | $153.09 (40.74%) | 4.51 | -4.68 |
| `deep_swing_4h` | 250 | -116.61 | -38.87 | 0.74 | -0.47 | $158.40 (51.45%) | 44.92 | -23.44 |

`deep_swing_4h` exits (maker-prefer): 128 `stop_loss` (51.2%), 81 `time_stop` (32.4%), 41 `target_take_profit` (16.4%). All daily presets exited only through their trend exit.

---

## 5. In-sample vs out-of-sample

### Maker-prefer

| Preset | IS trades | IS win % | IS net $ | IS net % | IS PF | IS DD % | OOS trades | OOS win % | OOS net $ | OOS net % | OOS PF | OOS DD % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `sma_50_filter` | 44 | 20.5 | +39.22 | +13.07 | 1.31 | 26.43 | 12 | 33.3 | +95.84 | +31.95 | 7.74 | 9.99 |
| `slow_40d` | 14 | 35.7 | -27.10 | -9.03 | 0.67 | 24.60 | 4 | 75.0 | +67.71 | +22.57 | 31.91 | 10.07 |
| `ema_20_50` | 10 | 30.0 | +16.02 | +5.34 | 1.24 | 27.49 | 9 | 33.3 | +9.66 | +3.22 | 1.27 | 14.69 |
| `standard_20d` | 20 | 35.0 | -63.48 | -21.16 | 0.57 | 37.00 | 5 | 80.0 | +74.11 | +24.70 | 16.63 | 10.13 |
| `deep_swing_4h` | 170 | 35.9 | -124.36 | -41.45 | 0.65 | 43.27 | 80 | 51.3 | +31.19 | +10.40 | 1.36 | 7.48 |

### Taker-only

| Preset | IS net $ | IS net % | IS PF | OOS net $ | OOS net % | OOS PF |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sma_50_filter` | +30.96 | +10.32 | 1.23 | +93.37 | +31.12 | 6.93 |
| `slow_40d` | -29.64 | -9.88 | 0.65 | +66.84 | +22.28 | 29.25 |
| `ema_20_50` | +14.15 | +4.72 | 1.21 | +7.90 | +2.63 | 1.22 |
| `standard_20d` | -67.07 | -22.36 | 0.55 | +73.02 | +24.34 | 15.79 |
| `deep_swing_4h` | -138.78 | -46.26 | 0.62 | +22.17 | +7.39 | 1.25 |

---

## 6. Per pair ($100 each, 2 years)

Buy & Hold: BTC/USD -49.37%, ETH/USD -54.80%, SOL/USD -68.23% (`1d` window).

### Maker-prefer (trades / net $ / PF / max DD)

| Preset | BTC/USD | ETH/USD | SOL/USD |
| --- | --- | --- | --- |
| `sma_50_filter` | 24 / +26.20 / 1.76 / 22.9% | 11 / +107.82 / 4.32 / 21.4% | 21 / +1.05 / 1.01 / 59.9% |
| `slow_40d` | 6 / +10.92 / 1.75 / 21.9% | 6 / +34.36 / 1.89 / 38.8% | 6 / -4.67 / 0.86 / 29.9% |
| `ema_20_50` | 6 / -4.63 / 0.81 / 31.3% | 4 / +57.36 / 4.07 / 30.0% | 9 / -27.05 / 0.54 / 54.0% |
| `standard_20d` | 8 / +9.16 / 1.36 / 25.9% | 8 / +13.47 / 1.20 / 54.4% | 9 / -12.01 / 0.79 / 43.3% |
| `deep_swing_4h` | 99 / -31.40 / 0.77 / 35.3% | 83 / -24.58 / 0.83 / 54.9% | 68 / -37.19 / 0.76 / 73.2% |

### Taker-only (net $)

| Preset | BTC/USD | ETH/USD | SOL/USD |
| --- | ---: | ---: | ---: |
| `sma_50_filter` | +21.83 | +105.63 | -3.12 |
| `slow_40d` | +9.82 | +33.21 | -5.83 |
| `ema_20_50` | -5.70 | +56.53 | -28.78 |
| `standard_20d` | +7.70 | +12.00 | -13.75 |
| `deep_swing_4h` | -39.07 | -33.21 | -44.33 |

---

## 7. Diagnostic flags (maker-prefer)

| Preset | Flag | Metric vs limit |
| --- | --- | --- |
| `sma_50_filter` | `KNIFE_CATCHING` (HIGH) | Max DD 28.23% (> 25%) |
| `slow_40d` | `KNIFE_CATCHING` (HIGH) | Max DD 26.05% (> 25%) |
| `ema_20_50` | `KNIFE_CATCHING` (HIGH) | Max DD 33.18% (> 25%) |
| `standard_20d` | `NEGATIVE_EXPECTANCY` (MEDIUM) | PF 1.07 (< 1.15) |
| `standard_20d` | `KNIFE_CATCHING` (HIGH) | Max DD 39.85% (> 25%) |
| `deep_swing_4h` | `NEGATIVE_EXPECTANCY` (HIGH) | Expectancy -$0.37 (<= 0), PF 0.79 (< 1.15) |
| `deep_swing_4h` | `FEE_DRAG` (MEDIUM) | Maker fill ratio 58.2% (< 60%) |
| `deep_swing_4h` | `KNIFE_CATCHING` (HIGH) | Stop exits 51.2% (> 40%), max DD 46.84% (> 25%) |

Every preset exceeds the 25% drawdown limit, though all stayed well below Buy & Hold.

---

## 8. Verdicts

| Preset | Verdict | Why |
| --- | --- | --- |
| `sma_50_filter` | **Paper trade** | Positive in IS and OOS over 56 trades, and still +$124 (PF 1.83) taker-only. |
| `slow_40d` | **Watch** | +$41 (PF 1.47) with the lowest drawdown (26%), but negative in IS and only 4 OOS trades. |
| `ema_20_50` | **Weak** | Positive in IS and OOS, but all the profit comes from 4 ETH trades; BTC and SOL lose. |
| `standard_20d` | **Do not run as-is** | About break-even (+$6 taker-only), -21% in IS and 40% max drawdown. |
| `deep_swing_4h` | **Do not run** | Loses on every pair, with half of its exits at the stop. |

## 9. Caveats

1. **No real-world evidence:** there are no closed paper or live trades yet.
2. **ETH concentration:** ETH produced 80% of `sma_50_filter`'s profit, 85% of `slow_40d`'s and more than all of `ema_20_50`'s. SOL lost money on every preset under taker fees.
3. **Small OOS samples:** daily presets have only 4 to 12 OOS trades, mostly from one July to October 2026 rally. Moving the split by 2.4 hours shifts one trade and changes `standard_20d` OOS PF from 5.28 to 16.63.
4. **Selection bias:** two losing presets were retired after looking at this same data.
5. **Advisor mismatch:** the deck still recommends `deep_swing_4h` in the catch-all `choppy` regime.

## 10. How to reproduce

```bash
npm run backtest:fetch -- --pair=all
npm run backtest -- --strategy=all --days=730
npm run backtest -- --strategy=all --days=730 --taker-only
npm run quant:report -- --since-hours=17520
```
