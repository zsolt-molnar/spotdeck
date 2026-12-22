import {
  type AutoStrategyPreset,
  DEFAULT_WATCH_PAIRS,
  STRATEGY_PRESETS,
  runtimeConfigBodySchema,
  strategyParamsSchema,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { d } from '../src/utils/decimal.js';

/** Lowest margin any automatic preset may keep, even with a tight spread limit. */
const MIN_FRICTION_PCT = '0.38';

const autoPresets = STRATEGY_PRESETS.filter(
  (p): p is AutoStrategyPreset => p.strategyId === 'threshold_dip',
);

describe('strategy presets', () => {
  it('lists the six presets in display order', () => {
    expect(STRATEGY_PRESETS.map((p) => p.id)).toEqual([
      'smoke_test',
      'choppy_range',
      'balanced_24h',
      'bull_pullback',
      'high_vol_flush',
      'manual_only',
    ]);
    expect(autoPresets).toHaveLength(5);
  });

  it.each(STRATEGY_PRESETS)('$id is a valid config update', ({ id, label, summary, ...config }) => {
    // Strict, so a misspelled or unknown field fails instead of being dropped.
    expect(() => runtimeConfigBodySchema.strict().parse(config)).not.toThrow();
  });

  it.each(STRATEGY_PRESETS)('$id leaves the user caps alone', (preset) => {
    for (const key of [
      'maxOrderQuoteSize',
      'maxDailyLossQuote',
      'maxOpenPositions',
      'pollIntervalMs',
    ]) {
      expect(preset).not.toHaveProperty(key);
    }
  });

  it('manual_only changes nothing but the strategy', () => {
    const manual = STRATEGY_PRESETS.find((p) => p.id === 'manual_only');
    expect(Object.keys(manual ?? {}).sort()).toEqual(['id', 'label', 'strategyId', 'summary']);
    expect(manual?.strategyId).toBe('manual_only');
  });

  it.each(autoPresets)('$id has valid parameters and shared defaults', (preset) => {
    expect(() => strategyParamsSchema.parse(preset.strategyParams)).not.toThrow();
    expect(preset.watchPairs).toEqual(DEFAULT_WATCH_PAIRS);
    expect(preset.strategyParams).toMatchObject({
      executionMode: 'maker_prefer',
      estimatedTakerFeeBps: '9',
    });
  });

  it.each(autoPresets)('$id clears worst-case fees and spread after the trail', (preset) => {
    const { takeProfitPct, trailDropPct, estimatedTakerFeeBps } = preset.strategyParams;
    const margin = d(takeProfitPct).minus(trailDropPct);
    const friction = d(estimatedTakerFeeBps).mul(2).div(100).plus(preset.maxSpreadPct);
    expect(margin.gt(friction), `${margin} must be above ${friction}`).toBe(true);
    expect(margin.gte(MIN_FRICTION_PCT), `${margin} must be at least ${MIN_FRICTION_PCT}`).toBe(
      true,
    );
  });
});
