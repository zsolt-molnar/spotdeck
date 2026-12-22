import type { CommonStrategyParams } from '@spotdeck/shared';
import { Decimal, d } from '../utils/decimal.js';

/** Fee room for maker exits, which may still fall back to a market order. */
const MAKER_FALLBACK_FEE_RATE = '0.001';
const BREAKEVEN_BUFFER = '0.0005';

export interface ExitLevels {
  /** Bid that arms the trailing exit. */
  target: Decimal;
  /** Trailing exits stop waiting for a maker fill at or below this bid. */
  breakevenFloor: Decimal;
  /** Below this bid a sale would lose money, so only a stop may sell. */
  noLossFloor: Decimal;
  /** Null when the stop-loss is disabled. */
  stop: Decimal | null;
}

export function roundTripFeeRate(params: CommonStrategyParams): Decimal {
  return params.executionMode === 'maker_prefer'
    ? d(MAKER_FALLBACK_FEE_RATE)
    : d(params.estimatedTakerFeeBps).mul(2).div(10_000);
}

export function exitLevels(
  position: { entryFillPrice: string; baseAmount: string; entryQuoteSpent: string },
  params: CommonStrategyParams,
): ExitLevels {
  const entry = d(position.entryFillPrice);
  const feeRate = roundTripFeeRate(params);
  // What this position really cost, sold as a taker. This exceeds the estimate if the entry
  // paid fees the current execution mode does not assume.
  const takerKeeps = d(1).minus(d(params.estimatedTakerFeeBps).div(10_000));
  const actualBreakeven = d(position.entryQuoteSpent).div(position.baseAmount).div(takerKeeps);
  const noLossFloor = Decimal.max(entry.mul(feeRate.plus(1)), actualBreakeven);
  const stopLossPct = d(params.stopLossPct);
  return {
    target: Decimal.max(
      entry.mul(d(params.takeProfitPct).div(100).plus(feeRate).plus(1)),
      noLossFloor,
    ),
    breakevenFloor: Decimal.max(
      entry.mul(feeRate.plus(BREAKEVEN_BUFFER).plus(1)),
      noLossFloor.mul(d(1).plus(BREAKEVEN_BUFFER)),
    ),
    noLossFloor,
    stop: stopLossPct.gt(0) ? entry.mul(d(1).minus(stopLossPct.div(100))) : null,
  };
}
