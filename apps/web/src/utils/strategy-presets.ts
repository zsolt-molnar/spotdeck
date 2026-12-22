import {
  DEFAULT_BEAR_CAPITULATION_PARAMS,
  DEFAULT_BULL_MOMENTUM_PARAMS,
  DEFAULT_PARAMS_BY_STRATEGY,
  DEFAULT_PRESET_BY_STRATEGY,
  DEFAULT_THRESHOLD_DIP_PARAMS,
  type ExecutionMode,
  type RuntimeConfig,
  STRATEGY_PRESETS_BY_STRATEGY,
  type StrategyName,
  type StrategyPreset,
} from '@spotdeck/shared';
import type { Decimal } from 'decimal.js';
import { toDecimal } from './format';

/** Take profit below this share of the stop loss is flagged as a poor risk/reward. */
const MIN_REWARD_TO_RISK = '0.35';

/** The form fields a preset can set. Numbers are strings because they fill text inputs. */
export interface PresetFields {
  strategyId: StrategyName;
  watchPairs: string[];
  executionMode: ExecutionMode;
  maxSpreadPct: string;
  cooldownSeconds: string;
  lookbackMinutes: string;
  dipPct: string;
  reboundConfirmPct: string;
  fastEmaTicks: string;
  slowEmaTicks: string;
  breakoutLookbackMinutes: string;
  breakoutBufferPct: string;
  flushDropPct: string;
  stabilizeTicks: string;
  takeProfitPct: string;
  trailDropPct: string;
  stopLossPct: string;
  maxHoldMinutes: string;
  estimatedTakerFeeBps: string;
  makerEntryTimeoutSec: string;
  makerExitTimeoutSec: string;
}

/** The editable settings as form text. Fields of inactive strategies get their defaults. */
export function toForm(cfg: RuntimeConfig) {
  const p = cfg.strategyParams;
  const td = 'dipPct' in p ? p : DEFAULT_THRESHOLD_DIP_PARAMS;
  const bm = 'fastEmaTicks' in p ? p : DEFAULT_BULL_MOMENTUM_PARAMS;
  const bc = 'flushDropPct' in p ? p : DEFAULT_BEAR_CAPITULATION_PARAMS;

  return {
    strategyId: cfg.strategyId,
    watchPairs: cfg.watchPairs,
    executionMode: p.executionMode,
    maxOrderQuoteSize: cfg.maxOrderQuoteSize,
    maxSpreadPct: cfg.maxSpreadPct,
    maxDailyLossQuote: cfg.maxDailyLossQuote,
    maxOpenPositions: String(cfg.maxOpenPositions),
    cooldownSeconds: String(cfg.cooldownSeconds),
    pollIntervalMs: String(cfg.pollIntervalMs),
    lookbackMinutes: String('lookbackMinutes' in p ? p.lookbackMinutes : td.lookbackMinutes),
    dipPct: td.dipPct,
    reboundConfirmPct: 'reboundConfirmPct' in p ? p.reboundConfirmPct : td.reboundConfirmPct,
    fastEmaTicks: String(bm.fastEmaTicks),
    slowEmaTicks: String(bm.slowEmaTicks),
    breakoutLookbackMinutes: String(bm.breakoutLookbackMinutes),
    breakoutBufferPct: bm.breakoutBufferPct,
    flushDropPct: bc.flushDropPct,
    stabilizeTicks: String(bc.stabilizeTicks),
    takeProfitPct: p.takeProfitPct,
    trailDropPct: p.trailDropPct,
    stopLossPct: p.stopLossPct,
    maxHoldMinutes: String(p.maxHoldMinutes),
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
  };
}

export type Form = ReturnType<typeof toForm>;

/** Execution and exit settings that every strategy has. */
const COMMON_KEYS = [
  'executionMode',
  'takeProfitPct',
  'trailDropPct',
  'stopLossPct',
  'maxHoldMinutes',
  'estimatedTakerFeeBps',
  'makerEntryTimeoutSec',
  'makerExitTimeoutSec',
] as const satisfies ReadonlyArray<keyof Form>;

const ENTRY_KEYS = {
  threshold_dip: ['lookbackMinutes', 'dipPct', 'reboundConfirmPct'],
  bull_momentum: ['fastEmaTicks', 'slowEmaTicks', 'breakoutLookbackMinutes', 'breakoutBufferPct'],
  bear_capitulation: ['lookbackMinutes', 'flushDropPct', 'stabilizeTicks', 'reboundConfirmPct'],
} as const satisfies Record<StrategyName, ReadonlyArray<keyof Form>>;

const PORTFOLIO_KEYS = [
  'strategyId',
  'watchPairs',
  'maxOrderQuoteSize',
  'maxSpreadPct',
  'maxDailyLossQuote',
  'maxOpenPositions',
  'cooldownSeconds',
  'pollIntervalMs',
] as const satisfies ReadonlyArray<keyof Form>;

/** True when Apply would change a setting. Leftovers from other strategies do not count. */
export function hasDraftChanges(draft: Form, saved: Form): boolean {
  const keys: Array<keyof Form> = [
    ...PORTFOLIO_KEYS,
    ...COMMON_KEYS,
    ...ENTRY_KEYS[draft.strategyId],
  ];
  return keys.some((key) => !sameValue(draft[key], saved[key]));
}

/** Keeps user caps. Max hold is kept too, unless the strategy changes or the preset sets it. */
export function loadPresetIntoForm(form: Form, preset: StrategyPreset): Form {
  const maxHoldMinutes =
    form.strategyId === preset.strategyId
      ? form.maxHoldMinutes
      : String(DEFAULT_PARAMS_BY_STRATEGY[preset.strategyId].maxHoldMinutes);
  return { ...form, maxHoldMinutes, ...presetToForm(preset) };
}

/** True when the saved config already uses the preset. The watchlist is the user's choice. */
export function isPresetApplied(config: RuntimeConfig, preset: StrategyPreset): boolean {
  return matchesPreset({ ...toForm(config), watchPairs: [...preset.watchPairs] }, preset);
}

export function presetsForStrategy(strategyId: StrategyName): readonly StrategyPreset[] {
  return STRATEGY_PRESETS_BY_STRATEGY[strategyId];
}

export function defaultPresetForStrategy(strategyId: StrategyName): StrategyPreset {
  return DEFAULT_PRESET_BY_STRATEGY[strategyId];
}

/** Only the fields the preset sets, so spreading it over a form keeps user caps intact. */
export function presetToForm(preset: StrategyPreset): Partial<PresetFields> {
  const { strategyParams: p } = preset;
  const common: Partial<PresetFields> = {
    strategyId: preset.strategyId,
    watchPairs: [...preset.watchPairs],
    executionMode: p.executionMode,
    maxSpreadPct: preset.maxSpreadPct,
    cooldownSeconds: String(preset.cooldownSeconds),
    takeProfitPct: p.takeProfitPct,
    trailDropPct: p.trailDropPct,
    stopLossPct: p.stopLossPct,
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
  };

  switch (preset.strategyId) {
    case 'threshold_dip':
      return {
        ...common,
        lookbackMinutes: String(preset.strategyParams.lookbackMinutes),
        dipPct: preset.strategyParams.dipPct,
        reboundConfirmPct: preset.strategyParams.reboundConfirmPct,
      };
    case 'bull_momentum':
      return {
        ...common,
        fastEmaTicks: String(preset.strategyParams.fastEmaTicks),
        slowEmaTicks: String(preset.strategyParams.slowEmaTicks),
        breakoutLookbackMinutes: String(preset.strategyParams.breakoutLookbackMinutes),
        breakoutBufferPct: preset.strategyParams.breakoutBufferPct,
      };
    case 'bear_capitulation':
      return {
        ...common,
        lookbackMinutes: String(preset.strategyParams.lookbackMinutes),
        flushDropPct: preset.strategyParams.flushDropPct,
        stabilizeTicks: String(preset.strategyParams.stabilizeTicks),
        reboundConfirmPct: preset.strategyParams.reboundConfirmPct,
        maxHoldMinutes: String(preset.strategyParams.maxHoldMinutes),
      };
  }
}

function sameValue(actual: string | string[], expected: string | string[]): boolean {
  if (Array.isArray(actual) || Array.isArray(expected)) {
    return [...actual].sort().join(',') === [...expected].sort().join(',');
  }
  const expectedNumber = toDecimal(expected);
  return expectedNumber ? (toDecimal(actual)?.eq(expectedNumber) ?? false) : actual === expected;
}

/** The preset whose fields all equal the form's; `2` and `2.0` count as equal. */
export function findMatchingPreset(form: PresetFields): StrategyPreset | undefined {
  return presetsForStrategy(form.strategyId).find((preset) => matchesPreset(form, preset));
}

function matchesPreset(form: PresetFields, preset: StrategyPreset): boolean {
  const expected = presetToForm(preset);
  return (Object.keys(expected) as Array<keyof PresetFields>).every((key) => {
    const value = expected[key];
    return value !== undefined && sameValue(form[key], value);
  });
}

/** Take profit left after the trail and two taker fees. Null while a field is partly typed. */
export function minNetProfitPct(
  form: Pick<PresetFields, 'takeProfitPct' | 'trailDropPct' | 'estimatedTakerFeeBps'>,
): Decimal | null {
  const takeProfit = toDecimal(form.takeProfitPct);
  const trailDrop = toDecimal(form.trailDropPct);
  const takerFeePct = toDecimal(form.estimatedTakerFeeBps)?.div(100);
  if (!takeProfit || !trailDrop || !takerFeePct) {
    return null;
  }
  return takeProfit.minus(trailDrop).minus(takerFeePct.mul(2));
}

/** False while either field is empty or partly typed, and when the stop is off. */
export function hasPoorRiskReward(takeProfitPct: string, stopLossPct: string): boolean {
  const takeProfit = toDecimal(takeProfitPct);
  const stopLoss = toDecimal(stopLossPct);
  return !!takeProfit && !!stopLoss?.gt(0) && takeProfit.lt(stopLoss.mul(MIN_REWARD_TO_RISK));
}
