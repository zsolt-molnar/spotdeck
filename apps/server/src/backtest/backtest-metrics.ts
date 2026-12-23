import type { StrategyName } from '@spotdeck/shared';
import { sum } from '../analytics/trade-ledger.js';
import { Decimal, d, dStr } from '../utils/decimal.js';

/** Share of the window used for tuning; the rest is out-of-sample. */
export const IN_SAMPLE_SHARE = '0.7';

export interface CurvePoint {
  at: number;
  mid: string;
  /** Realized plus unrealized P&L since the start of the replay. */
  equity: string;
}

export interface ReplayTrade {
  pair: string;
  openedAt: number;
  closedAt: number;
  reason: string;
  gross: string;
  fees: string;
  net: string;
  fills: number;
  makerFills: number;
}

export interface PairReplay {
  pair: string;
  candleCount: number;
  gapCount: number;
  missingMinutes: number;
  curve: CurvePoint[];
  trades: ReplayTrade[];
  makerEntries: Array<{ at: number; filled: boolean }>;
  /** Null when nothing was held at the end. Never part of `netPnlQuote`. */
  openPositionPnlQuote: string | null;
}

/** `null` means there is nothing to measure, not zero. */
export interface SegmentMetrics {
  from: string;
  to: string;
  closedTrades: number;
  wins: number;
  losses: number;
  winRatePct: string | null;
  netPnlQuote: string;
  /** Relative to deployed capital: order size times number of pairs. */
  netPnlPct: string;
  /** Winning trades before fees. */
  grossProfitQuote: string;
  totalFeesQuote: string;
  /** Null without trades, and also when no trade lost money. */
  profitFactor: string | null;
  expectancyQuote: string | null;
  /** Includes unrealized losses. */
  maxDrawdownQuote: string;
  maxDrawdownPct: string;
  /** Null in a taker-only run. */
  makerFillRatioPct: string | null;
  /** Null in a taker-only run. */
  makerEntryFillRatePct: string | null;
  stopLossExitRatePct: string | null;
  avgHoldMinutes: string | null;
  exitReasons: Record<string, number>;
  buyAndHoldPct: string | null;
  buyAndHoldMaxDrawdownPct: string | null;
}

export interface BacktestResult {
  strategyId: StrategyName;
  presetId: string;
  takerOnly: boolean;
  deployedCapitalQuote: string;
  inSample: SegmentMetrics;
  outOfSample: SegmentMetrics;
  overall: SegmentMetrics;
  /** Whole window, per pair. */
  byPair: Record<string, SegmentMetrics>;
  openPositionPnlQuote: string | null;
}

export interface SummaryOptions {
  strategyId: StrategyName;
  presetId: string;
  takerOnly: boolean;
  orderQuoteSize: string;
  fromMs: number;
  toMs: number;
}

const HUNDRED = d(100);

function rounded(value: Decimal): string {
  return dStr(value.toDecimalPlaces(8));
}

function pct(part: Decimal | number, whole: Decimal | number): string | null {
  return d(whole).isZero() ? null : rounded(d(part).div(whole).mul(HUNDRED));
}

function maxDrawdown(values: Decimal[]): { quote: Decimal; pct: Decimal } {
  let peak = values[0] ?? d(0);
  let worstQuote = d(0);
  let worstPct = d(0);
  for (const value of values) {
    peak = Decimal.max(peak, value);
    const drop = peak.minus(value);
    worstQuote = Decimal.max(worstQuote, drop);
    if (peak.gt(0)) {
      worstPct = Decimal.max(worstPct, drop.div(peak).mul(HUNDRED));
    }
  }
  return { quote: worstQuote, pct: worstPct };
}

/** Points inside the segment, starting from the last one at or before its first moment. */
function curveWithin(curve: CurvePoint[], fromMs: number, toMs: number): CurvePoint[] {
  const baseline = curve.filter((p) => p.at <= fromMs).at(-1);
  const inside = curve.filter((p) => p.at > fromMs && p.at <= toMs);
  return baseline ? [baseline, ...inside] : inside;
}

/** Adds per-pair series over all their timestamps, carrying the last value over gaps. */
function addSeries(series: Array<Array<{ at: number; value: Decimal }>>): Decimal[] {
  const times = [...new Set(series.flatMap((s) => s.map((p) => p.at)))].sort((a, b) => a - b);
  const cursors = series.map(() => 0);
  const current = series.map((s) => s[0]?.value ?? d(0));
  return times.map((at) => {
    for (const [i, points] of series.entries()) {
      let cursor = cursors[i] ?? 0;
      for (let p = points[cursor]; p && p.at <= at; p = points[cursor]) {
        current[i] = p.value;
        cursor += 1;
      }
      cursors[i] = cursor;
    }
    return sum(current);
  });
}

function summarize(
  replays: PairReplay[],
  options: SummaryOptions,
  fromMs: number,
  toMs: number,
  includeEnd: boolean,
): SegmentMetrics {
  const within = (at: number) => at >= fromMs && (at < toMs || (includeEnd && at === toMs));
  const perPair = d(options.orderQuoteSize);
  const capital = perPair.mul(replays.length);
  const trades = replays.flatMap((r) => r.trades).filter((t) => within(t.closedAt));
  const makerEntries = replays.flatMap((r) => r.makerEntries).filter((e) => within(e.at));
  const nets = trades.map((t) => d(t.net));
  const wins = nets.filter((n) => n.gt(0));
  const losses = nets.filter((n) => n.lt(0));
  const net = sum(nets);
  const lost = sum(losses).abs();
  const count = trades.length;
  const fills = trades.reduce((n, t) => n + t.fills, 0);
  const makerFills = trades.reduce((n, t) => n + t.makerFills, 0);
  const exitReasons: Record<string, number> = {};
  for (const { reason } of trades) {
    exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
  }

  const curves = replays.map((r) => curveWithin(r.curve, fromMs, toMs));
  const equitySeries = addSeries(
    curves.map((c) => {
      const base = d(c[0]?.equity ?? '0');
      return c.map((p) => ({ at: p.at, value: perPair.plus(p.equity).minus(base) }));
    }),
  );
  const drawdown = maxDrawdown(equitySeries);
  const hold = addSeries(
    curves.map((c) =>
      c.map((p) => ({ at: p.at, value: perPair.mul(p.mid).div(c[0]?.mid ?? p.mid) })),
    ),
  );
  const holdEnd = hold.at(-1);
  const holdDrawdown = maxDrawdown(hold);

  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    closedTrades: count,
    wins: wins.length,
    losses: losses.length,
    winRatePct: pct(wins.length, count),
    netPnlQuote: rounded(net),
    netPnlPct: pct(net, capital) ?? '0',
    grossProfitQuote: rounded(sum(trades.map((t) => d(t.gross)).filter((g) => g.gt(0)))),
    totalFeesQuote: rounded(sum(trades.map((t) => d(t.fees)))),
    profitFactor: lost.isZero() ? null : rounded(sum(wins).div(lost)),
    expectancyQuote: count === 0 ? null : rounded(net.div(count)),
    maxDrawdownQuote: rounded(drawdown.quote),
    maxDrawdownPct: rounded(drawdown.pct),
    makerFillRatioPct: options.takerOnly ? null : pct(makerFills, fills),
    makerEntryFillRatePct: options.takerOnly
      ? null
      : pct(makerEntries.filter((e) => e.filled).length, makerEntries.length),
    stopLossExitRatePct: pct(exitReasons.stop_loss ?? 0, count),
    avgHoldMinutes:
      count === 0
        ? null
        : rounded(
            sum(trades.map((t) => d(t.closedAt - t.openedAt)))
              .div(count)
              .div(60_000),
          ),
    exitReasons,
    buyAndHoldPct: holdEnd ? pct(holdEnd.minus(capital), capital) : null,
    buyAndHoldMaxDrawdownPct: holdEnd ? rounded(holdDrawdown.pct) : null,
  };
}

/** A trade belongs to the segment in which it closed. */
export function summarizeBacktest(replays: PairReplay[], options: SummaryOptions): BacktestResult {
  const { fromMs, toMs } = options;
  const splitMs =
    fromMs +
    d(toMs - fromMs)
      .mul(IN_SAMPLE_SHARE)
      .floor()
      .toNumber();
  const open = replays.flatMap((r) => r.openPositionPnlQuote ?? []);
  return {
    strategyId: options.strategyId,
    presetId: options.presetId,
    takerOnly: options.takerOnly,
    deployedCapitalQuote: dStr(d(options.orderQuoteSize).mul(replays.length)),
    inSample: summarize(replays, options, fromMs, splitMs, false),
    outOfSample: summarize(replays, options, splitMs, toMs, true),
    overall: summarize(replays, options, fromMs, toMs, true),
    byPair: Object.fromEntries(
      replays.map((r) => [r.pair, summarize([r], options, fromMs, toMs, true)]),
    ),
    openPositionPnlQuote: open.length === 0 ? null : rounded(sum(open.map((v) => d(v)))),
  };
}

/**
 * Best first, using out-of-sample results only: profit factor, then expectancy, then drawdown.
 * Presets without out-of-sample trades come last.
 */
export function compareOutOfSample(a: BacktestResult, b: BacktestResult): number {
  const [x, y] = [a.outOfSample, b.outOfSample];
  if (x.closedTrades === 0 || y.closedTrades === 0) {
    return Number(x.closedTrades === 0) - Number(y.closedTrades === 0);
  }
  const factor = (m: SegmentMetrics) => d(m.profitFactor ?? Number.POSITIVE_INFINITY);
  return (
    factor(y).comparedTo(factor(x)) ||
    d(y.expectancyQuote ?? '0').comparedTo(x.expectancyQuote ?? '0') ||
    d(x.maxDrawdownPct).comparedTo(y.maxDrawdownPct)
  );
}
