import { randomUUID } from 'node:crypto';
import type {
  Candle,
  CandleTimeframe,
  OrderResult,
  OrderSide,
  SignalReason,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategyPhase,
  StrategySignal,
  SwingPullbackParams,
  SymbolPair,
} from '@spotdeck/shared';
import { DEFAULT_SWING_PULLBACK_PARAMS, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IStrategy, RestoredPosition, StrategyContext } from '../core/strategy.interface.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import { quoteSpent } from '../utils/order-math.js';
import { atr, donchianHigh, ema } from './indicators.js';

const HOUR_MS = 3_600_000;

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  openedAt: number;
}

interface PairState {
  phase: StrategyPhase;
  position: Position | null;
  uptrendArmed: boolean;
  lastTrendEma: Decimal | null;
  lastAtr: Decimal | null;
  pendingEntryAtr: Decimal | null;
  stopPrice: Decimal | null;
  targetPrice: Decimal | null;
  lastBid: Decimal | null;
  workingOrderId?: string;
}

/**
 * Multi-timeframe swing pullback strategy (`1d` trend filter + `4h` pullback entry).
 * Arms only when `1d` close > `EMA(trendEmaDays)`; on `4h` close, buys after a pullback
 * `>= pullbackAtrMultiple * ATR` from the prior swing high plus a bullish reversal close.
 * Exits at `targetAtrMultiple * ATR`, `stopAtrMultiple * ATR`, or `maxHoldHours`.
 */
export class SwingPullbackStrategy implements IStrategy {
  readonly id = 'swing_pullback';
  readonly requiredTimeframes: readonly CandleTimeframe[] = ['1d', '4h'];
  private readonly byPair = new Map<string, PairState>();
  private params: SwingPullbackParams = DEFAULT_SWING_PULLBACK_PARAMS;

  setParams(params: StrategyParams): void {
    if ('trendEmaDays' in params) {
      this.params = params;
    }
  }

  seedCandles(pair: string, timeframe: CandleTimeframe, candles: readonly Candle[]): void {
    if (candles.length === 0) {
      return;
    }
    const state = this.state(pair);
    if (timeframe === '1d') {
      this.updateDailyTrend(state, candles);
      return;
    }
    state.lastAtr = atr(candles, this.params.atrPeriod);
    if (state.position && state.lastAtr) {
      const entry = d(state.position.entryFillPrice);
      state.stopPrice ??= this.computeStop(entry, state.lastAtr);
      state.targetPrice ??= this.computeTarget(entry, state.lastAtr);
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
    if (candles.length === 0) {
      return null;
    }
    const state = this.state(pair);
    if (timeframe === '1d') {
      this.updateDailyTrend(state, candles);
      return null;
    }

    const atr4h = atr(candles, this.params.atrPeriod);
    state.lastAtr = atr4h;
    const latest = candles.at(-1);
    const prev = candles.at(-2);
    if (!latest || !prev || !atr4h) {
      return null;
    }

    if (state.phase === 'HOLDING' && state.position) {
      return this.checkPositionExit(pair, state, d(latest.close), ctx.now);
    }

    if (state.phase !== 'ARMED' || !state.uptrendArmed) {
      return null;
    }

    const swingHigh = donchianHigh(candles, this.params.atrPeriod);
    if (!swingHigh) {
      return null;
    }
    const pullbackLow = Decimal.min(prev.low, latest.low);
    const pullbackDepth = swingHigh.minus(pullbackLow);
    const pulledBack = pullbackDepth.gte(atr4h.mul(this.params.pullbackAtrMultiple));
    const reversalClose = d(latest.close).gt(latest.open) && d(latest.close).gt(prev.close);

    if (!pulledBack || !reversalClose) {
      return null;
    }

    state.pendingEntryAtr = atr4h;
    return {
      clientOrderId: randomUUID(),
      pair: parsePair(pair),
      side: 'buy',
      amountType: 'quote',
      amount: ctx.config.maxOrderQuoteSize,
      triggerSource: 'strategy',
      urgency: this.preferredUrgency(),
      reason: 'swing_pullback_buy',
    };
  }

  onTick(ctx: StrategyContext): StrategySignal | null {
    this.observe(ctx);
    const state = this.state(ctx.ticker.pair);
    if (state.phase !== 'HOLDING' || !state.position) {
      return null;
    }
    const bid = d(ctx.ticker.bid);
    if (!bid.isFinite() || bid.lte(0)) {
      return null;
    }
    return this.checkPositionExit(ctx.ticker.pair, state, bid, ctx.now);
  }

  onOrderPlaced(order: OrderResult): void {
    const state = this.state(order.pair);
    state.phase = order.side === 'buy' ? 'WORKING_BUY' : 'WORKING_SELL';
    state.workingOrderId = order.exchangeOrderId;
  }

  onOrderFilled(order: OrderResult): void {
    const state = this.state(order.pair);
    if (order.side === 'sell') {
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
        state.pendingEntryAtr = null;
        state.phase = state.uptrendArmed ? 'ARMED' : 'WATCHING';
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
        trendEma: s.lastTrendEma ? dStr(s.lastTrendEma) : undefined,
        atr: s.lastAtr ? dStr(s.lastAtr) : undefined,
        entryFillPrice: s.position?.entryFillPrice,
        positionBaseSize: s.position?.baseAmount,
        stopPrice: s.stopPrice ? dStr(s.stopPrice) : undefined,
        targetExitPrice: s.targetPrice ? dStr(s.targetPrice) : undefined,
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
    if (p.targetPrice) {
      state.targetPrice = d(p.targetPrice);
    }
  }

  reset(): void {
    this.byPair.clear();
  }

  private updateDailyTrend(state: PairState, dailyCandles: readonly Candle[]): void {
    const closes = dailyCandles.map((c) => d(c.close));
    const trendEma = ema(closes, this.params.trendEmaDays);
    state.lastTrendEma = trendEma;
    const latestClose = closes.at(-1);
    state.uptrendArmed = Boolean(trendEma && latestClose && latestClose.gt(trendEma));
    if (state.phase === 'WATCHING' || state.phase === 'ARMED') {
      state.phase = state.uptrendArmed ? 'ARMED' : 'WATCHING';
    }
  }

  private checkPositionExit(
    pair: string,
    state: PairState,
    price: Decimal,
    now: number,
  ): StrategySignal | null {
    const position = state.position;
    if (!position) {
      return null;
    }
    if (state.stopPrice && price.lte(state.stopPrice)) {
      return this.sellSignal(pair, position.baseAmount, 'stop_loss', 'immediate_market');
    }
    if (
      this.params.maxHoldHours > 0 &&
      now - position.openedAt >= this.params.maxHoldHours * HOUR_MS
    ) {
      return this.sellSignal(pair, position.baseAmount, 'time_stop', 'immediate_market');
    }
    if (state.targetPrice && price.gte(state.targetPrice)) {
      return this.sellSignal(pair, position.baseAmount, 'target_take_profit');
    }
    return null;
  }

  private computeStop(entry: Decimal, atrVal: Decimal): Decimal | null {
    const stop = entry.minus(atrVal.mul(this.params.stopAtrMultiple));
    return stop.gt(0) ? stop : null;
  }

  private computeTarget(entry: Decimal, atrVal: Decimal): Decimal {
    return entry.plus(atrVal.mul(this.params.targetAtrMultiple));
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
    state.workingOrderId = undefined;
    const entryAtr = state.pendingEntryAtr ?? state.lastAtr;
    state.pendingEntryAtr = null;
    if (entryAtr) {
      const entry = d(position.entryFillPrice);
      state.stopPrice = this.computeStop(entry, entryAtr);
      state.targetPrice = this.computeTarget(entry, entryAtr);
    }
  }

  private close(state: PairState): void {
    state.position = null;
    state.phase = state.uptrendArmed ? 'ARMED' : 'WATCHING';
    state.stopPrice = null;
    state.targetPrice = null;
    state.pendingEntryAtr = null;
    state.workingOrderId = undefined;
  }

  private state(pair: string): PairState {
    const key = pairToSlash(pair);
    let state = this.byPair.get(key);
    if (!state) {
      state = {
        phase: 'WATCHING',
        position: null,
        uptrendArmed: false,
        lastTrendEma: null,
        lastAtr: null,
        pendingEntryAtr: null,
        stopPrice: null,
        targetPrice: null,
        lastBid: null,
      };
      this.byPair.set(key, state);
    }
    return state;
  }
}
