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

describe('strategy presets', () => {
  it('groups the five presets by strategy in display order', () => {
    expect(STRATEGY_PRESETS_BY_STRATEGY.daily_trend_breakout.map((p) => p.id)).toEqual([
      'standard_20d',
      'slow_40d',
    ]);
    expect(STRATEGY_PRESETS_BY_STRATEGY.daily_ma_trend.map((p) => p.id)).toEqual([
      'ema_20_50',
      'sma_50_filter',
    ]);
    expect(STRATEGY_PRESETS_BY_STRATEGY.swing_pullback.map((p) => p.id)).toEqual(['deep_swing_4h']);
    expect(STRATEGY_PRESETS).toHaveLength(5);
  });

  it('defines a valid default preset for each strategy', () => {
    for (const strategy of [
      'daily_trend_breakout',
      'daily_ma_trend',
      'swing_pullback',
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
      if (preset.strategyId === 'swing_pullback') {
        // Positive reward:risk asymmetry (> 1.5x).
        const rr = d(preset.strategyParams.targetAtrMultiple).div(
          preset.strategyParams.stopAtrMultiple,
        );
        expect(rr.gt('1.5'), `${rr} must exceed 1.5x`).toBe(true);
      }
    },
  );
});
