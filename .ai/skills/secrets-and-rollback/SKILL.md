---
name: secrets-and-rollback
description: Rotates SpotDeck API keys and tokens, compares env files without showing values, and rolls back a bad strategy or adapter release safely. Use for a leaked or expired key, missing env variables, or a deploy that trades wrongly.
metadata:
  triggers: "rotate key, leaked key, env parity, missing env variable, rollback, revert, bad deploy"
---

# Secrets and rollback

The user handles secret values. Never read, print or ask for a key, token, PEM or `.env` content. Agent hooks block most such reads; do not work around them.

## Stop a bad bot first

1. Stop the engine: UI, or `POST /api/engine/control` with `{"action":"stop"}`. This cancels strategy orders.
2. It does **not** sell positions or cancel manual orders, and open positions no longer have a stop-loss. Tell the user, and let them decide what to do on the exchange.
3. If a key may have leaked, the user revokes it on the exchange **at once**, before anything else.

## Rotate the Revolut X key

`npm run generate-keys` **overwrites** `secrets/revx_key.pem`. For a planned rotation, the user first moves the old key aside.

1. Stop the engine and check that no live orders are unfinished (`db-check.sh`).
2. The user generates the pair, uploads the public key, and updates `REVX_API_KEY`. Grant trading rights only, never withdrawals, and restrict IPs if the exchange offers it.
3. Check the mode with `ls -l secrets/`. It must be `-rw-------`.
4. Restart. Confirm the log line `Revolut X auth tickers warmed`, and that `mode` in `GET /api/state` is as expected.
5. The user revokes the old key and deletes the old file.

For `UI_AUTH_TOKEN`, update the server and the proxy together, then restart.

If a secret was ever committed, rotate it. Removing it from git history is not enough.

## Env parity

Ask the user to run this. It prints variable names only:

```bash
names() { sed -nE 's/^[# ]*([A-Z][A-Z0-9_]*)=.*/\1/p' "$1" | sort -u; }
diff <(names .env.example) <(names .env)
```

`.env.example` is not complete: `ALLOWED_ORIGINS` and `NODE_ENV` are only in `apps/server/src/config/env.ts`, and `LOG_LEVEL` only in `utils/logger.ts`. Also check the spelling of `DRY_RUN`: an empty value or a typo means **live**.

## Roll back a release

Rollback needs a known-good commit or tag. If there is none, say so, and do not improvise with `git reset`.

1. Stop the engine, run `db-check.sh --backup`, and stop the server.
2. Check out the good version in a clean tree, then run `npm ci && npm run build` and the full `/qa-check`.
3. **Keep the current database.** Restoring an old one loses real trades. New columns are only added, so older code can normally read it; confirm this in the diff.
4. Check the saved settings. If the old version rejects one value, such as a newer `strategyId`, it silently uses **all defaults**. Look for `Saved settings are invalid` in the log.
5. Boot with `DRY_RUN=true` and check it. The user then switches back to live.
6. Before starting the live engine, compare open orders and balances with the exchange (`ledger-reconciliation`).

If only parameters are wrong, restore the previous values with `POST /api/config` instead of rolling back code. Switching to `manual_only` also removes stop-loss protection.

Finish with what happened, which orders were affected, and a regression test for the cause.
