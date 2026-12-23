import { randomUUID } from 'node:crypto';
import type {
  Candle,
  CandleTimeframe,
  DailyMaTrendParams,
  OrderResult,
  OrderSide,
  SignalReason,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategyPhase,
  StrategySignal,
  SymbolPair,
} from '@spotdeck/shared';
import { DEFAULT_DAILY_MA_TREND_PARAMS, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IStrategy, RestoredPosition, StrategyContext } from '../core/strategy.interface.js';
import { type Decimal, d, dStr } from '../utils/decimal.js';
import { quoteSpent } from '../utils/order-math.js';
import { atr, emaSeries, smaSeries } from './indicators.js';

const DEFAULT_ATR_PERIOD = 14;

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  openedAt: number;
}

interface PairState {
  phase: StrategyPhase;
  position: Position | null;
  stopPrice: Decimal | null;
  stoppedOutInBullLeg: boolean;
  lastFastMa: Decimal | null;
  lastSlowMa: Decimal | null;
  lastAtr: Decimal | null;
  lastBid: Decimal | null;
  workingOrderId?: string;
}

/**
 * Daily moving-average trend filter (`ema_cross` or `price_vs_sma`).
 * Enters long on confirmed bullish cross / close above SMA; exits to cash on bearish cross / close
 * below SMA. Optional `atrStopMultiple` locks a live 14-day ATR stop on entry.
 */
export class DailyMaTrendStrategy implements IStrategy {
  readonly id = 'daily_ma_trend';
  readonly requiredTimeframes: readonly CandleTimeframe[] = ['1d'];
  private readonly byPair = new Map<string, PairState>();
  private params: DailyMaTrendParams = DEFAULT_DAILY_MA_TREND_PARAMS;

  setParams(params: StrategyParams): void {
    if ('mode' in params) {
      this.params = params;
    }
  }

  seedCandles(pair: string, timeframe: CandleTimeframe, candles: readonly Candle[]): void {
    if (timeframe !== '1d' || candles.length === 0) {
      return;
    }
    const state = this.state(pair);
    this.updateIndicators(state, candles);
    if (state.position && !state.stopPrice && state.lastAtr) {
      state.stopPrice = this.computeAtrStop(d(state.position.entryFillPrice), state.lastAtr);
    }
  }

  observe(ctx: StrategyContext): void {
    this.setParams(ctx.config.strategyParams);
    const bid = d(ctx.ticker.bid);
    if (bid.isFinite() && bid.gt(0)) {
      this.state(ctx.ticker.pair).lastBid = bid;
    }
  }

  onCandleClose(
    pair: string,
    timeframe: CandleTimeframe,
    candles: readonly Candle[],
    ctx: StrategyContext,
  ): StrategySignal | null {
    this.setParams(ctx.config.strategyParams);
    if (timeframe !== '1d' || candles.length === 0) {
      return null;
    }
    const state = this.state(pair);
    const evaluated = this.updateIndicators(state, candles);
    if (!evaluated) {
      return null;
    }

    const { bullishEntry, bearishExit, isCurrentlyBullish } = evaluated;
    if (!isCurrentlyBullish) {
      state.stoppedOutInBullLeg = false;
    }

    if (state.phase === 'HOLDING' && state.position) {
      if (bearishExit) {
        return this.sellSignal(pair, state.position.baseAmount, 'ma_trend_exit');
      }
      return null;
    }

    if (state.phase !== 'WATCHING') {
      return null;
    }
    if (bullishEntry && !state.stoppedOutInBullLeg) {
      return {
        clientOrderId: randomUUID(),
        pair: parsePair(pair),
        side: 'buy',
        amountType: 'quote',
        amount: ctx.config.maxOrderQuoteSize,
        triggerSource: 'strategy',
        urgency: this.preferredUrgency(),
        reason: 'ma_trend_buy',
      };
    }
    return null;
  }

  onTick(ctx: StrategyContext): StrategySignal | null {
    this.observe(ctx);
    const state = this.state(ctx.ticker.pair);
    if (state.phase !== 'HOLDING' || !state.position || !state.stopPrice) {
      return null;
    }
    const bid = d(ctx.ticker.bid);
    if (bid.isFinite() && bid.gt(0) && bid.lte(state.stopPrice)) {
      return this.sellSignal(
        ctx.ticker.pair,
        state.position.baseAmount,
        'stop_loss',
        'immediate_market',
      );
    }
    return null;
  }

  onOrderPlaced(order: OrderResult): void {
    const state = this.state(order.pair);
    state.phase = order.side === 'buy' ? 'WORKING_BUY' : 'WORKING_SELL';
    state.workingOrderId = order.exchangeOrderId;
  }

  onOrderFilled(order: OrderResult): void {
    const state = this.state(order.pair);
    if (order.side === 'sell') {
      if (order.reason === 'stop_loss') {
        state.stoppedOutInBullLeg = true;
      }
      this.close(state);
      return;
    }
    this.open(state, {
      entryFillPrice: order.averageFillPrice ?? '0',
      baseAmount: order.executedBaseAmount ?? '0',
      entryQuoteSpent: dStr(quoteSpent(order)),
      openedAt: Date.parse(order.updatedAt ?? order.createdAt),
    });
  }

  onOrderCancelledOrRejected(
    pair: SymbolPair,
    side: OrderSide,
    _reason: string,
    partialFilledBase = '0',
    avgFillPrice = '0',
    partialQuoteSpent?: string,
  ): void {
    const state = this.state(pairToSlash(pair));
    const filled = d(partialFilledBase);
    state.workingOrderId = undefined;

    if (side === 'buy') {
      if (filled.gt(0)) {
        this.open(state, {
          entryFillPrice: avgFillPrice,
          baseAmount: partialFilledBase,
          entryQuoteSpent: partialQuoteSpent ?? dStr(filled.mul(avgFillPrice)),
          openedAt: Date.now(),
        });
      } else if (state.phase === 'WORKING_BUY') {
        state.phase = 'WATCHING';
      }
      return;
    }

    const position = state.position;
    if (!position) {
      return;
    }
    const held = d(position.baseAmount);
    const remaining = held.minus(filled);
    if (remaining.lte(0)) {
      this.close(state);
      return;
    }
    position.entryQuoteSpent = dStr(d(position.entryQuoteSpent).mul(remaining).div(held));
    position.baseAmount = dStr(remaining);
    state.phase = 'HOLDING';
  }

  onPositionClosed(pair: SymbolPair): void {
    this.close(this.state(pairToSlash(pair)));
  }

  getPairStates(): Record<string, StrategyPairStateSnapshot> {
    const snapshots: Record<string, StrategyPairStateSnapshot> = {};
    for (const [pair, s] of this.byPair) {
      snapshots[pair] = {
        phase: s.phase,
        fastMa: s.lastFastMa ? dStr(s.lastFastMa) : undefined,
        slowMa: s.lastSlowMa ? dStr(s.lastSlowMa) : undefined,
        atr: s.lastAtr ? dStr(s.lastAtr) : undefined,
        entryFillPrice: s.position?.entryFillPrice,
        positionBaseSize: s.position?.baseAmount,
        stopPrice: s.stopPrice ? dStr(s.stopPrice) : undefined,
        unrealizedPnlPct:
          s.position && s.lastBid && d(s.position.entryFillPrice).gt(0)
            ? dStr(s.lastBid.div(s.position.entryFillPrice).minus(1).mul(100))
            : undefined,
        workingOrderId: s.workingOrderId,
      };
    }
    return snapshots;
  }

  restorePosition(p: RestoredPosition): void {
    const state = this.state(p.pair);
    this.open(state, {
      entryFillPrice: p.entryFillPrice,
      baseAmount: p.baseAmount,
      entryQuoteSpent: p.entryQuoteSpent,
      openedAt: Date.parse(p.openedAt),
    });
    if (p.stopPrice) {
      state.stopPrice = d(p.stopPrice);
    }
  }

  reset(): void {
    this.byPair.clear();
  }

  private updateIndicators(
    state: PairState,
    candles: readonly Candle[],
  ): { bullishEntry: boolean; bearishExit: boolean; isCurrentlyBullish: boolean } | null {
    const closes = candles.map((c) => d(c.close));
    state.lastAtr = atr(candles, DEFAULT_ATR_PERIOD);
    const confirm = this.params.confirmCloses;
    const lastIdx = closes.length - 1;

    if (this.params.mode === 'ema_cross') {
      const fastSeries = emaSeries(closes, this.params.fastPeriod);
      const slowSeries = emaSeries(closes, this.params.slowPeriod);
      state.lastFastMa = fastSeries[lastIdx] ?? null;
      state.lastSlowMa = slowSeries[lastIdx] ?? null;
      if (candles.length < this.params.slowPeriod + confirm) {
        return null;
      }
      const isBull = (i: number) => {
        const f = fastSeries[i];
        const s = slowSeries[i];
        return f !== null && f !== undefined && s !== null && s !== undefined && f.gt(s);
      };
      const isBear = (i: number) => {
        const f = fastSeries[i];
        const s = slowSeries[i];
        return f !== null && f !== undefined && s !== null && s !== undefined && f.lt(s);
      };
      const windowStart = lastIdx - confirm + 1;
      const allBull = range(windowStart, lastIdx).every(isBull);
      const allBear = range(windowStart, lastIdx).every(isBear);
      const priorNotBull = !isBull(windowStart - 1);
      return {
        bullishEntry: allBull && priorNotBull,
        bearishExit: allBear,
        isCurrentlyBullish: isBull(lastIdx),
      };
    }

    const slowSeries = smaSeries(closes, this.params.slowPeriod);
    state.lastFastMa = closes[lastIdx] ?? null;
    state.lastSlowMa = slowSeries[lastIdx] ?? null;
    if (candles.length < this.params.slowPeriod + confirm - 1) {
      return null;
    }
    const isAbove = (i: number) => {
      const c = closes[i];
      const s = slowSeries[i];
      return c !== undefined && s !== null && s !== undefined && c.gt(s);
    };
    const isBelow = (i: number) => {
      const c = closes[i];
      const s = slowSeries[i];
      return c !== undefined && s !== null && s !== undefined && c.lt(s);
    };
    const windowStart = lastIdx - confirm + 1;
    return {
      bullishEntry: range(windowStart, lastIdx).every(isAbove),
      bearishExit: range(windowStart, lastIdx).every(isBelow),
      isCurrentlyBullish: isAbove(lastIdx),
    };
  }

  private computeAtrStop(entryPrice: Decimal, currentAtr: Decimal | null): Decimal | null {
    const mult = d(this.params.atrStopMultiple);
    if (mult.lte(0) || !currentAtr) {
      return null;
    }
    const stop = entryPrice.minus(currentAtr.mul(mult));
    return stop.gt(0) ? stop : null;
  }

  private sellSignal(
    pair: string,
    baseAmount: string,
    reason: SignalReason,
    urgency: StrategySignal['urgency'] = this.preferredUrgency(),
  ): StrategySignal {
    return {
      clientOrderId: randomUUID(),
      pair: parsePair(pair),
      side: 'sell',
      amountType: 'base',
      amount: baseAmount,
      triggerSource: 'strategy',
      urgency,
      reason,
    };
  }

  private preferredUrgency(): StrategySignal['urgency'] {
    return this.params.executionMode === 'maker_prefer' ? 'maker_preferred' : 'immediate_market';
  }

  private open(state: PairState, position: Position): void {
    state.position = position;
    state.phase = 'HOLDING';
    state.stopPrice = this.computeAtrStop(d(position.entryFillPrice), state.lastAtr);
    state.workingOrderId = undefined;
  }

  private close(state: PairState): void {
    state.position = null;
    state.phase = 'WATCHING';
    state.stopPrice = null;
    state.workingOrderId = undefined;
  }

  private state(pair: string): PairState {
    const key = pairToSlash(pair);
    let state = this.byPair.get(key);
    if (!state) {
      state = {
        phase: 'WATCHING',
        position: null,
        stopPrice: null,
        stoppedOutInBullLeg: false,
        lastFastMa: null,
        lastSlowMa: null,
        lastAtr: null,
        lastBid: null,
      };
      this.byPair.set(key, state);
    }
    return state;
  }
}

function range(from: number, toInclusive: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= toInclusive; i++) {
    out.push(i);
  }
  return out;
}
