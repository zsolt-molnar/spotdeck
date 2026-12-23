import { d } from '../utils/decimal.js';
import type { BacktestResult, SegmentMetrics } from './backtest-metrics.js';

export type DiagnosticCode =
  | 'OVERFIT_OOS'
  | 'NEGATIVE_EXPECTANCY'
  | 'FEE_DRAG'
  | 'KNIFE_CATCHING'
  | 'LOW_SAMPLE'
  | 'UNDERPERFORMS_HOLD';

export interface DiagnosticFlag {
  code: DiagnosticCode;
  severity: 'HIGH' | 'MEDIUM';
  /** Every measured value that crossed its limit, such as `overall.maxDrawdownPct=14.2`. */
  metric: string;
  /** The limits crossed, in the same order as `metric`. */
  threshold: string;
  hint: string;
}

export const DIAGNOSTIC_LIMITS = {
  minOosProfitFactor: '0.9',
  minProfitFactor: '1.15',
  maxFeeSharePct: '30',
  minMakerFillPct: '60',
  maxStopLossExitPct: '40',
  maxDrawdownPct: '25',
  minClosedTrades: 15,
  /** Smallest acceptable share of the buy-and-hold return. */
  minHoldCaptureRatio: '0.5',
  /** Strategy drawdown at or above this share of buy-and-hold's counts as similar. */
  similarDrawdownRatio: '0.8',
} as const;

const L = DIAGNOSTIC_LIMITS;

interface Breach {
  metric: string;
  threshold: string;
}

/** Null values were not measurable, so they never breach a limit. */
function breach(
  name: string,
  value: string | null,
  op: '<' | '<=' | '>',
  limit: string,
): Breach | null {
  if (value === null) {
    return null;
  }
  const order = d(value).comparedTo(limit);
  const hit = op === '>' ? order > 0 : order < 0 || (op === '<=' && order === 0);
  return hit ? { metric: `${name}=${value}`, threshold: `${op} ${limit}` } : null;
}

function flag(
  code: DiagnosticCode,
  severity: DiagnosticFlag['severity'],
  breaches: Array<Breach | null>,
  hint: string,
): DiagnosticFlag[] {
  const hits = breaches.filter((b): b is Breach => b !== null);
  return hits.length === 0
    ? []
    : [
        {
          code,
          severity,
          metric: hits.map((h) => h.metric).join('; '),
          threshold: hits.map((h) => h.threshold).join('; '),
          hint,
        },
      ];
}

function feeSharePct({ totalFeesQuote, grossProfitQuote }: SegmentMetrics): string | null {
  if (d(grossProfitQuote).gt(0)) {
    return d(totalFeesQuote).div(grossProfitQuote).mul(100).toDecimalPlaces(8).toFixed();
  }
  // Fees without any gross profit consume all of it.
  return d(totalFeesQuote).gt(0) ? '100' : null;
}

function overfit({ inSample, outOfSample }: BacktestResult): DiagnosticFlag[] {
  if (outOfSample.closedTrades === 0 || d(inSample.netPnlPct).lte(0)) {
    return [];
  }
  return flag(
    'OVERFIT_OOS',
    'HIGH',
    [
      breach('outOfSample.netPnlPct', outOfSample.netPnlPct, '<=', '0'),
      breach('outOfSample.profitFactor', outOfSample.profitFactor, '<', L.minOosProfitFactor),
    ],
    'Profitable in-sample only. Simplify or widen parameters, or retire the preset; do not refit it.',
  );
}

function negativeExpectancy({ overall, outOfSample }: BacktestResult): DiagnosticFlag[] {
  const losing = [
    breach('overall.expectancyQuote', overall.expectancyQuote, '<=', '0'),
    breach('outOfSample.expectancyQuote', outOfSample.expectancyQuote, '<=', '0'),
  ];
  return flag(
    'NEGATIVE_EXPECTANCY',
    losing.some(Boolean) ? 'HIGH' : 'MEDIUM',
    [
      ...losing,
      breach('overall.profitFactor', overall.profitFactor, '<', L.minProfitFactor),
      breach('outOfSample.profitFactor', outOfSample.profitFactor, '<', L.minProfitFactor),
    ],
    'The average trade does not earn enough after fees. Check entry quality and ATR reward/risk asymmetry.',
  );
}

function feeDrag({ overall }: BacktestResult): DiagnosticFlag[] {
  return flag(
    'FEE_DRAG',
    'MEDIUM',
    [
      breach('overall.feeShareOfGrossProfitPct', feeSharePct(overall), '>', L.maxFeeSharePct),
      breach('overall.makerFillRatioPct', overall.makerFillRatioPct, '<', L.minMakerFillPct),
    ],
    'Raise makerEntryTimeoutSec or makerExitTimeoutSec, widen breakout/MA confirmation to reduce churn, or tighten maxSpreadPct.',
  );
}

function knifeCatching({ overall }: BacktestResult): DiagnosticFlag[] {
  return flag(
    'KNIFE_CATCHING',
    'HIGH',
    [
      breach('overall.stopLossExitRatePct', overall.stopLossExitRatePct, '>', L.maxStopLossExitPct),
      breach('overall.maxDrawdownPct', overall.maxDrawdownPct, '>', L.maxDrawdownPct),
    ],
    'Too many stops or deep drawdowns. Widen pullbackAtrMultiple or stopAtrMultiple, lengthen breakoutDays/slowPeriod, or tighten hardStopPct.',
  );
}

function lowSample({ overall }: BacktestResult): DiagnosticFlag[] {
  return flag(
    'LOW_SAMPLE',
    'MEDIUM',
    [breach('overall.closedTrades', String(overall.closedTrades), '<', String(L.minClosedTrades))],
    'Too few closed trades to judge statistically. Test over a longer window (--days=730) or use a faster preset.',
  );
}

function underperformsHold({ strategyId, overall }: BacktestResult): DiagnosticFlag[] {
  const { buyAndHoldPct: hold, buyAndHoldMaxDrawdownPct: holdDrawdown } = overall;
  const isTrendStrategy = strategyId === 'daily_trend_breakout' || strategyId === 'daily_ma_trend';
  if (!isTrendStrategy || hold === null || holdDrawdown === null || d(hold).lte(0)) {
    return [];
  }
  // A much smaller drawdown is a fair trade for a smaller return.
  if (d(overall.maxDrawdownPct).lt(d(holdDrawdown).mul(L.similarDrawdownRatio))) {
    return [];
  }
  const limit = d(hold).mul(L.minHoldCaptureRatio).toDecimalPlaces(8).toFixed();
  return flag(
    'UNDERPERFORMS_HOLD',
    'MEDIUM',
    [breach('overall.netPnlPct', overall.netPnlPct, '<', limit)],
    `Earns less than half of buy-and-hold (${hold}%) at a similar drawdown. Tune breakoutDays/atrExitMultiple or fastPeriod/slowPeriod.`,
  );
}

/** Pure and deterministic: the same result always gives the same flags, in the same order. */
export function diagnoseBacktestResult(result: BacktestResult): DiagnosticFlag[] {
  if (result.overall.closedTrades === 0) {
    return lowSample(result);
  }
  return [
    ...overfit(result),
    ...negativeExpectancy(result),
    ...feeDrag(result),
    ...knifeCatching(result),
    ...lowSample(result),
    ...underperformsHold(result),
  ];
}
