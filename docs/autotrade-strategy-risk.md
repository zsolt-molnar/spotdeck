# SpotDeck autotrade: strategy and risk

How automatic trading behaves in paper and live mode.

**In short:** enter with a free post-only limit order after a dip has started to rebound, trail the profit, exit with a post-only limit, and use a market order only for stops and when a profit is about to disappear.

## Tick loop

The engine loops every `pollIntervalMs` (default 5000). While **running**, each tick:

1. Fetches prices for the watchlist, the chart pair, and every pair with an open position or order. A pair without a fresh price is skipped for that tick.
2. Refreshes balances and updates resting manual orders.
3. For each pair, open positions first: settles the working order, checks stops, then asks the strategy for a signal.
4. Passes any signal through `RiskManager` before an order is sent.

Ticks, manual orders and cancels run one at a time through a single queue.

The **chart pair** only affects the chart and the manual ticket. Auto-trading follows the **watchlist**. Removing a pair from the watchlist stops new entries, but an open position keeps its exits.

While **paused or stopped**, strategy orders are cancelled and manual orders are still tracked. **Open positions have no stop-loss until auto-trading resumes.** The same applies when the strategy is `manual_only` or the server is down.

## Strategy: `threshold_dip`

Each pair has its own state and at most one position.

```mermaid
stateDiagram-v2
  [*] --> WATCHING
  WATCHING --> ARMED_DIP: ask falls dipPct below the window peak
  ARMED_DIP --> WATCHING: price recovers without an entry
  ARMED_DIP --> WORKING_BUY: rebound confirmed
  WORKING_BUY --> HOLDING: filled, also partly
  WORKING_BUY --> WATCHING: timed out unfilled
  HOLDING --> TRAILING_EXIT: bid reaches the target
  TRAILING_EXIT --> HOLDING: bid falls below the no-loss floor
  TRAILING_EXIT --> WORKING_SELL: pullback from the trailing peak
  HOLDING --> WORKING_SELL: stop-loss or time-stop
  TRAILING_EXIT --> WORKING_SELL: stop-loss or time-stop
  WORKING_SELL --> WATCHING: sold
  WORKING_SELL --> HOLDING: not sold, or partly
```

A sell that ends unfilled returns to `TRAILING_EXIT` if the trail is still active, otherwise to `HOLDING`.

**Entry.** The peak is the highest mid price within `lookbackMinutes`. Once the ask is `dipPct` below it, the strategy follows the low and buys when the ask has risen `reboundConfirmPct` from that low while still near the dip level. At least 3 price samples are needed.

**Exit.** Holdings change only when the exchange confirms a fill, never when a signal is sent. Sells use the exact base amount held.

| Level | Price | Effect |
| --- | --- | --- |
| Target | entry × (1 + `takeProfitPct` + fee allowance) | Starts trailing |
| Trail | trailing peak × (1 − `trailDropPct`) | Sells, maker first |
| Breakeven floor | entry × (1 + fee allowance + 0.05%) | Sells at market instead of waiting for a maker fill |
| No-loss floor | the higher of entry × (1 + fee allowance) and the real cost including fees | Below this, a profit exit is cancelled and the position is held |
| Stop | entry × (1 − `stopLossPct`) | Sells at market |

The fee allowance is 0.10% in `maker_prefer` mode, and twice `estimatedTakerFeeBps` in `market_only` mode.

Only `stop_loss` and `time_stop` may decide to sell at a loss. A market order can still fill slightly below the price that triggered it. The time-stop applies only when `maxHoldMinutes` is above 0 and the bid is below the entry price.

### Parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `executionMode` | `maker_prefer` | `maker_prefer` or `market_only` |
| `lookbackMinutes` | `60` | Window for the peak |
| `dipPct` | `2.0` | Dip below the peak; at least 0.25 |
| `reboundConfirmPct` | `0.30` | Rise from the low before buying; must be below `dipPct` |
| `takeProfitPct` | `1.1` | Profit after the fee allowance that starts trailing |
| `trailDropPct` | `0.25` | Pullback from the trailing peak that sells |
| `stopLossPct` | `2.5` | `0` turns it off |
| `maxHoldMinutes` | `0` | `0` turns it off |
| `estimatedTakerFeeBps` | `9` | Taker fee used for the exit levels |
| `makerEntryTimeoutSec` | `40` | Cancels an unfilled entry; at least 10 |
| `makerExitTimeoutSec` | `25` | Reprices an unfilled exit; at least 10 |

Timeouts are checked once per tick, so they can run over by up to one poll.

### Defaults, presets and saved settings

SpotDeck trades USD pairs only. Pairs in other quote currencies are not listed, and the API rejects them in settings and new orders. The default watchlist is `BTC/USD`, `ETH/USD` and `SOL/USD`. A new database is seeded with the defaults. An existing `runtime_settings` row is never rewritten on startup:

- Fields missing from the row use the current defaults.
- Saved pairs that are not quoted in USD are dropped in memory and logged. Any position already open on such a pair keeps its exits.
- Values outside newer limits are moved to the nearest allowed value in memory and logged. The row changes only when settings are applied.

The UI offers one preset per market condition, defined in `packages/shared/src/presets.ts`:

| Preset | Meant for | Dip | Take profit | Trail | Stop | Max spread |
| --- | --- | --- | --- | --- | --- | --- |
| **Smoke 1-2h** | Checking that everything works, in paper mode | `0.75` | `0.55` | `0.15` | `1.2` | `0.15` |
| **Choppy** | Sideways markets | `1.25` | `0.75` | `0.20` | `1.75` | `0.20` |
| **Balanced 24h+** | Mixed markets, unattended runs | `2.0` | `1.15` | `0.25` | `2.5` | `0.25` |
| **Bull Pullback** | Uptrends | `1.4` | `1.35` | `0.35` | `2.2` | `0.25` |
| **High-Vol Flush** | Sharp sell-offs | `3.8` | `2.2` | `0.45` | `4.5` | `0.35` |
| **Manual Only** | No automatic trading | n/a | n/a | n/a | n/a | n/a |

A preset fills the form only; press **Apply** to use it. Automatic presets also set the default watchlist, `maker_prefer`, the taker fee, lookback, rebound, timeouts and cooldown. Order size, daily loss limit, open positions, max hold and poll interval stay as they are. **Manual Only** changes nothing but the strategy, and leaves open positions without a stop-loss.

**Balanced 24h+** is close to the server defaults but uses a take profit of `1.15` instead of `1.1`.

Tests require `takeProfitPct − trailDropPct` in every automatic preset to exceed two taker fees plus `maxSpreadPct`, and to be at least 0.38%. This covers a planned profit exit that falls back to market. It does not cover stop-losses, time-stops or fast moves between polls. The form shows the same margin without the spread.

## Order execution

- **Maker price:** one price tick inside the spread, or the best bid (buy) or best ask (sell) when there is no room.
- **Entries:** an unfilled entry is cancelled after its timeout. It never turns into a market buy. A partial fill becomes the position.
- **Exits:** an unfilled exit is repriced up to 3 times, then sold at market. It goes to market immediately at the breakeven floor.
- **Cancel before replace:** a cancelled order is read back before a replacement is sent, because it may have filled first.
- **Unknown outcome:** if the exchange's reply is lost, the order is looked up by `clientOrderId`. It is never blindly resent.
- **Restart:** positions and unfinished orders are saved in SQLite. On startup they are restored and leftover strategy orders are cancelled.

## Risk gates

Every manual and strategy order passes `RiskManager`. A rejected order is reported as `RISK_REJECTED`.

| Gate | Default | Applies to |
| --- | --- | --- |
| Max spread (up to 5%) | `0.25%` | All orders except market exits by the strategy |
| Max order size | `100` quote | All orders except strategy exits |
| Balance | n/a | All orders; strategy exits shrink to the available balance |
| Exchange minimum and step size | n/a | All orders |
| Cooldown | `60s` | Buys, per pair, counted from the last buy |
| Daily loss limit | `50` | Buys, per quote currency; `0` turns it off |
| Max open positions | `3` | Strategy buys |
| One position per base asset | on | Strategy buys; has no effect while only USD pairs are traded |
| Duplicate sell lock | 3s | Sells, per pair and source |

The daily loss counts realized strategy results since local midnight on the server.

## Paper and live mode

`DRY_RUN` in `.env` selects the mode, and changing it needs a server restart. The UI shows the mode but cannot change it. In live mode, starting the engine and placing a manual order each require `confirmLiveTrading: true`, which the UI sends after a confirmation dialog.

The paper wallet uses live prices:

- Market orders buy at the ask, sell at the bid, and pay a 0.09% taker fee.
- Post-only limits that would cross the book are rejected. Others reserve their funds and rest for free.
- A resting order fills completely once the opposite side of the book reaches its price. Partial fills and queue position are not simulated.
- The wallet and its orders survive restarts. **Reset paper wallet** also clears paper positions.

## Known limits

- Stops are checked by polling, not placed on the exchange. A fast move between ticks can fill well below the stop.
- Revolut X does not document how it reports a rejected post-only order, so that handling has not been verified against the live exchange.
- The price tick is inferred from the exchange's published steps and quoted prices, because Revolut X does not publish one.
- There is no averaging down and no per-pair sizing.

## Source files

| Area | Path |
| --- | --- |
| Strategy | `apps/server/src/strategies/threshold-dip.strategy.ts` |
| Exit levels | `apps/server/src/strategies/exit-levels.ts` |
| Working orders and positions | `apps/server/src/engine/working-order-manager.ts` |
| Risk | `apps/server/src/engine/risk-manager.ts` |
| Tick loop | `apps/server/src/engine/bot-engine.ts` |
| Defaults and saved settings | `apps/server/src/engine/runtime-config.ts`, `packages/shared/src/api.schemas.ts` |
| Paper fills | `apps/server/src/providers/paper/paper.provider.ts` |
| UI controls | `apps/web/src/components/StrategyRiskForm.tsx` |
