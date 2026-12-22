---
name: create-trading-strategy
description: Build an IStrategy, register in BotEngine, expose params in StrategyRiskForm, and cover with Vitest.
---

# Create trading strategy

1. Implement `IStrategy` in `apps/server/src/strategies/<name>.strategy.ts`.
   `onTick` only proposes a signal. Change holdings only in the order callbacks, after a confirmed fill.
2. Register with `BotEngine`.
3. Persist runtime params via `runtime_settings` / `POST /api/config`.
4. Expose controls in `apps/web/src/components/StrategyRiskForm.tsx`.
5. Emit `ORDER_EVENT` / `RISK_REJECTED` / `LOG` via EventBus.
6. Add Vitest coverage for signal → risk → order path in dry-run.
