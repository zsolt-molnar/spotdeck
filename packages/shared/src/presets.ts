import { DEFAULT_WATCH_PAIRS } from './api.schemas.js';
import type {
  DailyMaTrendParams,
  DailyTrendBreakoutParams,
  StrategyName,
  SwingPullbackParams,
} from './domain.js';

export type StrategyPresetId =
  | 'standard_20d'
  | 'slow_40d'
  | 'ema_20_50'
  | 'sma_50_filter'
  | 'deep_swing_4h';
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
export interface DailyTrendBreakoutPreset extends PresetBase {
  strategyId: 'daily_trend_breakout';
  strategyParams: DailyTrendBreakoutParams;
}

export interface DailyMaTrendPreset extends PresetBase {
  strategyId: 'daily_ma_trend';
  strategyParams: DailyMaTrendParams;
}

export interface SwingPullbackPreset extends PresetBase {
  strategyId: 'swing_pullback';
  strategyParams: SwingPullbackParams;
}

export type AutoStrategyPreset =
  | DailyTrendBreakoutPreset
  | DailyMaTrendPreset
  | SwingPullbackPreset;
export type StrategyPreset = AutoStrategyPreset;

const EXECUTION = {
  executionMode: 'maker_prefer',
  estimatedTakerFeeBps: '9',
  makerEntryTimeoutSec: 40,
  makerExitTimeoutSec: 25,
} as const;

const DAILY_TREND_BREAKOUT_PRESETS: readonly DailyTrendBreakoutPreset[] = [
  {
    strategyId: 'daily_trend_breakout',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'standard_20d',
    label: 'Standard 20d',
    summary: 'Classic 20-day Donchian breakout with 3x ATR trailing exit.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      breakoutDays: 20,
      atrPeriod: 14,
      atrExitMultiple: '3.0',
      hardStopPct: '0',
    },
  },
  {
    strategyId: 'daily_trend_breakout',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'slow_40d',
    label: 'Slow 40d',
    summary: 'High-conviction 40-day breakout to filter chop and ride major cycles.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      breakoutDays: 40,
      atrPeriod: 14,
      atrExitMultiple: '3.0',
      hardStopPct: '0',
    },
  },
];

const DAILY_MA_TREND_PRESETS: readonly DailyMaTrendPreset[] = [
  {
    strategyId: 'daily_ma_trend',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'ema_20_50',
    label: 'EMA 20/50 Cross',
    summary:
      'Daily EMA20/EMA50 crossover: enters bullish crosses, sits in cash on bearish crosses.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      mode: 'ema_cross',
      fastPeriod: 20,
      slowPeriod: 50,
      confirmCloses: 1,
      atrStopMultiple: '0',
    },
  },
  {
    strategyId: 'daily_ma_trend',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'sma_50_filter',
    label: 'SMA 50 Filter',
    summary: 'Long when daily close holds above SMA50; stays in cash below it.',
    maxSpreadPct: '0.25',
    cooldownSeconds: 60,
    strategyParams: {
      ...EXECUTION,
      mode: 'price_vs_sma',
      fastPeriod: 20,
      slowPeriod: 50,
      confirmCloses: 1,
      atrStopMultiple: '0',
    },
  },
];

const SWING_PULLBACK_PRESETS: readonly SwingPullbackPreset[] = [
  {
    strategyId: 'swing_pullback',
    watchPairs: DEFAULT_WATCH_PAIRS,
    id: 'deep_swing_4h',
    label: 'Deep Swing 4h',
    summary: 'Waits for deeper 2.8x ATR pullbacks with wider 3.5:1.5 ATR reward/risk.',
    maxSpreadPct: '0.30',
    cooldownSeconds: 90,
    strategyParams: {
      ...EXECUTION,
      trendEmaDays: 50,
      atrPeriod: 14,
      pullbackAtrMultiple: '2.8',
      stopAtrMultiple: '1.5',
      targetAtrMultiple: '3.5',
      maxHoldHours: 72,
    },
  },
];

/**
 * Presets grouped by strategy. Positive-asymmetry parameters are verified by
 * `apps/server/tests/presets.test.ts`.
 */
export const STRATEGY_PRESETS_BY_STRATEGY = {
  daily_trend_breakout: DAILY_TREND_BREAKOUT_PRESETS,
  daily_ma_trend: DAILY_MA_TREND_PRESETS,
  swing_pullback: SWING_PULLBACK_PRESETS,
} as const satisfies Record<StrategyName, readonly StrategyPreset[]>;

export const DEFAULT_PRESET_BY_STRATEGY: Record<StrategyName, StrategyPreset> = {
  daily_trend_breakout: DAILY_TREND_BREAKOUT_PRESETS[0] as DailyTrendBreakoutPreset,
  daily_ma_trend: DAILY_MA_TREND_PRESETS[0] as DailyMaTrendPreset,
  swing_pullback: SWING_PULLBACK_PRESETS[0] as SwingPullbackPreset,
};

export const STRATEGY_PRESETS: readonly StrategyPreset[] = [
  ...DAILY_TREND_BREAKOUT_PRESETS,
  ...DAILY_MA_TREND_PRESETS,
  ...SWING_PULLBACK_PRESETS,
];
