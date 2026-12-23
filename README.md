# SpotDeck

Operator and developer handbook for a self-hosted **spot** trading bot on **Revolut X**, with a local web control deck.

**Paper trading is the default** (`DRY_RUN=true`): live Revolut X prices, simulated fills, virtual wallet.

[1. Architecture](#1-architecture--stack) · [2. Setup](#2-quickstart--configuration) · [3. Autotrading](#3-how-autotrading-operates) · [4. Risk](#4-risk-gates--safety-controls) · [5. Operations](#5-operations-analytics--troubleshooting) · [6. AI harness and extending](#6-ai-harness--extending-spotdeck)

> **Know these before trading**
>
> - The engine always boots **stopped**. After every restart you must press **Start**.
> - Stops are checked by polling and are not resting on the exchange. **Open positions have no stop-loss** while the engine is paused or stopped, or the server is down.
> - **Emergency Stop does not sell.** It cancels strategy orders and leaves positions open. Use **Close** on each position to sell it.
> - **There is no manual trading.** SpotDeck sells only positions the bot opened. Trade anything else on Revolut X.

## 1. Architecture & Stack

| Package | Path | Role |
| --- | --- | --- |
| `@spotdeck/shared` | `packages/shared` | Domain types, Zod schemas, defaults, presets, WebSocket events |
| `@spotdeck/server` | `apps/server` | Fastify REST + WebSocket, engine, risk, exchange adapters, SQLite |
| `@spotdeck/web` | `apps/web` | React deck with `lightweight-charts` |

```mermaid
flowchart LR
  Web["React deck"] <-->|"REST /api, WS /ws"| API["Fastify"]
  API <--> Engine["BotEngine"]
  Engine --> Strategy["IStrategy"]
  Engine --> Risk["RiskManager"]
  Engine --> Provider["IExchangeProvider"]
  Provider --> Paper["Paper wallet"]
  Provider --> Revx["Revolut X"]
  Engine <--> DB[("data/spotdeck.sqlite")]
```

| SQLite table | Holds |
| --- | --- |
| `orders_log` | Order ledger, including fees and realized P&L; never pruned |
| `strategy_positions` | Open strategy holdings and working orders, per mode |
| `historical_candles` | Cached closed `4h` and `1d` candles for immediate strategy warm-up across restarts |
| `price_ticks`, `risk_rejections` | Prices and blocked orders; pruned after 14 days |
| `runtime_settings`, `paper_state` | Saved UI settings (shared by paper and live); paper wallet and orders |

**Invariants**

- Spot only, and only pairs quoted in **USD**.
- Money math uses `decimal.js`; amounts are stored and sent as strings.
- Paper mode unless `DRY_RUN` is explicitly turned off.
- API keys and Ed25519 signing stay on the server; the browser never receives them.
- Every order gets a UUID v4 `clientOrderId` before it is sent.

## 2. Quickstart & Configuration

Requires **Node.js >= 22**. No API keys are needed for paper mode.

```bash
npm install
npx tsc -b packages/shared --force   # first run, and after changing packages/shared
npm run dev
```

| Service | URL |
| --- | --- |
| Web deck (Vite) | `http://127.0.0.1:5173` |
| API and WebSocket | `http://127.0.0.1:3001` |

Open the deck, pick a preset, press **Apply**, then **Start**. The paper wallet begins with 10,000 USD, 0.25 BTC and 2 ETH.

Without keys, prices come from the public order book, which is easily rate limited. To avoid that, add keys and keep `DRY_RUN=true`.

### Single-port run

The server also serves `apps/web/dist` when it exists, so one port is enough:

```bash
npm run build
npx tsx apps/server/src/index.ts     # UI + API on http://127.0.0.1:3001
```

> **`npm start` currently fails.** It runs `apps/server/dist/index.js`, but the build writes `apps/server/dist/src/index.js`. Do not run that file directly either: it resolves the repo root to `apps/`, so it misses the root `.env`, the web build and your database.

### Environment variables

Copy `.env.example` to `.env` in the repo root. Variables already set in the shell take priority. Relative paths start at the repo root. Restart the server after a change.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DRY_RUN` | `true` | Only `1`, `true`, `yes` or `on` mean paper. **Any other value, including an empty one, means live** |
| `REVX_API_KEY` | empty | Revolut X API key. If set, the private key file must exist, even in paper mode |
| `REVX_PRIVATE_KEY_PATH` | `secrets/revx_key.pem` | Ed25519 private key |
| `REVX_PRIVATE_KEY_PASSPHRASE` | unset | Only for an encrypted key |
| `REVX_BASE_URL` | `https://revx.revolut.com` | Exchange API |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `3001` | HTTP and WebSocket port. The Vite dev proxy is fixed to `3001` |
| `UI_AUTH_TOKEN` | unset | Requires `X-UI-Token` or `?token=` on `/api` and `/ws` |
| `ALLOWED_ORIGINS` | empty | Extra browser origins, comma-separated. Localhost is always allowed. Not in `.env.example` |
| `SPOTDECK_DB_PATH` | `data/spotdeck.sqlite` | Database file |

> **The web deck does not send `UI_AUTH_TOKEN`.** If you set it, the deck gets `401` unless a reverse proxy adds the `X-UI-Token` header. Keep `HOST` on localhost unless access is protected some other way.

### Revolut X keys

`npm run generate-keys` **overwrites an existing `secrets/revx_key.pem` without asking.** Back up a key you still use.

1. Run `npm run generate-keys`. It writes `secrets/revx_key.pem` (private) and `secrets/revx_key.pub.pem` (public).
2. Upload the **public** key, `secrets/revx_key.pub.pem`, in Revolut X under API Keys.
3. Put the API key in `.env` as `REVX_API_KEY`.
4. Run `chmod 600 secrets/revx_key.pem`. The generator already does this, but copied files may need it. Live mode refuses to boot unless the mode is `600` or `400`.

### Switching from paper to live

1. Run in paper mode with the settings you plan to use, and review `npm run quant:report -- --mode=paper`.
2. Check `maxOrderQuoteSize`, `maxDailyLossQuote` and `maxOpenPositions`. Saved settings carry over to live; paper positions do not.
3. Stop the server and [back up the database](#database-backup-and-reset).
4. Set `DRY_RUN=false` in `.env` and start the server.
5. Check that the deck shows **Live Trading** and your real balances.
6. Press **Start** and confirm. Starting the engine and closing a position each require `confirmLiveTrading: true`, which the deck sends after its dialog.

To go back, press **Emergency Stop**, **Close** any open positions, set `DRY_RUN=true`, and restart. Live positions are not managed in paper mode.

## 3. How Autotrading Operates

### Tick loop

The next tick is scheduled `pollIntervalMs` (default `5000`) after the previous one ends. While running, each tick:

1. Fetches prices for the watchlist, the chart pair, and every pair with a position or order. A pair without a fresh price is skipped.
2. Refreshes balances.
3. Handles each pair, open positions first: settle the working order, then ask the strategy for a signal.
4. Passes every signal through `RiskManager` before sending an order.

The **watchlist** decides what is traded. The **chart pair** affects only the chart and the market condition advice. Removing a pair from the watchlist stops new entries, but an open position keeps its exits.

### Candle-driven strategies

SpotDeck ships **3 spot-only, candle-driven positive-asymmetry strategies** fed by `CandleFeedService` (`4h` and `1d` closed bars cached in SQLite `historical_candles` — strictly zero intra-bar repainting). Each pair tracks its own state and at most one open position, and switching strategies via **Apply** (`POST /api/config`) cancels working strategy orders and transfers open `strategy_positions` to the new strategy.

| Strategy | Timeframe | Entry mechanics | Exit mechanics |
| --- | --- | --- | --- |
| `daily_trend_breakout` | `1d` | Buys when daily close breaks strictly above the prior `breakoutDays` Donchian high | Tracks `highestCloseSinceEntry`; sells when daily close drops below `highestCloseSinceEntry - atrExitMultiple * ATR(atrPeriod)`; optional live `hardStopPct` emergency stop |
| `daily_ma_trend` | `1d` | `ema_cross`: bullish `fastPeriod`/`slowPeriod` EMA crossover confirmed over `confirmCloses` daily closes; `price_vs_sma`: daily close above `SMA(slowPeriod)` | Exits to cash on bearish cross / close below SMA; optional live `atrStopMultiple` (14d ATR) protective stop |
| `swing_pullback` | `1d` + `4h` | Arms (`ARMED`) only when `1d` close > `EMA(trendEmaDays)`; on `4h` close, buys after a pullback `>= pullbackAtrMultiple * ATR(4h)` from prior swing high plus a bullish reversal close | Locks entry-time `targetAtrMultiple * ATR` take-profit and `stopAtrMultiple * ATR` stop-loss, plus `maxHoldHours` time-stop |

```mermaid
stateDiagram-v2
  [*] --> WATCHING
  WATCHING --> ARMED: 1d close > EMA(trendEmaDays) (swing_pullback)
  ARMED --> WATCHING: 1d close <= EMA(trendEmaDays)
  WATCHING --> HOLDING: breakout / MA signal filled
  ARMED --> HOLDING: 4h pullback + reversal filled
  HOLDING --> WATCHING: ATR trail, MA exit, TP, SL, or time-stop filled
```

While an order is open, the deck shows `WORKING_BUY` or `WORKING_SELL`. State follows confirmed fills, never sent signals, and sells always submit the exact `executedBaseAmount` (`amountType: 'base'`).

### Market condition advice

The **Market Condition** card reads the last 24 hours of public 15-minute candles for the chart pair and recommends a strategy and preset. It is advice only: **the bot never switches strategy by itself**. **Load Recommended** fills the draft form, and nothing changes until you press **Apply**. The button shows **Active** when the saved settings already match, ignoring the watchlist.

Rules are checked from top to bottom, and the first match wins:

| Regime | Condition | Recommends |
| --- | --- | --- |
| `bearish_flush` | EMA20 < EMA50, and at least 3.5% below the 24h high or down 3.5% in 24h | `daily_ma_trend` + `sma_50_filter` (stays in cash below SMA50) |
| `bullish` | EMA20 > EMA50, up more than 0.4% in 6h, at most 1.5% below the 24h high | `daily_trend_breakout` + `slow_40d`, or `standard_20d` if more than 0.75% below the high |
| `low_vol` | 24h range under 1.2% and EMAs within 0.3% | `daily_ma_trend` + `ema_20_50` |
| `choppy` | Anything else | `swing_pullback` + `deep_swing_4h` |

- A slow downtrend that has not dropped 3.5% usually counts as `choppy`; `swing_pullback` stays unarmed whenever daily close is below `EMA(50)`.
- The advice covers one pair, but **Apply** affects the whole watchlist. Loading also resets the watchlist, spread and cooldown to the preset's values; order size and daily loss stay yours.

`GET /api/market-regime?pair=BTC/USD` returns the same result. `pair` is optional, defaults to `BTC/USD` and must be quoted in USD. Results are cached for 120 seconds per pair. It returns `503` when candles cannot be loaded, there are fewer than 50, or the newest is over an hour old.

### Maker-first execution

SpotDeck assumes Revolut X charges **0% maker** and **0.09% taker** (`estimatedTakerFeeBps: 9`). Check these against your account.

| Order | Type | If it does not fill |
| --- | --- | --- |
| Entry | Post-only limit | Cancelled after `makerEntryTimeoutSec`; never becomes a market buy. A partial fill becomes the position |
| Signal exit (ATR trail, MA cross, TP) | Post-only limit | Repriced every `makerExitTimeoutSec`, up to 3 times, then `MARKET` |
| Protective stop-loss, time-stop | `MARKET` | Any working exit is cancelled first when the stop is hit |

- Limits are placed one price tick inside the opposite side of the book, or at the best bid or ask when there is no room.
- A cancelled order is read back before it is replaced, because it may have filled first.
- Timeouts are checked once per tick, so they can run over by about one poll.
- `executionMode: market_only` uses market orders for everything.

### Presets

From `packages/shared/src/presets.ts`, grouped by strategy.

| Strategy | Preset | Use when | Key parameters | Max spread | Cooldown |
| --- | --- | --- | --- | --- | --- |
| `daily_trend_breakout` | **Standard 20d** (`standard_20d`, default) | General trend riding | 20d breakout, 14d ATR, 3.0x ATR exit, hard stop off | 0.25% | 60 s |
| `daily_trend_breakout` | **Slow 40d** (`slow_40d`) | Major macro cycles | 40d breakout, 14d ATR, 3.0x ATR exit, hard stop off | 0.25% | 60 s |
| `daily_ma_trend` | **EMA 20/50 Cross** (`ema_20_50`, default) | Clean trend swings | EMA 20/50 crossover, 1 confirm close, ATR stop off | 0.25% | 60 s |
| `daily_ma_trend` | **SMA 50 Filter** (`sma_50_filter`) | Defensive regime filter | Close vs SMA 50, 1 confirm close, ATR stop off | 0.25% | 60 s |
| `swing_pullback` | **Deep Swing 4h** (`deep_swing_4h`, default) | Deeper high-vol pullbacks | 50d EMA filter, 14-bar 4h ATR, 2.8x pull / 1.5x SL / 3.5x TP, 72h max hold | 0.30% | 90 s |

- Switching strategies in the deck auto-loads that strategy's default preset into the draft form. Press **Apply** to activate it.
- All automatic presets set the watchlist to `BTC/USD`, `ETH/USD`, `SOL/USD` and use `maker_prefer`.
- Order size, daily loss, open position limit and poll interval always keep your values.

## 4. Risk Gates & Safety Controls

Every order, including **Close**, passes `apps/server/src/engine/risk-manager.ts`. Blocked orders are saved in `risk_rejections` and shown in the deck.

| Gate | Default | Applies to | Behavior |
| --- | --- | --- | --- |
| Ticker checks | always on | All orders | Blocks missing, invalid or inverted prices, and prices older than 30 s or 6 polls, whichever is longer |
| `maxSpreadPct` | `0.25` (max `5`) | All except market exits | A wide spread can delay a maker profit exit, but never a stop |
| `maxOrderQuoteSize` | `100` | Buys | Also the size of each buy |
| `maxOpenPositions` | `3` | Buys | Counts positions and working strategy orders |
| `maxDailyLossQuote` | `50` | All buys | Blocks buys once the day's net realized strategy loss reaches the limit. Resets at **00:00 UTC**; `0` disables it |
| `cooldownSeconds` | `60` | All buys, per pair | Counted from the last buy order. **Sells are never blocked by it** |
| One position per pair | always on | Buys | No averaging down |
| Duplicate sell lock | 3 s | Sells, per pair | Prevents a double sell; released once the first sell closes |
| Balance, minimum size, step | from the exchange | All orders | Exits shrink to the available balance |

The daily loss limit ignores unrealized losses and does not close positions.

### Stop controls

| Action | Working orders | Positions |
| --- | --- | --- |
| **Pause** | Cancelled | Kept, **no stop-loss** |
| **Emergency Stop** | Cancelled | Kept, **no stop-loss** |
| **Close** (one position) | Cancelled for that pair | Sold at market |
| `Ctrl+C` / `SIGTERM` | Cancelled | Saved, **no stop-loss** |

Pause and Emergency Stop differ only in the state shown. To get out completely, press **Emergency Stop**, then **Close** on every held position in the Strategy & Risk card.

**Close** (`POST /api/positions/close`) sells the whole position at market and works while running, paused or stopped. It first confirms that any working order on the pair is closed, and refuses with `409` if it cannot. The pair stays on the watchlist, so a running bot may buy it again after the cooldown.

If you sell a bot-held coin on Revolut X instead, SpotDeck does not notice. The next exit or **Close** sells up to the recorded size **from whatever balance of that asset is left**, or clears the position if too little remains.

### Crash recovery

Orders are saved in `strategy_positions` before they are sent. On boot the server:

1. Restores positions, including entry cost and trailing peak, for the current mode.
2. Looks up unfinished orders on the exchange and books any fills.
3. Cancels leftover orders, including manual ones placed before manual trading was removed.
4. Reloads recent prices for the lookback window.
5. Stays **stopped** until you press **Start**.

## 5. Operations, Analytics & Troubleshooting

### Commands

Run from the repo root.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Server and web with reload |
| `npm run build` | Build all packages |
| `npm start` | Currently broken; use the [single-port run](#single-port-run) |
| `npm test` | Vitest in server and web |
| `npm run typecheck` | TypeScript in all packages |
| `npm run check` | Biome lint and format check (does not cover Markdown) |
| `npm run format` | Biome with fixes |
| `npm run quant:report` | Read-only trade report |
| `npm run backtest:fetch` | Download 2 years (`--days=730`) of `1d` & `4h` candles for backtests |
| `npm run backtest` | Test presets on cached `1d` & `4h` candles |
| `npm run ai:sync` | Update tool folders from `.ai/` |
| `npm run ai:check` | Fail if they are out of date |
| `npm run generate-keys` | New Ed25519 key pair; **overwrites the old one** |

### Trade report

Safe to run while the server is up. Defaults to all modes and the last 168 hours.

```bash
npm run quant:report
npm run quant:report -- --mode=paper --since-hours=24 --pair=SOL/USD
npm run --silent quant:report -- --json > report.json
```

| Column | Meaning |
| --- | --- |
| Net, Gross, Fees | Realized P&L of closed trades, in quote currency |
| Avg MFE % | Best bid move above entry while held. High MFE on losing trades (`losersAvgMfePct` in the JSON) suggests the target is too far away |
| Avg MAE % | Worst bid move below entry while held. Compare with `stopLossPct` |
| Win capture % | Share of the MFE that winning trades kept. Low values suggest `trailDropPct` is too wide |
| Maker % | Share of executed orders that were makers. Low values mean more taker fees |
| Entry timeout % | Maker entries cancelled without a fill, including those cancelled by a pause or stop |

The report also labels the sample: fewer than 15 closed strategy trades is `structural_only`, which is too few to tune settings. For a guided review, use `/review-trades`.

### Backtest

Replays the presets through the real strategy (`onCandleClose`), risk, and order code with next-bar-open maker/taker fill simulation (strictly zero lookahead). It needs no API key and never touches the trading database.

```bash
npm run backtest:fetch                                                # downloads 730 days of 1d + 4h candles (~30s)
npm run backtest:fetch -- --interval=1440 --days=730                  # daily candles only
npm run backtest:fetch -- --interval=240 --days=730                   # 4h candles only
npm run backtest                                                      # all presets and pairs over 730 days
npm run backtest -- --preset=standard_20d --pair=BTC/USD
npm run --silent backtest -- --json > backtest.json
```

Other options: `--strategy`, `--interval=auto|1440|240`, `--days` (default `730`), `--spread-pct` (default `0.05`) and `--taker-only`.

The first 70% of the window is in-sample (IS) and the last 30% out-of-sample (OOS). Presets are ranked by OOS results. Percentages are relative to deployed capital: order size times number of pairs.

| Flag | Meaning |
| --- | --- |
| `OVERFIT_OOS` | Profitable in-sample, but not out-of-sample |
| `NEGATIVE_EXPECTANCY` | The average trade loses money, or profit factor is below 1.15 |
| `FEE_DRAG` | Fees exceed 30% of gross profit, or fewer than 60% of fills are makers |
| `KNIFE_CATCHING` | More than 40% of exits are stop-losses, or drawdown exceeds 12% |
| `LOW_SAMPLE` | Fewer than 15 closed trades |
| `UNDERPERFORMS_HOLD` | `daily_trend_breakout` or `daily_ma_trend` earns less than half of buy-and-hold at a similar drawdown |

Read results with care: prices come from Coinbase (`1d` native, `4h` aggregated from `1h`) as a proxy for Revolut X, and maker fills ignore order-book queue position. `--taker-only` gives a more cautious comparison. For guided tuning, use `/quant-backtest`.

### Troubleshooting

| Log or symptom | Meaning | What to do |
| --- | --- | --- |
| `… limit rejected`, with reason `Post-only order would cross the book` | The price moved, so the maker order was refused | Nothing; entries retry while the signal holds, and profit exits use `MARKET` after 3 failures |
| `Cooldown active on …` | A recent buy on this pair | Wait, or lower `cooldownSeconds` |
| `Spread …% exceeds max …%` | Thin book | Wait, or raise `maxSpreadPct` with care |
| `Stale ticker for …`, `no fresh price, skipped this tick` | No recent price, so nothing is traded **and stops are not checked** for that pair | Check the network and rate limits |
| `order outcome unknown, checking with the exchange` (408, 5xx, timeout) | The order may exist. It is looked up by `clientOrderId` and never resent | Wait. It is dropped after at least 3 empty lookups and 30 s. In live mode, also check Revolut X |
| `Revolut X 429; backing off` | Rate limited; retried up to 3 times | Raise `pollIntervalMs` or trim the watchlist. Without keys, add them |
| Market Condition card shows `Unavailable` | Candles are missing, too few or too old. Trading is not affected | Wait; it retries every 2 minutes |
| `Daily loss limit reached` | Buys are blocked until 00:00 UTC | Review the trades before raising the limit |
| `… have no stop-loss until auto-trading resumes` | Positions are unprotected | Press **Start**, or **Close** the positions |
| `Refusing live trading: private key mode …` | Key file is readable by others | `chmod 600 secrets/revx_key.pem` |
| `Private key file not found` | `REVX_API_KEY` is set but the key file is missing | Fix `REVX_PRIVATE_KEY_PATH`, or clear the API key |
| `Cannot find module …/shared/dist/index.js` | `packages/shared` is not built | `npx tsc -b packages/shared --force` |
| Deck shows `Unauthorized` | `UI_AUTH_TOKEN` is set, but the deck does not send it | Unset it, or add the header in a proxy |

### Database backup and reset

Requires the `sqlite3` CLI. The script does not read `.env`; pass the path if you changed `SPOTDECK_DB_PATH`.

```bash
.ai/skills/db-hygiene/scripts/db-check.sh             # health check, read-only
.ai/skills/db-hygiene/scripts/db-check.sh --backup    # verified copy in data/backups/
```

- **Reset the paper wallet:** stop the engine, then use **Reset Paper Wallet** in the deck. It clears paper positions and keeps the order history.
- **Start with an empty database:** stop the server, back up, then move the database and its `-wal` and `-shm` files away together:

  ```bash
  mkdir -p data/old && mv data/spotdeck.sqlite* data/old/
  ```

  This also removes saved settings and **live positions, which the bot will then no longer manage**.

## 6. AI Harness & Extending SpotDeck

`.ai/` is the only place to edit AI config. `npm run ai:sync` updates the rest, and also runs after `npm install` and before each commit.

| Source | Cursor | Google Antigravity |
| --- | --- | --- |
| `.ai/context/project-instructions.md` | `AGENTS.md` | `AGENTS.md`, `GEMINI.md` |
| `.ai/rules/` | `.cursor/rules/` | `.agents/rules/` |
| `.ai/skills/` | `.cursor/skills/` | `.agents/skills/` |
| `.ai/agents/` | `.cursor/agents/` | `.agents/agents/` |
| `.ai/workflows/` | `.cursor/commands/` | `.agents/workflows/` |

Rules and `trading-quant-specialist` are generated files; the rest are symlinks. The hook scripts in `.ai/hooks/` are called from `.cursor/hooks.json` and `.agents/hooks.json`, which are edited by hand. Details: [`.ai/README.md`](.ai/README.md).

**Commands:** `/review-trades` · `/qa-check` · `/security-audit` · `/new-provider` · `/new-strategy`

| Skills for | Names |
| --- | --- |
| Operations | `review-trades`, `debug-execution`, `db-hygiene`, `ledger-reconciliation`, `secrets-and-rollback`, `deploy-hardening`, `alerts-and-webhooks` |
| Trading logic | `create-trading-strategy`, `quant-backtest`, `strategy-backtester`, `risk-policy-builder` |
| Exchanges | `add-exchange-provider`, `exchange-adapter-scaffolder`, `revolut-x-protocol` |
| Code and quality | `adapt-code`, `api-ws-contract-sync`, `ui-terminal-components`, `testing-and-verification`, `daily-gate` |

| Agent | Use for |
| --- | --- |
| `trading-quant-specialist` | Trade analysis and strategy tuning |
| `ops-debugger` | Stuck orders, rejections, database health (read-only) |
| `exchange-security-auditor` | Signing, precision, secrets, live-mode gates (read-only) |
| `qa-verifier` | Full check run |
| `ui-terminal-specialist` | Web deck and charts |

### Add an exchange

1. Implement `IExchangeProvider` (`apps/server/src/core/exchange.interface.ts`) in `apps/server/src/providers/<name>/`. Keep its types in that folder.
2. Select it in `apps/server/src/providers/provider.factory.ts`, which always uses Revolut X today.
3. Add contract tests for post-only rejection, lost replies and rate limits.

### Add a strategy

1. Implement `IStrategy` (`apps/server/src/core/strategy.interface.ts`) in `apps/server/src/strategies/`. `onTick` only proposes a signal; change holdings only in the order callbacks.
2. Add its ID to `strategyNameSchema` and its parameter Zod schema in `packages/shared/src/api.schemas.ts`, plus fee-safe presets in `packages/shared/src/presets.ts`.
3. Register it in `apps/server/src/strategies/index.ts` (`createStrategyRegistry()`). `BotEngine` resolves strategies by `strategyId` and hot-swaps open positions automatically.
4. Expose its option and parameter inputs in `apps/web/src/components/StrategyRiskForm.tsx`, and add Vitest coverage.

More on trading rules and known limits: [`docs/autotrade-strategy-risk.md`](docs/autotrade-strategy-risk.md).
