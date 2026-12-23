import { randomUUID } from 'node:crypto';
import type {
  Candle,
  CandleTimeframe,
  DailyTrendBreakoutParams,
  OrderResult,
  OrderSide,
  SignalReason,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategyPhase,
  StrategySignal,
  SymbolPair,
} from '@spotdeck/shared';
import { DEFAULT_DAILY_TREND_BREAKOUT_PARAMS, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IStrategy, RestoredPosition, StrategyContext } from '../core/strategy.interface.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import { quoteSpent } from '../utils/order-math.js';
import { atr, donchianHigh } from './indicators.js';

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  openedAt: number;
}

interface PairState {
  phase: StrategyPhase;
  position: Position | null;
  highestClose: Decimal | null;
  lastDonchianHigh: Decimal | null;
  lastAtr: Decimal | null;
  lastBid: Decimal | null;
  workingOrderId?: string;
}

/**
 * Daily Donchian trend breakout with ATR trailing exit.
 * Buys on a daily close strictly above the prior `breakoutDays` high; tracks `highestCloseSinceEntry`;
 * exits on a daily close below `highestCloseSinceEntry - atrExitMultiple * ATR`.
 * Optional live `hardStopPct` emergency stop is enforced on ticks.
 */
export class DailyTrendBreakoutStrategy implements IStrategy {
  readonly id = 'daily_trend_breakout';
  readonly requiredTimeframes: readonly CandleTimeframe[] = ['1d'];
  private readonly byPair = new Map<string, PairState>();
  private params: DailyTrendBreakoutParams = DEFAULT_DAILY_TREND_BREAKOUT_PARAMS;

  setParams(params: StrategyParams): void {
    if ('breakoutDays' in params) {
      this.params = params;
    }
  }

  seedCandles(pair: string, timeframe: CandleTimeframe, candles: readonly Candle[]): void {
    if (timeframe !== '1d' || candles.length === 0) {
      return;
    }
    const state = this.state(pair);
    state.lastDonchianHigh = donchianHigh(candles, this.params.breakoutDays);
    state.lastAtr = atr(candles, this.params.atrPeriod);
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
    const priorHigh = donchianHigh(candles, this.params.breakoutDays);
    const currentAtr = atr(candles, this.params.atrPeriod);
    state.lastDonchianHigh = priorHigh;
    state.lastAtr = currentAtr;

    const latest = candles.at(-1);
    if (!latest || !priorHigh || !currentAtr) {
      return null;
    }
    const close = d(latest.close);

    if (state.position) {
      const nextHighest = Decimal.max(
        state.highestClose ?? d(state.position.entryFillPrice),
        close,
      );
      state.highestClose = nextHighest;
      if (state.phase !== 'HOLDING') {
        return null;
      }
      const trailingStop = nextHighest.minus(currentAtr.mul(this.params.atrExitMultiple));
      if (close.lt(trailingStop)) {
        return this.sellSignal(pair, state.position.baseAmount, 'atr_trailing_exit');
      }
      return null;
    }

    if (state.phase !== 'WATCHING') {
      return null;
    }
    if (close.gt(priorHigh)) {
      return {
        clientOrderId: randomUUID(),
        pair: parsePair(pair),
        side: 'buy',
        amountType: 'quote',
        amount: ctx.config.maxOrderQuoteSize,
        triggerSource: 'strategy',
        urgency: this.preferredUrgency(),
        reason: 'donchian_breakout_buy',
      };
    }
    return null;
  }

  onTick(ctx: StrategyContext): StrategySignal | null {
    this.observe(ctx);
    const state = this.state(ctx.ticker.pair);
    if (state.phase !== 'HOLDING' || !state.position) {
      return null;
    }
    const hardStop = this.hardStopPrice(state.position);
    if (!hardStop) {
      return null;
    }
    const bid = d(ctx.ticker.bid);
    if (bid.isFinite() && bid.gt(0) && bid.lte(hardStop)) {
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
      this.close(state);
      return;
    }
    const entryFillPrice = order.averageFillPrice ?? '0';
    this.open(state, {
      entryFillPrice,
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
      const hardStop = s.position ? this.hardStopPrice(s.position) : null;
      const highest = s.highestClose ? dStr(s.highestClose) : undefined;
      snapshots[pair] = {
        phase: s.phase,
        donchianHigh: s.lastDonchianHigh ? dStr(s.lastDonchianHigh) : undefined,
        atr: s.lastAtr ? dStr(s.lastAtr) : undefined,
        highestClose: highest,
        trailingPeak: highest,
        entryFillPrice: s.position?.entryFillPrice,
        positionBaseSize: s.position?.baseAmount,
        stopPrice: hardStop ? dStr(hardStop) : undefined,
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
    if (p.trailingPeak) {
      state.highestClose = d(p.trailingPeak);
    }
  }

  reset(): void {
    this.byPair.clear();
  }

  private hardStopPrice(position: Position): Decimal | null {
    const pct = d(this.params.hardStopPct);
    if (pct.lte(0)) {
      return null;
    }
    return d(position.entryFillPrice).mul(d(1).minus(pct.div(100)));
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
    state.highestClose = d(position.entryFillPrice);
    state.workingOrderId = undefined;
  }

  private close(state: PairState): void {
    state.position = null;
    state.phase = 'WATCHING';
    state.highestClose = null;
    state.workingOrderId = undefined;
  }

  private state(pair: string): PairState {
    const key = pairToSlash(pair);
    let state = this.byPair.get(key);
    if (!state) {
      state = {
        phase: 'WATCHING',
        position: null,
        highestClose: null,
        lastDonchianHigh: null,
        lastAtr: null,
        lastBid: null,
      };
      this.byPair.set(key, state);
    }
    return state;
  }
}
