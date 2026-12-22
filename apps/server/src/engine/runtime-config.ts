import {
  DEFAULT_BEAR_CAPITULATION_PARAMS,
  DEFAULT_PARAMS_BY_STRATEGY,
  DEFAULT_RUNTIME_CONFIG,
  MAX_SPREAD_PCT_LIMIT,
  MIN_MAKER_TIMEOUT_SEC,
  type RuntimeConfig,
  type RuntimeConfigBody,
  type StrategyParams,
  decimalString,
  runtimeConfigBodySchema,
  strategyParamsSchemaFor,
} from '@spotdeck/shared';
import { roundTripFeeRate } from '../strategies/exit-levels.js';
import { d } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';

export const DEFAULT_CONFIG: RuntimeConfig = DEFAULT_RUNTIME_CONFIG;

function mergeStrategyParams(current: RuntimeConfig, patch: RuntimeConfigBody): StrategyParams {
  const nextStrategyId = patch.strategyId ?? current.strategyId;
  const schema = strategyParamsSchemaFor(nextStrategyId);
  if (nextStrategyId === current.strategyId) {
    return schema.parse({ ...current.strategyParams, ...patch.strategyParams });
  }

  // Switching strategies starts from the new strategy's defaults while preserving shared execution
  // settings so incompatible thresholds from the previous strategy never leak across schemas.
  const sharedExecution = {
    executionMode: current.strategyParams.executionMode,
    estimatedTakerFeeBps: current.strategyParams.estimatedTakerFeeBps,
    makerEntryTimeoutSec: current.strategyParams.makerEntryTimeoutSec,
    makerExitTimeoutSec: current.strategyParams.makerExitTimeoutSec,
  };
  return schema.parse({
    ...DEFAULT_PARAMS_BY_STRATEGY[nextStrategyId],
    ...sharedExecution,
    ...patch.strategyParams,
  });
}

export function mergeConfig(current: RuntimeConfig, patch: RuntimeConfigBody): RuntimeConfig {
  const { strategyParams: _params, dryRun: _fixedAtBoot, ...rest } = patch;
  return {
    ...current,
    ...rest,
    strategyParams: mergeStrategyParams(current, patch),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `manual_only` no longer exists. Its saved parameters may belong to any strategy. */
function replaceManualOnly(saved: unknown): unknown {
  if (!isRecord(saved) || saved.strategyId !== 'manual_only') {
    return saved;
  }
  logger.warn('Saved strategy manual_only was removed; using threshold_dip');
  const { strategyParams, ...rest } = saved;
  const keepParams = isRecord(strategyParams) && 'dipPct' in strategyParams;
  return { ...rest, strategyId: 'threshold_dip', ...(keepParams ? { strategyParams } : {}) };
}

/**
 * Moves values saved under older, looser bounds to the nearest allowed value. Without this, one
 * outdated field would fail validation and discard every other setting the operator saved.
 * The stored row is not rewritten; it changes only when the operator applies settings.
 */
function clampSavedSettings(saved: unknown): unknown {
  if (!isRecord(saved)) {
    return saved;
  }
  const next = { ...saved };
  const adjusted: string[] = [];
  const spread = decimalString.safeParse(saved.maxSpreadPct);
  if (spread.success && d(spread.data).gt(MAX_SPREAD_PCT_LIMIT)) {
    next.maxSpreadPct = MAX_SPREAD_PCT_LIMIT;
    adjusted.push('maxSpreadPct');
  }
  if (isRecord(saved.strategyParams)) {
    const params = { ...saved.strategyParams };
    for (const key of ['makerEntryTimeoutSec', 'makerExitTimeoutSec'] as const) {
      const value = params[key];
      if (typeof value === 'number' && value < MIN_MAKER_TIMEOUT_SEC) {
        params[key] = MIN_MAKER_TIMEOUT_SEC;
        adjusted.push(key);
      }
    }
    if (
      saved.strategyId === 'bear_capitulation' &&
      typeof params.maxHoldMinutes === 'number' &&
      params.maxHoldMinutes < 1
    ) {
      params.maxHoldMinutes = DEFAULT_BEAR_CAPITULATION_PARAMS.maxHoldMinutes;
      adjusted.push('maxHoldMinutes');
    }
    next.strategyParams = params;
  }
  if (adjusted.length > 0) {
    logger.warn({ adjusted }, 'Saved settings were outside the current limits and were adjusted');
  }
  return next;
}

/** Loads saved settings. Unknown keys, such as the old dip/bounce thresholds, are dropped. */
export function loadRuntimeConfig(saved: unknown, dryRun: boolean): RuntimeConfig {
  const base = { ...DEFAULT_CONFIG, dryRun };
  if (!saved) {
    return base;
  }
  try {
    const current = clampSavedSettings(replaceManualOnly(saved));
    return mergeConfig(base, runtimeConfigBodySchema.parse(current));
  } catch (err) {
    logger.warn({ err }, 'Saved settings are invalid; using defaults');
    return base;
  }
}

export function configWarnings(config: RuntimeConfig): string[] {
  const frictionPct = roundTripFeeRate(config.strategyParams).mul(100);
  return d(config.strategyParams.takeProfitPct).lt(frictionPct)
    ? [
        `Take profit ${config.strategyParams.takeProfitPct}% is below round-trip fees of ${frictionPct.toFixed()}%`,
      ]
    : [];
}
