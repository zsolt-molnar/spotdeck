import {
  DEFAULT_RUNTIME_CONFIG,
  type RuntimeConfig,
  STRATEGY_PRESETS,
  type StrategyPresetId,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import {
  type PresetFields,
  defaultPresetForStrategy,
  findMatchingPreset,
  hasDraftChanges,
  hasPoorAsymmetry,
  isPresetApplied,
  loadPresetIntoForm,
  presetToForm,
  presetsForStrategy,
  rewardToRiskRatio,
  toForm,
} from '../src/utils/strategy-presets';

/** Matches no preset. */
const CUSTOM_FORM = {
  strategyId: 'daily_trend_breakout',
  watchPairs: ['DOGE/USD'],
  executionMode: 'market_only',
  maxSpreadPct: '1',
  cooldownSeconds: '7',
  estimatedTakerFeeBps: '7',
  makerEntryTimeoutSec: '17',
  makerExitTimeoutSec: '17',
  breakoutDays: '13',
  atrPeriod: '11',
  atrExitMultiple: '4.5',
  hardStopPct: '8',
  mode: 'ema_cross',
  fastPeriod: '7',
  slowPeriod: '29',
  confirmCloses: '3',
  atrStopMultiple: '2',
  trendEmaDays: '42',
  pullbackAtrMultiple: '1.7',
  stopAtrMultiple: '1.1',
  targetAtrMultiple: '3.1',
  maxHoldHours: '36',
  maxOrderQuoteSize: '123',
  maxDailyLossQuote: '45',
} satisfies PresetFields & Record<string, unknown>;

function presetById(id: StrategyPresetId) {
  const preset = STRATEGY_PRESETS.find((p) => p.id === id);
  if (!preset) {
    throw new Error(`Missing preset ${id}`);
  }
  return preset;
}

function load(id: StrategyPresetId) {
  return { ...CUSTOM_FORM, ...presetToForm(presetById(id)) };
}

describe('loading a preset', () => {
  it.each(STRATEGY_PRESETS)('$id matches itself and keeps user portfolio caps', (preset) => {
    const form = load(preset.id);
    expect(findMatchingPreset(form)?.id).toBe(preset.id);
    expect(form).toMatchObject({
      maxOrderQuoteSize: '123',
      maxDailyLossQuote: '45',
    });
  });

  it('fills whole numbers as text across all 3 strategies', () => {
    expect(load('standard_20d')).toMatchObject({
      breakoutDays: '20',
      atrPeriod: '14',
      atrExitMultiple: '3.0',
      hardStopPct: '0',
    });
    expect(load('ema_20_50')).toMatchObject({
      mode: 'ema_cross',
      fastPeriod: '20',
      slowPeriod: '50',
      confirmCloses: '1',
    });
    expect(load('deep_swing_4h')).toMatchObject({
      trendEmaDays: '50',
      atrPeriod: '14',
      pullbackAtrMultiple: '2.8',
      stopAtrMultiple: '1.5',
      targetAtrMultiple: '3.5',
      maxHoldHours: '72',
    });
  });

  it('filters presets and defaults by strategyId', () => {
    expect(presetsForStrategy('daily_trend_breakout').map((p) => p.id)).toEqual([
      'standard_20d',
      'slow_40d',
    ]);
    expect(presetsForStrategy('daily_ma_trend').map((p) => p.id)).toEqual([
      'ema_20_50',
      'sma_50_filter',
    ]);
    expect(presetsForStrategy('swing_pullback').map((p) => p.id)).toEqual(['deep_swing_4h']);
    expect(defaultPresetForStrategy('daily_trend_breakout')?.id).toBe('standard_20d');
    expect(defaultPresetForStrategy('daily_ma_trend')?.id).toBe('ema_20_50');
    expect(defaultPresetForStrategy('swing_pullback')?.id).toBe('deep_swing_4h');
  });
});

describe('findMatchingPreset', () => {
  it('ignores watchlist order and trailing zeros', () => {
    const form = {
      ...load('standard_20d'),
      watchPairs: ['SOL/USD', 'BTC/USD', 'ETH/USD'],
      atrExitMultiple: '3',
    };
    expect(findMatchingPreset(form)?.id).toBe('standard_20d');
  });

  it('finds nothing for custom, changed or partly typed values', () => {
    const form = load('standard_20d');
    expect(findMatchingPreset(CUSTOM_FORM)).toBeUndefined();
    expect(findMatchingPreset({ ...form, breakoutDays: '21' })).toBeUndefined();
    expect(findMatchingPreset({ ...form, atrExitMultiple: '' })).toBeUndefined();
    expect(findMatchingPreset({ ...form, watchPairs: ['BTC/USD'] })).toBeUndefined();
    expect(findMatchingPreset({ ...form, executionMode: 'market_only' })).toBeUndefined();
    expect(findMatchingPreset({ ...load('ema_20_50'), fastPeriod: '19' })).toBeUndefined();
    expect(findMatchingPreset({ ...load('deep_swing_4h'), maxHoldHours: '48' })).toBeUndefined();
  });
});

describe('drafting a recommended preset', () => {
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    maxOrderQuoteSize: '123',
    maxDailyLossQuote: '45',
    maxOpenPositions: 2,
  };
  const saved = toForm(config);

  it.each(STRATEGY_PRESETS.filter((p) => p.id !== 'standard_20d'))(
    '$id keeps the caps and counts as unapplied',
    (preset) => {
      const draft = loadPresetIntoForm(saved, preset);
      expect(findMatchingPreset(draft)?.id).toBe(preset.id);
      expect(draft).toMatchObject({
        maxOrderQuoteSize: '123',
        maxDailyLossQuote: '45',
        maxOpenPositions: '2',
      });
      expect(hasDraftChanges(draft, saved)).toBe(true);
    },
  );

  it('ignores formatting and fields of other strategies when looking for changes', () => {
    expect(hasDraftChanges({ ...saved, atrExitMultiple: '3.00', fastPeriod: '99' }, saved)).toBe(
      false,
    );
    expect(hasDraftChanges({ ...saved, atrExitMultiple: '' }, saved)).toBe(true);
    expect(hasDraftChanges({ ...saved, maxOrderQuoteSize: '124' }, saved)).toBe(true);
  });

  it('reports a preset as applied whatever the watchlist', () => {
    const preset = presetById('deep_swing_4h');
    if (preset.strategyId !== 'swing_pullback') {
      throw new Error('deep_swing_4h should be a swing_pullback preset');
    }
    const applied: RuntimeConfig = {
      ...config,
      strategyId: preset.strategyId,
      watchPairs: ['ETH/USD'],
      maxSpreadPct: preset.maxSpreadPct,
      cooldownSeconds: preset.cooldownSeconds,
      strategyParams: preset.strategyParams,
    };
    expect(isPresetApplied(applied, preset)).toBe(true);
    expect(isPresetApplied(applied, presetById('slow_40d'))).toBe(false);
    expect(isPresetApplied({ ...applied, strategyId: 'daily_trend_breakout' }, preset)).toBe(false);
    expect(isPresetApplied({ ...applied, maxSpreadPct: '1' }, preset)).toBe(false);
  });
});

describe('risk/reward helpers', () => {
  it('computes swing_pullback reward:risk ratio and flags poor asymmetry (< 1.5x)', () => {
    expect(rewardToRiskRatio('2.5', '1.2')?.toFixed(2)).toBe('2.08');
    expect(hasPoorAsymmetry('1.49', '1.0')).toBe(true);
    expect(hasPoorAsymmetry('1.5', '1.0')).toBe(false);
    expect(hasPoorAsymmetry('2.5', '1.2')).toBe(false);
    expect(hasPoorAsymmetry('', '1.2')).toBe(false);
  });

  it.each(STRATEGY_PRESETS.filter((p) => p.strategyId === 'swing_pullback'))(
    '$id raises no risk/reward warning',
    ({ id }) => {
      const form = load(id);
      expect(hasPoorAsymmetry(form.targetAtrMultiple, form.stopAtrMultiple)).toBe(false);
    },
  );
});
