import {
  DEFAULT_PRESET_BY_STRATEGY,
  DEFAULT_WATCH_PAIRS,
  STRATEGY_PRESETS,
  STRATEGY_PRESETS_BY_STRATEGY,
  type StrategyName,
  runtimeConfigBodySchema,
  strategyParamsSchemaFor,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { d } from '../src/utils/decimal.js';

/** Strict lower bound (`takeProfitPct - trailDropPct > 0.38%`) for worst-case taker + spread friction. */
const MIN_FRICTION_PCT = '0.38';

describe('strategy presets', () => {
  it('groups the seven presets by strategy in display order', () => {
    expect(STRATEGY_PRESETS_BY_STRATEGY.threshold_dip.map((p) => p.id)).toEqual([
      'smoke_test',
      'choppy_range',
      'balanced_24h',
    ]);
    expect(STRATEGY_PRESETS_BY_STRATEGY.bull_momentum.map((p) => p.id)).toEqual([
      'bull_breakout',
      'bull_pullback',
    ]);
    expect(STRATEGY_PRESETS_BY_STRATEGY.bear_capitulation.map((p) => p.id)).toEqual([
      'deep_flush',
      'defensive_bounce',
    ]);
    expect(STRATEGY_PRESETS).toHaveLength(7);
  });

  it('defines a valid default preset for each strategy', () => {
    for (const strategy of [
      'threshold_dip',
      'bull_momentum',
      'bear_capitulation',
    ] as StrategyName[]) {
      const def = DEFAULT_PRESET_BY_STRATEGY[strategy];
      expect(def.strategyId).toBe(strategy);
      expect(STRATEGY_PRESETS_BY_STRATEGY[strategy]).toContain(def);
    }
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

  it.each(STRATEGY_PRESETS)(
    '$id has valid strategy-specific parameters and shared defaults',
    (preset) => {
      const schema = strategyParamsSchemaFor(preset.strategyId);
      expect(() => schema.parse(preset.strategyParams)).not.toThrow();
      expect(preset.watchPairs).toEqual(DEFAULT_WATCH_PAIRS);
      expect(preset.strategyParams).toMatchObject({
        executionMode: 'maker_prefer',
        estimatedTakerFeeBps: '9',
      });
      if (preset.strategyId === 'bear_capitulation') {
        expect(preset.strategyParams.maxHoldMinutes).toBeGreaterThanOrEqual(1);
      }
    },
  );

  it.each(STRATEGY_PRESETS)(
    '$id strictly clears > 0.38% and worst-case taker fees + spread after trail',
    (preset) => {
      const { takeProfitPct, trailDropPct, estimatedTakerFeeBps } = preset.strategyParams;
      const margin = d(takeProfitPct).minus(trailDropPct);
      const friction = d(estimatedTakerFeeBps).mul(2).div(100).plus(preset.maxSpreadPct);
      expect(margin.gt(friction), `${margin} must be above ${friction}`).toBe(true);
      expect(
        margin.gt(MIN_FRICTION_PCT),
        `${margin} must be strictly above ${MIN_FRICTION_PCT}`,
      ).toBe(true);
    },
  );
});
