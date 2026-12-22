import { DEFAULT_WATCH_PAIRS } from './api.schemas.js';
import type {
  BearCapitulationParams,
  BullMomentumParams,
  StrategyName,
  ThresholdDipParams,
} from './domain.js';

export type StrategyPresetId =
  | 'smoke_test'
  | 'choppy_range'
  | 'balanced_24h'
  | 'bull_breakout'
  | 'bull_pullback'
  | 'deep_flush'
  | 'defensive_bounce';
export type PresetKey = StrategyPresetId;

interface PresetBase {
  id: StrategyPresetId;
  label: string;
  /** One line on the market conditions the preset suits. */
  summary: string;
  watchPairs: readonly string[];
  maxSpreadPct: string;
  cooldownSeconds: number;
}

/** Order size, loss and position limits are left out on purpose: they stay as the user set them. */
export interface ThresholdDipPreset extends PresetBase {
  strategyId: 'threshold_dip';
  strategyParams: Omit<ThresholdDipParams, 'maxHoldMinutes'>;
}

export interface BullMomentumPreset extends PresetBase {
  strategyId: 'bull_momentum';
  strategyParams: Omit<BullMomentumParams, 'maxHoldMinutes'>;
}

export interface BearCapitulationPreset extends PresetBase {
  strategyId: 'bear_capitulation';
  strategyParams: BearCapitulationParams;
}

export type AutoStrategyPreset = ThresholdDipPreset | BullMomentumPreset | BearCapitulationPreset;
export type StrategyPreset = AutoStrategyPreset;

const EXECUTION = {
  executionMode: 'maker_prefer',
  estimatedTakerFeeBps: '9',
} as const;

const THRESHOLD_DIP_PRESETS: readonly ThresholdDipPreset[] = [
  {
    strategyId: 'threshold_dip',
    watchPairs: DEFAULT_WATCH_PAIRS,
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
    strategyId: 'threshold_dip',
    watchPairs: DEFAULT_WATCH_PAIRS,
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
    strategyId: 'threshold_dip',
    watchPairs: DEFAULT_WATCH_PAIRS,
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
];

const BULL_MOMENTUM_PRESETS: readonly BullMomentumPreset[] = [
  {
    strategyId: 'bull_momentum',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'bull_breakout',
    label: 'Bull Breakout',
    summary: 'Strong uptrend: enters confirmed EMA breakouts and lets winners trail wide.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      fastEmaTicks: 12,
      slowEmaTicks: 36,
      breakoutLookbackMinutes: 30,
      breakoutBufferPct: '0.15',
      takeProfitPct: '1.8',
      trailDropPct: '0.55',
      stopLossPct: '2.2',
      makerEntryTimeoutSec: 30,
      makerExitTimeoutSec: 30,
    },
  },
  {
    strategyId: 'bull_momentum',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'bull_pullback',
    label: 'Bull Pullback',
    summary: 'Steady uptrend: faster EMA confirmation with tighter breakout and trailing exit.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 45,
    strategyParams: {
      ...EXECUTION,
      fastEmaTicks: 10,
      slowEmaTicks: 30,
      breakoutLookbackMinutes: 20,
      breakoutBufferPct: '0.05',
      takeProfitPct: '1.35',
      trailDropPct: '0.35',
      stopLossPct: '2.0',
      makerEntryTimeoutSec: 30,
      makerExitTimeoutSec: 25,
    },
  },
];

const BEAR_CAPITULATION_PRESETS: readonly BearCapitulationPreset[] = [
  {
    strategyId: 'bear_capitulation',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'deep_flush',
    label: 'Deep Flush',
    summary: 'Bearish flush: stays in cash until a 4% sell-off stabilizes, with 120m time-stop.',
    maxSpreadPct: '0.35',
    cooldownSeconds: 120,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 120,
      flushDropPct: '4.0',
      stabilizeTicks: 4,
      reboundConfirmPct: '0.50',
      takeProfitPct: '1.6',
      trailDropPct: '0.35',
      stopLossPct: '2.5',
      maxHoldMinutes: 120,
      makerEntryTimeoutSec: 45,
      makerExitTimeoutSec: 30,
    },
  },
  {
    strategyId: 'bear_capitulation',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'defensive_bounce',
    label: 'Defensive Bounce',
    summary: 'Cautious bear bounce: requires 5 stable ticks, takes quick profits, 60m time-stop.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 90,
    strategyParams: {
      ...EXECUTION,
      lookbackMinutes: 90,
      flushDropPct: '3.2',
      stabilizeTicks: 5,
      reboundConfirmPct: '0.45',
      takeProfitPct: '1.1',
      trailDropPct: '0.25',
      stopLossPct: '1.8',
      maxHoldMinutes: 60,
      makerEntryTimeoutSec: 40,
      makerExitTimeoutSec: 25,
    },
  },
];

/**
 * Presets grouped by strategy. Every preset strictly satisfies `takeProfitPct - trailDropPct > 0.38%`
 * and clears a worst-case taker round trip plus its spread limit.
 * `apps/server/tests/presets.test.ts` enforces this.
 */
export const STRATEGY_PRESETS_BY_STRATEGY = {
  threshold_dip: THRESHOLD_DIP_PRESETS,
  bull_momentum: BULL_MOMENTUM_PRESETS,
  bear_capitulation: BEAR_CAPITULATION_PRESETS,
} as const satisfies Record<StrategyName, readonly StrategyPreset[]>;

export const DEFAULT_PRESET_BY_STRATEGY: Record<StrategyName, StrategyPreset> = {
  threshold_dip: THRESHOLD_DIP_PRESETS[2] as ThresholdDipPreset,
  bull_momentum: BULL_MOMENTUM_PRESETS[0] as BullMomentumPreset,
  bear_capitulation: BEAR_CAPITULATION_PRESETS[0] as BearCapitulationPreset,
};

export const STRATEGY_PRESETS: readonly StrategyPreset[] = [
  ...THRESHOLD_DIP_PRESETS,
  ...BULL_MOMENTUM_PRESETS,
  ...BEAR_CAPITULATION_PRESETS,
];
