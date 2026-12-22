---
name: ledger-reconciliation
description: Reconciles SpotDeck orders in data/spotdeck.sqlite with exchange fills, fees, balances and transfers, and prepares CSV or JSON exports for tax and accounting. Use when balances do not match, after a restore or outage, or for a tax or accounting export.
metadata:
  triggers: "reconcile, balance mismatch, missing fill, fees, deposits, withdrawals, tax export, CSV"
---

# Ledger reconciliation

**There is no reconcile or export command yet**, and `IExchangeProvider` has no trade-history or transfer method. Use an exchange statement exported by the user, or write a small read-only script when asked.

Work from a backup (`db-check.sh --backup`), never write to the ledger, and never mix `live` with `dry_run`. Only live orders can match an exchange.

## 1. Load both sides

- **SpotDeck:** `orders_log` where `mode = 'live'` and `executed_base_amount` is above zero. Include cancelled orders, since they can have partial fills.
- **Exchange:** orders or fills, fees, deposits, withdrawals and opening and closing balances for the same UTC period.

`orders_log` has one row per order, not per fill. Group exchange fills by order before comparing.

## 2. Match

Match on `client_order_id`, then on `exchange_order_id`. Do not match on time and amount alone; list those as possible matches for the user.

| Result | Likely cause |
| --- | --- |
| Only on the exchange | Traded outside SpotDeck, a restored database, or a lost reply |
| Only in SpotDeck | Wrong period or account, or a wrong status |
| Different base amount | On live buys with a base-currency fee, `executed_base_amount` is already **net** of the fee |
| Missing fee | Recovered from a list endpoint that omits fees; look the order up by id |

## 3. Check balances per currency

`opening + deposits - withdrawals + buys - sells - fees = closing`

Include staking, conversions and rewards if the account has them. Use the exchange's rounding step as the tolerance, and report every remaining difference. Never add a balancing entry to hide one.

## 4. Export

- Calculate with `Decimal`, never SQLite `SUM()` or floats. Write amounts as plain decimal strings.
- Columns: UTC time, type, pair, side, base amount, price, quote amount, fee, fee currency, maker, `client_order_id`, `exchange_order_id`, source.
- Keep fees in their original currency. Add converted values in separate columns, with the rate and its source.
- `realized_pnl_quote` covers strategy sells only, so it is **not** a complete tax figure.
- Write to `data/exports/`, which is gitignored, and never include keys.

Ask for the country and cost-basis method before calculating gains. State that the user or their accountant must confirm the tax treatment.

## 5. Report

Give the period, matched count, unmatched orders on each side, fee differences and balance difference per currency. Any correction to the database needs a backup and the explicit confirmation described in `db-hygiene`.
