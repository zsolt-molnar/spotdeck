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

### Regime strategies

SpotDeck ships **3 spot-only regime strategies**. Each pair tracks its own state and at most one open position, and switching strategies via **Apply** (`POST /api/config`) cancels working strategy orders and transfers open `strategy_positions` (including `trailingPeak`) to the new strategy so stops and exits remain active.

| Strategy | Regime fit | Entry mechanics | Exit mechanics |
| --- | --- | --- | --- |
| `threshold_dip` | Neutral / choppy | Arms `ARMED_DIP` when `ask` drops `dipPct` below the `lookbackMinutes` mid-price peak (3+ ticks), buys when `ask` rebounds `reboundConfirmPct` off `localTrough` while still discounted | Fee-aware `takeProfitPct` arms `TRAILING_EXIT`, sells on `trailDropPct` pullback; market `stopLossPct` and optional losing-position `maxHoldMinutes` time-stop |
| `bull_momentum` | Bullish trend | Warms up `Decimal` `fastEMA` (`fastEmaTicks`) and `slowEMA` (`slowEmaTicks`); buys only when `fastEMA > slowEMA` **and** `ask >= rollingHigh * (1 + breakoutBufferPct / 100)` over prior `breakoutLookbackMinutes` ticks | Fee-aware `takeProfitPct` + wider `trailDropPct` trailing exit; market `stopLossPct` and optional `maxHoldMinutes` time-stop |
| `bear_capitulation` | Bearish / defensive cash | Stays in cash until `ask` flushes `flushDropPct` below the `lookbackMinutes` peak; resets `stabilizeCount` on every new low (falling-knife guard) and buys only after `stabilizeTicks` consecutive non-new-low ticks plus `reboundConfirmPct` bounce | Tight market `stopLossPct`, fee-aware `takeProfitPct` + `trailDropPct` bounce exit, and **mandatory** `maxHoldMinutes` (`>= 1`) market time-stop so holdings never stagnate in a downtrend |

```mermaid
stateDiagram-v2
  [*] --> WATCHING
  WATCHING --> ARMED_DIP: dipPct / flushDropPct hit (dip & bear)
  ARMED_DIP --> WATCHING: recovered without an entry
  ARMED_DIP --> HOLDING: rebound (and stabilizeTicks) confirmed, buy filled
  WATCHING --> HOLDING: fastEMA > slowEMA breakout filled (bull_momentum)
  HOLDING --> TRAILING_EXIT: bid reaches the target
  TRAILING_EXIT --> HOLDING: bid below the no-loss floor
  TRAILING_EXIT --> WATCHING: trailing exit or stop filled
  HOLDING --> WATCHING: stop-loss or time-stop filled
```

While an order is open, the deck shows `WORKING_BUY` or `WORKING_SELL`. State follows confirmed fills, never sent signals, and sells always submit the exact `executedBaseAmount` (`amountType: 'base'`).

The fee allowance is 0.10% in `maker_prefer` mode and twice the taker fee in `market_only` mode. Target and floors also never go below the position's real cost after fees.

### Market condition advice

The **Market Condition** card reads the last 24 hours of public 15-minute candles for the chart pair and recommends a strategy and preset. It is advice only: **the bot never switches strategy by itself**. **Load Recommended** fills the draft form, and nothing changes until you press **Apply**. The button shows **Active** when the saved settings already match, ignoring the watchlist.

Rules are checked from top to bottom, and the first match wins:

| Regime | Condition | Recommends |
| --- | --- | --- |
| `bearish_flush` | EMA20 < EMA50, and at least 3.5% below the 24h high or down 3.5% in 24h | `bear_capitulation` + `deep_flush`, or `defensive_bounce` if the 24h range is under 5% |
| `bullish` | EMA20 > EMA50, up more than 0.4% in 6h, at most 1.5% below the 24h high | `bull_momentum` + `bull_breakout`, or `bull_pullback` if more than 0.75% below the high |
| `low_vol` | 24h range under 1.2% and EMAs within 0.3% | `threshold_dip` + `balanced_24h` |
| `choppy` | Anything else | `threshold_dip` + `choppy_range`, or `balanced_24h` if the 24h range is over 3.5% |

- A slow downtrend that has not dropped 3.5% usually counts as `choppy`. The card then warns that dip buys go against the trend.
- The advice covers one pair, but **Apply** affects the whole watchlist. Loading also resets the watchlist, spread and cooldown to the preset's values; order size and daily loss stay yours.

`GET /api/market-regime?pair=BTC/USD` returns the same result. `pair` is optional, defaults to `BTC/USD` and must be quoted in USD. Results are cached for 120 seconds per pair. It returns `503` when candles cannot be loaded, there are fewer than 50, or the newest is over an hour old.

### Maker-first execution

SpotDeck assumes Revolut X charges **0% maker** and **0.09% taker** (`estimatedTakerFeeBps: 9`). Check these against your account.

| Order | Type | If it does not fill |
| --- | --- | --- |
| Entry | Post-only limit | Cancelled after `makerEntryTimeoutSec`; never becomes a market buy. A partial fill becomes the position |
| Profit exit | Post-only limit | Repriced every `makerExitTimeoutSec`, up to 3 times, then `MARKET`. Goes to `MARKET` at once near breakeven |
| Stop-loss, time-stop | `MARKET` | Any working exit is cancelled first when the stop is hit |

- Limits are placed one price tick inside the opposite side of the book, or at the best bid or ask when there is no room.
- A cancelled order is read back before it is replaced, because it may have filled first.
- Timeouts are checked once per tick, so they can run over by about one poll.
- `executionMode: market_only` uses market orders for everything.

### Presets

From `packages/shared/src/presets.ts`, grouped by strategy. Every preset satisfies `takeProfitPct - trailDropPct > 0.38%` and clears worst-case round-trip taker fees plus its spread limit. All thresholds are percentages unless marked.

| Strategy | Preset | Use when | Entry thresholds | Take profit | Trail | Stop | Max hold | Max spread | Cooldown | Entry / exit timeout |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `threshold_dip` | **Smoke 1-2h** (`smoke_test`) | Paper verification | Lookback 30m, Dip 0.75, Rebound 0.15 | 0.55 | 0.15 | 1.2 | user | 0.15 | 30 s | 35 / 25 s |
| `threshold_dip` | **Choppy** (`choppy_range`) | Sideways range | Lookback 45m, Dip 1.25, Rebound 0.20 | 0.75 | 0.20 | 1.75 | user | 0.20 | 45 s | 35 / 25 s |
| `threshold_dip` | **Balanced 24h+** (`balanced_24h`, default) | Mixed / unattended | Lookback 60m, Dip 2.0, Rebound 0.30 | 1.15 | 0.25 | 2.5 | user | 0.25 | 60 s | 40 / 25 s |
| `bull_momentum` | **Bull Breakout** (`bull_breakout`, default) | Strong uptrend | EMA 12/36, Breakout 30m, Buffer 0.15 | 1.8 | 0.55 | 2.2 | user | 0.25 | 60 s | 30 / 30 s |
| `bull_momentum` | **Bull Pullback** (`bull_pullback`) | Steady uptrend | EMA 10/30, Breakout 20m, Buffer 0.05 | 1.35 | 0.35 | 2.0 | user | 0.25 | 45 s | 30 / 25 s |
| `bear_capitulation` | **Deep Flush** (`deep_flush`, default) | Sharp bear sell-off | Lookback 120m, Flush 4.0, Stabilize 4 ticks, Rebound 0.50 | 1.6 | 0.35 | 2.5 | 120 min | 0.35 | 120 s | 45 / 30 s |
| `bear_capitulation` | **Defensive Bounce** (`defensive_bounce`) | Cautious bear bounce | Lookback 90m, Flush 3.2, Stabilize 5 ticks, Rebound 0.45 | 1.1 | 0.25 | 1.8 | 60 min | 0.25 | 90 s | 40 / 25 s |

- Switching strategies in the deck auto-loads that strategy's default preset into the draft form. Press **Apply** to activate it.
- All automatic presets set the watchlist to `BTC/USD`, `ETH/USD`, `SOL/USD` and use `maker_prefer`.
- Order size, daily loss, open position limit and poll interval always keep your values (`maxHoldMinutes` is also kept for `threshold_dip` and `bull_momentum`, while `bear_capitulation` presets set a mandatory anti-baghold time-stop).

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
| Trading logic | `create-trading-strategy`, `strategy-backtester`, `risk-policy-builder` |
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
