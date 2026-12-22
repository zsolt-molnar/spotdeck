import {
  DEFAULT_RUNTIME_CONFIG,
  MAX_SPREAD_PCT_LIMIT,
  MIN_MAKER_TIMEOUT_SEC,
  type RuntimeConfig,
  type RuntimeConfigBody,
  decimalString,
  isTradablePair,
  pairStringSchema,
  runtimeConfigBodySchema,
  strategyParamsSchema,
} from '@spotdeck/shared';
import { roundTripFeeRate } from '../strategies/exit-levels.js';
import { d } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';

export const DEFAULT_CONFIG: RuntimeConfig = DEFAULT_RUNTIME_CONFIG;

export function mergeConfig(current: RuntimeConfig, patch: RuntimeConfigBody): RuntimeConfig {
  const { strategyParams, dryRun: _fixedAtBoot, ...rest } = patch;
  return {
    ...current,
    ...rest,
    strategyParams: strategyParamsSchema.parse({ ...current.strategyParams, ...strategyParams }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a well-formed pair in another quote currency. Malformed pairs are left to validation. */
function isUntradable(pair: unknown): boolean {
  const parsed = pairStringSchema.safeParse(pair);
  return parsed.success && !isTradablePair(parsed.data);
}

/**
 * Moves values saved under older, looser bounds to the nearest allowed value, and drops pairs in
 * quote currencies that are no longer traded. Without this, one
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
  if (isUntradable(saved.activePair)) {
    next.activePair = DEFAULT_CONFIG.activePair;
    adjusted.push('activePair');
  }
  if (Array.isArray(saved.watchPairs) && saved.watchPairs.some(isUntradable)) {
    const kept = saved.watchPairs.filter((pair) => !isUntradable(pair));
    next.watchPairs = kept.length > 0 ? kept : DEFAULT_CONFIG.watchPairs;
    adjusted.push('watchPairs');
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

/** Loads saved settings. Unknown keys, such as the old dip/bounce thresholds, are dropped. */
export function loadRuntimeConfig(saved: unknown, dryRun: boolean): RuntimeConfig {
  const base = { ...DEFAULT_CONFIG, dryRun };
  if (!saved) {
    return base;
  }
  try {
    return mergeConfig(base, runtimeConfigBodySchema.parse(clampSavedSettings(saved)));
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
