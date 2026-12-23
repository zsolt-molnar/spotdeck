import {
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
import { d } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';

export const DEFAULT_CONFIG: RuntimeConfig = DEFAULT_RUNTIME_CONFIG;

const RETIRED_STRATEGIES = new Set([
  'manual_only',
  'threshold_dip',
  'bull_momentum',
  'bear_capitulation',
]);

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

/** Migrates removed strategies to `daily_trend_breakout` while keeping user portfolio caps. */
function replaceRetiredStrategy(saved: unknown): unknown {
  if (!isRecord(saved) || typeof saved.strategyId !== 'string') {
    return saved;
  }
  if (!RETIRED_STRATEGIES.has(saved.strategyId)) {
    return saved;
  }
  logger.warn(
    { retiredStrategyId: saved.strategyId },
    'Saved strategy was retired; using daily_trend_breakout',
  );
  const { strategyParams, ...rest } = saved;
  const preservedExecution = isRecord(strategyParams)
    ? {
        ...(strategyParams.executionMode !== undefined
          ? { executionMode: strategyParams.executionMode }
          : {}),
        ...(strategyParams.estimatedTakerFeeBps !== undefined
          ? { estimatedTakerFeeBps: strategyParams.estimatedTakerFeeBps }
          : {}),
        ...(strategyParams.makerEntryTimeoutSec !== undefined
          ? { makerEntryTimeoutSec: strategyParams.makerEntryTimeoutSec }
          : {}),
        ...(strategyParams.makerExitTimeoutSec !== undefined
          ? { makerExitTimeoutSec: strategyParams.makerExitTimeoutSec }
          : {}),
      }
    : undefined;
  return {
    ...rest,
    strategyId: DEFAULT_RUNTIME_CONFIG.strategyId,
    ...(preservedExecution && Object.keys(preservedExecution).length > 0
      ? { strategyParams: preservedExecution }
      : {}),
  };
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
    next.strategyParams = params;
  }
  if (adjusted.length > 0) {
    logger.warn({ adjusted }, 'Saved settings were outside the current limits and were adjusted');
  }
  return next;
}

/** Loads saved settings. Unknown keys from retired strategies are dropped safely. */
export function loadRuntimeConfig(saved: unknown, dryRun: boolean): RuntimeConfig {
  const base = { ...DEFAULT_CONFIG, dryRun };
  if (!saved) {
    return base;
  }
  try {
    const current = clampSavedSettings(replaceRetiredStrategy(saved));
    return mergeConfig(base, runtimeConfigBodySchema.parse(current));
  } catch (err) {
    logger.warn({ err }, 'Saved settings are invalid; using defaults');
    return base;
  }
}

export function configWarnings(config: RuntimeConfig): string[] {
  const params = config.strategyParams;
  if ('targetAtrMultiple' in params && 'stopAtrMultiple' in params) {
    if (d(params.targetAtrMultiple).lte(params.stopAtrMultiple)) {
      return [
        `Target ATR multiple (${params.targetAtrMultiple}x) is not above stop ATR multiple (${params.stopAtrMultiple}x)`,
      ];
    }
  }
  return [];
}
