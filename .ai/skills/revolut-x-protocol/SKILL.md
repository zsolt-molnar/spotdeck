---
name: revolut-x-protocol
description: Revolut X Ed25519 auth, dash vs slash symbols, market/limit/cancel order JSON, order states, and troubleshooting for SpotDeck adapters.
---

# Revolut X protocol

## Base URL

`https://revx.revolut.com` (override with `REVX_BASE_URL`).

- Auth: `/api/1.0/...`
- Public: `/api/2.0/public/...` or `/api/1.0/public/...`

## Symbols

- Path/query: **dash** `BTC-USD`
- Config body keys: **slash** `BTC/USD`

## Ed25519 signing (no HMAC)

Concatenation with **no separators**:

```text
{timestamp}{UPPERCASE_METHOD}{path_from_/api}{raw_query_without_?}{minified_json_body}
```

Headers: `X-Revx-API-Key`, `X-Revx-Timestamp`, `X-Revx-Signature` (Base64 raw 64-byte sig).

`JSON.stringify` the body **once**; reuse that exact string for sign + fetch.

## Market order body

```json
{
  "client_order_id": "<uuid-v4>",
  "symbol": "BTC-USD",
  "side": "buy",
  "order_configuration": {
    "market": { "quote_size": "50.00" }
  }
}
```

Pass either `quote_size` or `base_size`, never both.

## Post-only limit order (0% maker)

`POST /api/1.0/orders`

```json
{
  "client_order_id": "<uuid-v4>",
  "symbol": "SOL-USD",
  "side": "buy",
  "order_configuration": {
    "limit": {
      "quote_size": "100.00",
      "price": "56.947",
      "execution_instructions": ["post_only"]
    }
  }
}
```

- `quote_size` or `base_size`, never both. Without `post_only`, send `["allow_taker"]`.
- Reply: `{ "data": { "venue_order_id", "client_order_id", "state" } }`. It has **no fill data**;
  read fills from `GET /api/1.0/orders/{venue_order_id}`.
- The rejection format for a crossing post-only order is undocumented. Handle both
  `state: "rejected"` and a 4xx message, and return `status: 'rejected'` instead of throwing.

## Cancel

`DELETE /api/1.0/orders/{venue_order_id}`, signed with an empty body:
`{timestamp}DELETE/api/1.0/orders/{venue_order_id}`. Success is `204`. On `404`/`409` the order may
already be closed. After any cancel, read the final state, because it can fill first.

## Order lookup

- Active: `GET /api/1.0/orders/active` (`pending_new`, `new`, `partially_filled`)
- Historical: `GET /api/1.0/orders/historical` (`filled`, `cancelled`, `rejected`, `replaced`), one week at most
- Both are paginated with `metadata.next_cursor` and filter by `symbols`. There is **no**
  `client_order_id` filter, so lost-reply recovery scans active, then historical.
- Order fields: `status`, `filled_quantity` (base, **before fees**), `average_fill_price`,
  `total_fee`, `fee_currency`. The last two appear only on `GET /orders/{id}`.

## Pair rules

`GET /api/1.0/configuration/pairs` returns `base_step`, `quote_step`, `min_order_size`,
`max_order_size`, `min_order_size_quote`. No price tick is published: `quote_step` can be coarser
than quoted prices (`SOL/USD` trades in 0.001), so use the finer of `quote_step` and the quoted
precision. Round BUY prices down and SELL prices up.

## Public candles (OHLCV)

`GET /api/1.0/public/candles/{symbol}?interval=15&since=<ms>&until=<ms>&region=EEA`

- No auth headers. The symbol uses a **dash** (`BTC-USD`), `interval` is in minutes, and `since` and
  `until` are epoch milliseconds. Public limit: 20 requests per 10 seconds.
- Reply: `{ "data": [{ "start", "open", "high", "low", "close", "volume" }], "metadata": { "timestamp", "region" } }`.
  `start` is a number in ms; prices and volume are strings. 24h of 15m bars is about 96 rows, and the
  last bar is still forming.
- Treat rows as untrusted: drop invalid ones, sort by `start`, and expect a short or empty list.
- SpotDeck calls it through `getPublicCandles`, which works without an API key.
- Short intervals have little history. Observed for `BTC-USD` on 2026-12-23: 1m returned bars 7
  days back but an empty `data` (HTTP 200) from 30 days back, 5m was empty from 30 days back, and 15m
  from 180 days back. 1h bars were available 180 days back. Do not rely on it for backtests.
- A `since`–`until` window longer than 1000 candles is rejected (`Lookup window interval exceeds the
  limit of 1000 candles`).
- A 429 `Rate limit exceeded` can arrive before the documented limit (seen on the second
  back-to-back request), so space requests out and back off.

## PEM permissions

On POSIX, warn or block live trading if private key mode is looser than `0o600`.
