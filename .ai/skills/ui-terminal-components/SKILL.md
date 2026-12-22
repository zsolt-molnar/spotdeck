---
name: ui-terminal-components
description: Builds SpotDeck trading deck components with lightweight-charts v5 series and markers, formatted Decimal values and live-mode confirmation. Use when adding or changing React components, charts, order tables or trade buttons in apps/web.
metadata:
  triggers: "React component, chart, lightweight-charts, markers, order table, price format, live confirm"
---

# UI terminal components

Copy the patterns in `apps/web/src/components/PriceChartCard.tsx` for charts, and the **Close** button in `StrategyRiskForm.tsx` for actions that place an order.

## Charts (`lightweight-charts` v5)

- Use `chart.addSeries(LineSeries, options)`. The v4 calls `addLineSeries` and `series.setMarkers` no longer exist.
- Create markers once with `createSeriesMarkers(series, [])`, then call `setMarkers` on the returned object.
- Bars need unique, ascending times in **seconds**. Markers must be sorted too, and set after the bars.
- Create the chart in one effect and call `chart.remove()` in its cleanup. Update data in separate effects; do not recreate the chart per tick.
- Mark only real fills: a positive `executedBaseAmount` and an `averageFillPrice`.

## Values

- Display with `formatPrice`, `formatAmount`, `formatPct`, `formatSignedPct` and `formatPnl` from `apps/web/src/utils/format.ts`. Missing values show as a dash, not as 0.
- Parse and compare with `toDecimal`. Convert to `number` only for chart coordinates.
- Keep form inputs as strings and send them as strings.
- Always show the currency. Never add P&L across currencies.

## Live mode

- Wrap every action that can place an order, or start the engine, in `guard` from `useLiveConfirm`, and render its `modal`. Send `confirmLiveTrading: true` only from the confirmed action.
- Unknown state counts as live: only `mode === 'dry_run'` skips the dialog. Do not invert that check.
- The UI shows paper or live but never switches it.
- Disable the submit button while the request is pending, so a double click cannot place two orders.
- Never show or ask for API keys, tokens or PEM paths.

## Style and states

Dark `zinc-950` / `slate-900` surfaces, `font-mono` for numbers, `lucide-react` icons, emerald for buy or gain and rose for sell or loss. Use text or an arrow as well as colour. Handle loading, empty, error and disconnected states.

## Verify

Put logic in pure functions and test them in `apps/web/tests/`. Run `npm test --workspace=@spotdeck/web` and `daily-gate`, then check the component in the browser in paper mode.
