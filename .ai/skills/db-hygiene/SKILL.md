---
name: db-hygiene
description: Checks SpotDeck SQLite health (integrity, WAL size, row counts, unfinished orders) and makes verified backups. Use before pruning, resetting, restoring or hand-editing data/spotdeck.sqlite, or when the database looks locked, large or corrupt.
metadata:
  triggers: "sqlite, database health, WAL, row counts, backup, restore, prune, reset"
---

# DB hygiene

Run the script; there is no need to read it. `--help` lists the options.

```bash
.ai/skills/db-hygiene/scripts/db-check.sh                      # health check, read-only
.ai/skills/db-hygiene/scripts/db-check.sh --backup             # verified copy in data/backups/
.ai/skills/db-hygiene/scripts/db-check.sh --sql "SELECT ..."   # one read-only query
```

It is safe while the server runs. It does not read `.env`, so pass the path if `SPOTDECK_DB_PATH` is customised.

## Before any prune, reset, restore or manual write

1. Run the health check. Stop if there are unfinished **live** orders; settle them on the exchange first.
2. Stop the server. It keeps positions in memory and would overwrite your change.
3. Run `--backup` and note the path it prints.
4. Show the user the exact SQL, the affected row count (`SELECT count(*)` with the same `WHERE`) and the backup path.
5. Wait for explicit confirmation of that statement. An earlier general "go ahead" does not count.
6. Run it in a transaction, then run the health check again.

Never delete `orders_log` or live `strategy_positions` rows to clear up a problem. They are the trade ledger and the record of what the bot holds.

## Prefer the built-in paths

- **Prune:** the server already deletes `price_ticks` and `risk_rejections` older than 14 days (`pruneOldData`). Manual pruning is rarely needed.
- **Paper reset:** stop the engine, then use `POST /api/balances/paper-reset`. It cancels paper orders and clears paper positions, but keeps `orders_log`.
- **Large WAL:** stop the server cleanly; SQLite checkpoints on close. Never delete `-wal` while it may hold data.

## Restore

With the server stopped, move the current `.sqlite`, `-wal` and `-shm` files aside **together**, then copy the backup into place. A leftover `-wal` from the old database can corrupt the restored one.

In live mode, a restored database is missing later trades. Follow `ledger-reconciliation` before starting the engine.
