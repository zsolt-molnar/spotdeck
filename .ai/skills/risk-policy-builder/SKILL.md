---
name: risk-policy-builder
description: Adds or changes a SpotDeck risk limit across the shared schema, RiskManager and StrategyRiskForm so that it fails closed. Use when adding exposure caps, loss limits, cooldowns, circuit breakers or other pre-trade checks.
metadata:
  triggers: "risk limit, RiskManager, max exposure, daily loss, cooldown, circuit breaker, RISK_REJECTED"
---

# Risk policy builder

Before coding, state what the rule blocks, its unit, its safe default, and whether it applies to manual orders, strategy orders or both.

## Change these in order

1. **Type:** `RuntimeConfig` in `packages/shared/src/domain.ts`. Use a string for money and percentages.
2. **Schema and default:** `DEFAULT_RUNTIME_CONFIG` and `runtimeConfigBodySchema` in `packages/shared/src/api.schemas.ts`. Set bounds.
3. **Saved settings:** settings saved before this change lack the field and get the default. If you tighten the bounds of an existing field, clamp old values in `clampSavedSettings` in `runtime-config.ts`. Otherwise one invalid value resets **all** saved settings.
4. **Check:** `RiskManager.check`, or `checkEntry` for a rule that only limits buys. Pass new inputs through `RiskContext`; do not query the database or exchange from inside.
5. **Form:** `toForm`, the field and `apply` in `apps/web/src/components/StrategyRiskForm.tsx`. The server stays the authority.
6. **Tests:** `apps/server/tests/risk-manager.test.ts` and `runtime-config.test.ts`.

## Fail closed, but let exits out

- Missing, invalid or stale input adds a reason and blocks the entry. Never treat it as zero or as "no limit".
- Collect every reason instead of returning at the first. Write reasons with the actual value and the limit.
- **Do not trap a position.** An entry limit must not block an exit (`ctx.exit`), and an urgent stop must pass a wide spread.
- `0` disables some limits, such as `maxDailyLossQuote`. State clearly what `0` means for a new one.
- Limits are per quote currency. Never add different currencies together.
- State held only in memory, such as cooldowns, is lost on restart. Derive a safety limit from the database if it must survive one.

## Test each rule

Just below, exactly at and just above the limit; missing and malformed input; manual and strategy orders; a normal and an urgent exit; and an old saved config without the field.

Never loosen a default or an existing limit unless the user asked for it. Finish with `daily-gate`.
