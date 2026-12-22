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
  hasPoorRiskReward,
  isPresetApplied,
  loadPresetIntoForm,
  minNetProfitPct,
  presetToForm,
  presetsForStrategy,
  toForm,
} from '../src/utils/strategy-presets';

/** Matches no preset. */
const CUSTOM_FORM = {
  strategyId: 'threshold_dip',
  watchPairs: ['DOGE/USD'],
  executionMode: 'market_only',
  maxSpreadPct: '1',
  cooldownSeconds: '7',
  lookbackMinutes: '7',
  dipPct: '7',
  reboundConfirmPct: '1',
  fastEmaTicks: '7',
  slowEmaTicks: '19',
  breakoutLookbackMinutes: '11',
  breakoutBufferPct: '1',
  flushDropPct: '7',
  stabilizeTicks: '9',
  takeProfitPct: '7',
  trailDropPct: '1',
  stopLossPct: '7',
  estimatedTakerFeeBps: '7',
  makerEntryTimeoutSec: '17',
  makerExitTimeoutSec: '17',
  maxOrderQuoteSize: '123',
  maxDailyLossQuote: '45',
  maxHoldMinutes: '6',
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
    if (preset.strategyId === 'bear_capitulation') {
      expect(form.maxHoldMinutes).toBe(String(preset.strategyParams.maxHoldMinutes));
    } else {
      expect(form.maxHoldMinutes).toBe('6');
    }
  });

  it('fills whole numbers as text across all 3 strategies', () => {
    expect(load('smoke_test')).toMatchObject({
      lookbackMinutes: '30',
      cooldownSeconds: '30',
      makerEntryTimeoutSec: '35',
      makerExitTimeoutSec: '25',
    });
    expect(load('bull_breakout')).toMatchObject({
      fastEmaTicks: '12',
      slowEmaTicks: '36',
      breakoutLookbackMinutes: '30',
      breakoutBufferPct: '0.15',
    });
    expect(load('deep_flush')).toMatchObject({
      lookbackMinutes: '120',
      flushDropPct: '4.0',
      stabilizeTicks: '4',
      maxHoldMinutes: '120',
    });
  });

  it('filters presets and defaults by strategyId', () => {
    expect(presetsForStrategy('threshold_dip').map((p) => p.id)).toEqual([
      'smoke_test',
      'choppy_range',
      'balanced_24h',
    ]);
    expect(presetsForStrategy('bull_momentum').map((p) => p.id)).toEqual([
      'bull_breakout',
      'bull_pullback',
    ]);
    expect(presetsForStrategy('bear_capitulation').map((p) => p.id)).toEqual([
      'deep_flush',
      'defensive_bounce',
    ]);
    expect(defaultPresetForStrategy('threshold_dip')?.id).toBe('balanced_24h');
    expect(defaultPresetForStrategy('bull_momentum')?.id).toBe('bull_breakout');
    expect(defaultPresetForStrategy('bear_capitulation')?.id).toBe('deep_flush');
  });
});

describe('findMatchingPreset', () => {
  it('ignores watchlist order and trailing zeros', () => {
    const form = {
      ...load('balanced_24h'),
      watchPairs: ['SOL/USD', 'BTC/USD', 'ETH/USD'],
      dipPct: '2',
    };
    expect(findMatchingPreset(form)?.id).toBe('balanced_24h');
  });

  it('finds nothing for custom, changed or partly typed values', () => {
    const form = load('balanced_24h');
    expect(findMatchingPreset(CUSTOM_FORM)).toBeUndefined();
    expect(findMatchingPreset({ ...form, dipPct: '2.1' })).toBeUndefined();
    expect(findMatchingPreset({ ...form, dipPct: '' })).toBeUndefined();
    expect(findMatchingPreset({ ...form, watchPairs: ['BTC/USD'] })).toBeUndefined();
    expect(findMatchingPreset({ ...form, executionMode: 'market_only' })).toBeUndefined();
    expect(findMatchingPreset({ ...load('bull_breakout'), fastEmaTicks: '11' })).toBeUndefined();
    expect(findMatchingPreset({ ...load('deep_flush'), maxHoldMinutes: '90' })).toBeUndefined();
  });
});

describe('drafting a recommended preset', () => {
  const config: RuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    maxOrderQuoteSize: '123',
    maxDailyLossQuote: '45',
    maxOpenPositions: 2,
    strategyParams: { ...DEFAULT_RUNTIME_CONFIG.strategyParams, maxHoldMinutes: 240 },
  };
  const saved = toForm(config);

  it.each(STRATEGY_PRESETS)('$id keeps the caps and counts as unapplied', (preset) => {
    const draft = loadPresetIntoForm(saved, preset);
    expect(findMatchingPreset(draft)?.id).toBe(preset.id);
    expect(draft).toMatchObject({
      maxOrderQuoteSize: '123',
      maxDailyLossQuote: '45',
      maxOpenPositions: '2',
    });
    expect(hasDraftChanges(draft, saved)).toBe(true);
  });

  it('keeps max hold within a strategy and resets it when the strategy changes', () => {
    const hold = (id: StrategyPresetId) => loadPresetIntoForm(saved, presetById(id)).maxHoldMinutes;
    expect(hold('choppy_range')).toBe('240');
    expect(hold('bull_breakout')).toBe('0');
    expect(hold('deep_flush')).toBe('120');
  });

  it('ignores formatting and fields of other strategies when looking for changes', () => {
    expect(hasDraftChanges({ ...saved, dipPct: '2.00', fastEmaTicks: '99' }, saved)).toBe(false);
    expect(hasDraftChanges({ ...saved, dipPct: '' }, saved)).toBe(true);
    expect(hasDraftChanges({ ...saved, maxOrderQuoteSize: '124' }, saved)).toBe(true);
  });

  it('reports a preset as applied whatever the watchlist', () => {
    const preset = presetById('deep_flush');
    if (preset.strategyId !== 'bear_capitulation') {
      throw new Error('deep_flush should be a bear_capitulation preset');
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
    expect(isPresetApplied(applied, presetById('defensive_bounce'))).toBe(false);
    expect(isPresetApplied({ ...applied, strategyId: 'threshold_dip' }, preset)).toBe(false);
    expect(isPresetApplied({ ...applied, maxSpreadPct: '1' }, preset)).toBe(false);
  });
});

describe('minNetProfitPct', () => {
  const net = (takeProfitPct: string, trailDropPct = '0.15', estimatedTakerFeeBps = '9') =>
    minNetProfitPct({ takeProfitPct, trailDropPct, estimatedTakerFeeBps })?.toFixed();

  it('subtracts the trail and two taker fees exactly', () => {
    expect(net('0.55')).toBe('0.22');
    expect(net('0.33')).toBe('0');
    expect(net('0.3')).toBe('-0.03');
  });

  it('is empty while a field is partly typed', () => {
    expect(net('')).toBeUndefined();
    expect(net('1', '.')).toBeUndefined();
    expect(net('1', '0.1', '')).toBeUndefined();
  });
});

describe('form guardrails', () => {
  it.each(STRATEGY_PRESETS)('$id raises no risk/reward warning', ({ id }) => {
    const form = load(id);
    expect(hasPoorRiskReward(form.takeProfitPct, form.stopLossPct)).toBe(false);
  });

  it('flags a take-profit below 35% of the stop, but not at it', () => {
    expect(hasPoorRiskReward('0.69', '2')).toBe(true);
    expect(hasPoorRiskReward('0.7', '2')).toBe(false);
    expect(hasPoorRiskReward('0.1', '0')).toBe(false);
    expect(hasPoorRiskReward('', '2')).toBe(false);
    expect(hasPoorRiskReward('1', '')).toBe(false);
  });
});
