import { DEFAULT_WATCH_PAIRS } from './api.schemas.js';
import type { StrategyParams } from './domain.js';

export type StrategyPresetId =
  | 'smoke_test'
  | 'choppy_range'
  | 'balanced_24h'
  | 'bull_pullback'
  | 'high_vol_flush'
  | 'manual_only';

interface PresetInfo {
  id: StrategyPresetId;
  label: string;
  /** One line on the market conditions the preset suits. */
  summary: string;
}

/** Order size, loss and position limits are left out on purpose: they stay as the user set them. */
export interface AutoStrategyPreset extends PresetInfo {
  strategyId: 'threshold_dip';
  watchPairs: readonly string[];
  maxSpreadPct: string;
  cooldownSeconds: number;
  strategyParams: Omit<StrategyParams, 'maxHoldMinutes'>;
}

export interface ManualStrategyPreset extends PresetInfo {
  strategyId: 'manual_only';
}

export type StrategyPreset = AutoStrategyPreset | ManualStrategyPreset;

const AUTO_BASE = {
  strategyId: 'threshold_dip',
  watchPairs: DEFAULT_WATCH_PAIRS,
} as const;

const EXECUTION = {
  executionMode: 'maker_prefer',
  estimatedTakerFeeBps: '9',
} as const;

/**
 * Every automatic preset must clear a taker round trip plus its spread limit after the trail.
 * `apps/server/tests/presets.test.ts` enforces this.
 */
export const STRATEGY_PRESETS: readonly StrategyPreset[] = [
  {
    ...AUTO_BASE,
    id: 'smoke_test',
    label: 'Smoke 1-2h',
    summary: 'Small, frequent trades to check that everything works. Use in paper mode.',
    maxSpreadPct: '0.15',
    cooldownSeconds: 30,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 30,
      dipPct: '0.75',
      reboundConfirmPct: '0.15',
      takeProfitPct: '0.55',
      trailDropPct: '0.15',
      stopLossPct: '1.2',
      makerEntryTimeoutSec: 35,
      makerExitTimeoutSec: 25,
    },
  },
  {
    ...AUTO_BASE,
    id: 'choppy_range',
    label: 'Choppy',
    summary: 'Sideways market: buys shallow dips and takes modest profits.',
    maxSpreadPct: '0.20',
    cooldownSeconds: 45,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 45,
      dipPct: '1.25',
      reboundConfirmPct: '0.20',
      takeProfitPct: '0.75',
      trailDropPct: '0.20',
      stopLossPct: '1.75',
      makerEntryTimeoutSec: 35,
      makerExitTimeoutSec: 25,
    },
  },
  {
    ...AUTO_BASE,
    id: 'balanced_24h',
    label: 'Balanced 24h+',
    summary: 'Mixed or unclear market: fewer, larger trades for unattended runs.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 60,
      dipPct: '2.0',
      reboundConfirmPct: '0.30',
      takeProfitPct: '1.15',
      trailDropPct: '0.25',
      stopLossPct: '2.5',
      makerEntryTimeoutSec: 40,
      makerExitTimeoutSec: 25,
    },
  },
  {
    ...AUTO_BASE,
    id: 'bull_pullback',
    label: 'Bull Pullback',
    summary: 'Uptrend: buys brief pullbacks and gives winners more room to run.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 90,
      dipPct: '1.4',
      reboundConfirmPct: '0.25',
      takeProfitPct: '1.35',
      trailDropPct: '0.35',
      stopLossPct: '2.2',
      makerEntryTimeoutSec: 30,
      makerExitTimeoutSec: 30,
    },
  },
  {
    ...AUTO_BASE,
    id: 'high_vol_flush',
    label: 'High-Vol Flush',
    summary: 'Sharp sell-offs: waits for a deep drop and a clear rebound, with a wide stop.',
    maxSpreadPct: '0.35',
    cooldownSeconds: 120,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 120,
      dipPct: '3.8',
      reboundConfirmPct: '0.55',
      takeProfitPct: '2.2',
      trailDropPct: '0.45',
      stopLossPct: '4.5',
      makerEntryTimeoutSec: 60,
      makerExitTimeoutSec: 40,
    },
  },
  {
    id: 'manual_only',
    label: 'Manual Only',
    summary: 'No automatic trading. You place every order yourself.',
    strategyId: 'manual_only',
  },
];
