---
name: exchange-adapter-scaffolder
description: Implementation details for a SpotDeck exchange adapter, covering symbol mapping, step rounding, post-only orders, 429 backoff, lost-reply recovery and contract tests. Use when writing or extending code under apps/server/src/providers.
metadata:
  triggers: "new exchange, Binance, Kraken, Coinbase, adapter, symbol mapping, step size, post_only, 429"
---

# Exchange adapter scaffolder

`add-exchange-provider` has the checklist; this skill covers the details. Use `apps/server/src/providers/revolut-x/` as the reference. Read the exchange's current API docs first; do not write endpoints from memory.

## Files

`<name>.types.ts` (raw API shapes), `<name>.auth.ts` (signing), `<name>.client.ts` (HTTP, retries), `<name>.provider.ts` (maps to `IExchangeProvider`). No raw type leaves this folder.

`createExchangeProvider` currently always builds Revolut X. A second exchange also needs a selector in `config/env.ts`, `.env.example` and the factory. Keep the `DRY_RUN` branch that wraps the adapter in `PaperExchangeProvider`.

## Rules

- **Symbols:** SpotDeck uses `BTC/USD` internally. Convert only at the client edge, and map asset aliases (Kraken `XBT` is `BTC`). Match symbols exactly, never by substring.
- **Pair rules:** fill `PairInfo` with steps, minimums and `priceTick` from the exchange.
- **Rounding:** amounts round down with `floorToStep`. Limit prices round BUY down and SELL up (`floorToStep` / `ceilToStep`), so rounding never crosses the book.
- **Post-only:** a would-cross order returns `status: 'rejected'`. It does not throw, and never falls back to taker inside the adapter.
- **429:** retry a bounded number of times, honour `Retry-After`, cap the delay, and sign again with a fresh timestamp. Keep the same `clientOrderId`.
- **Lost reply:** 408, 5xx, timeouts and network errors may have placed the order. Look it up by `clientOrderId`. If it is not found, throw `ExchangeError` with `outcomeUnknown: true`. Never resend blindly.
- **Fills:** report `filled` only with an executed size and a price. Subtract a base-currency fee from the executed base.
- **Guards:** set a timeout on every request. Refuse order calls when `DRY_RUN` is on. Require `0o600` or `0o400` for key files in live mode.

## Contract tests

Mock `fetch` and pass a fake `sleepImpl`, as `apps/server/tests/revolut-x.orders.test.ts` does. Cover:

- signing against a published test vector, if the exchange has one
- symbol mapping both ways, and rounding for BUY and SELL
- balances, ticker, empty and inverted books
- market fill, post-only rejection, partial fill, cancel of a closed order
- 429 then success with the same `clientOrderId`
- 408 recovered, 408 not found, and refusal in `DRY_RUN`

Finish with `/security-audit` and `daily-gate`. Never test against a live account without the user's explicit approval.
