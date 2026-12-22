import type { StrategyName } from '@spotdeck/shared';
import type { IStrategy } from '../core/strategy.interface.js';
import { BearCapitulationStrategy } from './bear-capitulation.strategy.js';
import { BullMomentumStrategy } from './bull-momentum.strategy.js';
import { ThresholdDipStrategy } from './threshold-dip.strategy.js';

export { BearCapitulationStrategy, BullMomentumStrategy, ThresholdDipStrategy };

export function createStrategyRegistry(): Map<StrategyName, IStrategy> {
  return new Map<StrategyName, IStrategy>([
    ['threshold_dip', new ThresholdDipStrategy()],
    ['bull_momentum', new BullMomentumStrategy()],
    ['bear_capitulation', new BearCapitulationStrategy()],
  ]);
}
