import type { StrategyPairStateSnapshot, StrategySignal } from '@spotdeck/shared';
import type { IStrategy, StrategyContext } from '../core/strategy.interface.js';

export class ManualOnlyStrategy implements IStrategy {
  readonly id = 'manual_only';

  onTick(_ctx: StrategyContext): StrategySignal | null {
    return null;
  }

  onOrderFilled(): void {}

  onOrderCancelledOrRejected(): void {}

  getPairStates(): Record<string, StrategyPairStateSnapshot> {
    return {};
  }
}
