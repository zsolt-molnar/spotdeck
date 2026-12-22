import {
  type ExecutionMode,
  STRATEGY_PRESETS,
  type StrategyId,
  type StrategyPreset,
} from '@spotdeck/shared';
import type { Decimal } from 'decimal.js';
import { toDecimal } from './format';

/** Take profit below this share of the stop loss is flagged as a poor risk/reward. */
const MIN_REWARD_TO_RISK = '0.35';

/** The form fields a preset can set. Numbers are strings because they fill text inputs. */
export interface PresetFields {
  strategyId: StrategyId;
  watchPairs: string[];
  executionMode: ExecutionMode;
  maxSpreadPct: string;
  cooldownSeconds: string;
  lookbackMinutes: string;
  dipPct: string;
  reboundConfirmPct: string;
  takeProfitPct: string;
  trailDropPct: string;
  stopLossPct: string;
  estimatedTakerFeeBps: string;
  makerEntryTimeoutSec: string;
  makerExitTimeoutSec: string;
}

/** Only the fields the preset sets, so spreading it over a form keeps everything else. */
export function presetToForm(preset: StrategyPreset): Partial<PresetFields> {
  if (preset.strategyId === 'manual_only') {
    return { strategyId: preset.strategyId };
  }
  const { strategyParams: p } = preset;
  return {
    strategyId: preset.strategyId,
    watchPairs: [...preset.watchPairs],
    executionMode: p.executionMode,
    maxSpreadPct: preset.maxSpreadPct,
    cooldownSeconds: String(preset.cooldownSeconds),
    lookbackMinutes: String(p.lookbackMinutes),
    dipPct: p.dipPct,
    reboundConfirmPct: p.reboundConfirmPct,
    takeProfitPct: p.takeProfitPct,
    trailDropPct: p.trailDropPct,
    stopLossPct: p.stopLossPct,
    estimatedTakerFeeBps: p.estimatedTakerFeeBps,
    makerEntryTimeoutSec: String(p.makerEntryTimeoutSec),
    makerExitTimeoutSec: String(p.makerExitTimeoutSec),
  };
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
  return STRATEGY_PRESETS.find((preset) => {
    const expected = presetToForm(preset);
    return (Object.keys(expected) as Array<keyof PresetFields>).every((key) => {
      const value = expected[key];
      return value !== undefined && sameValue(form[key], value);
    });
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
