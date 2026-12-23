import type { StrategyName } from '@spotdeck/shared';
import type { IStrategy } from '../core/strategy.interface.js';
import { DailyMaTrendStrategy } from './daily-ma-trend.strategy.js';
import { DailyTrendBreakoutStrategy } from './daily-trend-breakout.strategy.js';
import { SwingPullbackStrategy } from './swing-pullback.strategy.js';

export { DailyMaTrendStrategy, DailyTrendBreakoutStrategy, SwingPullbackStrategy };

export function createStrategyRegistry(): Map<StrategyName, IStrategy> {
  return new Map<StrategyName, IStrategy>([
    ['daily_trend_breakout', new DailyTrendBreakoutStrategy()],
    ['daily_ma_trend', new DailyMaTrendStrategy()],
    ['swing_pullback', new SwingPullbackStrategy()],
  ]);
}
