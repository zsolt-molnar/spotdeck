import { STRATEGY_PRESETS, type StrategyPresetId } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import {
  type PresetFields,
  findMatchingPreset,
  hasPoorRiskReward,
  minNetProfitPct,
  presetToForm,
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

function load(id: StrategyPresetId) {
  const preset = STRATEGY_PRESETS.find((p) => p.id === id);
  if (!preset) {
    throw new Error(`Missing preset ${id}`);
  }
  return { ...CUSTOM_FORM, ...presetToForm(preset) };
}

describe('loading a preset', () => {
  it.each(STRATEGY_PRESETS)('$id matches itself and keeps the user caps', ({ id }) => {
    const form = load(id);
    expect(findMatchingPreset(form)?.id).toBe(id);
    expect(form).toMatchObject({
      maxOrderQuoteSize: '123',
      maxDailyLossQuote: '45',
      maxHoldMinutes: '6',
    });
  });

  it('fills whole numbers as text', () => {
    expect(load('smoke_test')).toMatchObject({
      lookbackMinutes: '30',
      cooldownSeconds: '30',
      makerEntryTimeoutSec: '35',
      makerExitTimeoutSec: '25',
    });
  });

  it('changes only the strategy for manual_only', () => {
    expect(load('manual_only')).toEqual({ ...CUSTOM_FORM, strategyId: 'manual_only' });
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
  it.each(STRATEGY_PRESETS.filter((p) => p.strategyId === 'threshold_dip'))(
    '$id raises no risk/reward warning',
    ({ id }) => {
      const form = load(id);
      expect(hasPoorRiskReward(form.takeProfitPct, form.stopLossPct)).toBe(false);
    },
  );

  it('flags a take-profit below 35% of the stop, but not at it', () => {
    expect(hasPoorRiskReward('0.69', '2')).toBe(true);
    expect(hasPoorRiskReward('0.7', '2')).toBe(false);
    expect(hasPoorRiskReward('0.1', '0')).toBe(false);
    expect(hasPoorRiskReward('', '2')).toBe(false);
    expect(hasPoorRiskReward('1', '')).toBe(false);
  });
});
