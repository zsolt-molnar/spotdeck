import {
  DEFAULT_DAILY_MA_TREND_PARAMS,
  DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  DEFAULT_PRESET_BY_STRATEGY,
  DEFAULT_SWING_PULLBACK_PARAMS,
  type ExecutionMode,
  type MaTrendMode,
  type RuntimeConfig,
  STRATEGY_PRESETS_BY_STRATEGY,
  type StrategyName,
  type StrategyPreset,
} from '@spotdeck/shared';
import type { Decimal } from 'decimal.js';
import { toDecimal } from './format';

/** Swing pullback target below 1.5x the stop is flagged as poor asymmetry. */
const MIN_SWING_REWARD_TO_RISK = '1.5';

/** The form fields a preset can set. Numbers are strings because they fill text inputs. */
export interface PresetFields {
  strategyId: StrategyName;
  watchPairs: string[];
  executionMode: ExecutionMode;
  maxSpreadPct: string;
  cooldownSeconds: string;
  estimatedTakerFeeBps: string;
  makerEntryTimeoutSec: string;
  makerExitTimeoutSec: string;
  // daily_trend_breakout
  breakoutDays: string;
  atrPeriod: string;
  atrExitMultiple: string;
  hardStopPct: string;
  // daily_ma_trend
  mode: MaTrendMode;
  fastPeriod: string;
  slowPeriod: string;
  confirmCloses: string;
  atrStopMultiple: string;
  // swing_pullback
  trendEmaDays: string;
  pullbackAtrMultiple: string;
  stopAtrMultiple: string;
  targetAtrMultiple: string;
  maxHoldHours: string;
}

/** The editable settings as form text. Fields of inactive strategies get their defaults. */
export function toForm(cfg: RuntimeConfig) {
  const p = cfg.strategyParams;
  const dtb = 'breakoutDays' in p ? p : DEFAULT_DAILY_TREND_BREAKOUT_PARAMS;
  const dmt = 'mode' in p ? p : DEFAULT_DAILY_MA_TREND_PARAMS;
  const sp = 'trendEmaDays' in p ? p : DEFAULT_SWING_PULLBACK_PARAMS;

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
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
    breakoutDays: String(dtb.breakoutDays),
    atrPeriod: String('atrPeriod' in p ? p.atrPeriod : dtb.atrPeriod),
    atrExitMultiple: dtb.atrExitMultiple,
    hardStopPct: dtb.hardStopPct,
    mode: dmt.mode,
    fastPeriod: String(dmt.fastPeriod),
    slowPeriod: String(dmt.slowPeriod),
    confirmCloses: String(dmt.confirmCloses),
    atrStopMultiple: dmt.atrStopMultiple,
    trendEmaDays: String(sp.trendEmaDays),
    pullbackAtrMultiple: sp.pullbackAtrMultiple,
    stopAtrMultiple: sp.stopAtrMultiple,
    targetAtrMultiple: sp.targetAtrMultiple,
    maxHoldHours: String(sp.maxHoldHours),
  };
}

export type Form = ReturnType<typeof toForm>;

/** Execution settings that every strategy shares. */
const COMMON_KEYS = [
  'executionMode',
  'estimatedTakerFeeBps',
  'makerEntryTimeoutSec',
  'makerExitTimeoutSec',
] as const satisfies ReadonlyArray<keyof Form>;

const STRATEGY_KEYS = {
  daily_trend_breakout: ['breakoutDays', 'atrPeriod', 'atrExitMultiple', 'hardStopPct'],
  daily_ma_trend: ['mode', 'fastPeriod', 'slowPeriod', 'confirmCloses', 'atrStopMultiple'],
  swing_pullback: [
    'trendEmaDays',
    'atrPeriod',
    'pullbackAtrMultiple',
    'stopAtrMultiple',
    'targetAtrMultiple',
    'maxHoldHours',
  ],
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
    ...STRATEGY_KEYS[draft.strategyId],
  ];
  return keys.some((key) => !sameValue(draft[key], saved[key]));
}

/** Keeps user portfolio caps intact while loading all strategy preset parameters. */
export function loadPresetIntoForm(form: Form, preset: StrategyPreset): Form {
  return { ...form, ...presetToForm(preset) };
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
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
  };

  switch (preset.strategyId) {
    case 'daily_trend_breakout':
      return {
        ...common,
        breakoutDays: String(preset.strategyParams.breakoutDays),
        atrPeriod: String(preset.strategyParams.atrPeriod),
        atrExitMultiple: preset.strategyParams.atrExitMultiple,
        hardStopPct: preset.strategyParams.hardStopPct,
      };
    case 'daily_ma_trend':
      return {
        ...common,
        mode: preset.strategyParams.mode,
        fastPeriod: String(preset.strategyParams.fastPeriod),
        slowPeriod: String(preset.strategyParams.slowPeriod),
        confirmCloses: String(preset.strategyParams.confirmCloses),
        atrStopMultiple: preset.strategyParams.atrStopMultiple,
      };
    case 'swing_pullback':
      return {
        ...common,
        trendEmaDays: String(preset.strategyParams.trendEmaDays),
        atrPeriod: String(preset.strategyParams.atrPeriod),
        pullbackAtrMultiple: preset.strategyParams.pullbackAtrMultiple,
        stopAtrMultiple: preset.strategyParams.stopAtrMultiple,
        targetAtrMultiple: preset.strategyParams.targetAtrMultiple,
        maxHoldHours: String(preset.strategyParams.maxHoldHours),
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

/** Reward-to-risk ratio (`targetAtrMultiple / stopAtrMultiple`) for `swing_pullback`. */
export function rewardToRiskRatio(
  targetAtrMultiple: string,
  stopAtrMultiple: string,
): Decimal | null {
  const target = toDecimal(targetAtrMultiple);
  const stop = toDecimal(stopAtrMultiple);
  if (!target || !stop || stop.lte(0)) {
    return null;
  }
  return target.div(stop);
}

/** Flags `swing_pullback` settings whose target is less than 1.5x the stop. */
export function hasPoorAsymmetry(targetAtrMultiple: string, stopAtrMultiple: string): boolean {
  const ratio = rewardToRiskRatio(targetAtrMultiple, stopAtrMultiple);
  return !!ratio && ratio.lt(MIN_SWING_REWARD_TO_RISK);
}
