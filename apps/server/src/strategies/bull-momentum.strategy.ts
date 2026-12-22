import { randomUUID } from 'node:crypto';
import type {
  BullMomentumParams,
  OrderResult,
  OrderSide,
  SignalReason,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategyPhase,
  StrategySignal,
  SymbolPair,
  Ticker,
} from '@spotdeck/shared';
import { DEFAULT_BULL_MOMENTUM_PARAMS, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IStrategy, RestoredPosition, StrategyContext } from '../core/strategy.interface.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import { quoteSpent } from '../utils/order-math.js';
import { exitLevels } from './exit-levels.js';

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  openedAt: number;
}

interface PairState {
  phase: StrategyPhase;
  samples: Array<{ at: number; mid: Decimal }>;
  lastSampleAt: number | null;
  emaTickCount: number;
  fastEma: Decimal | null;
  slowEma: Decimal | null;
  trailingPeak: Decimal | null;
  position: Position | null;
  workingOrderId?: string;
  lastBid: Decimal | null;
}

/**
 * Bullish trend-following spot strategy: waits for EMA warm-up, enters when
 * `fastEMA > slowEMA` AND `ask >= rollingHigh * (1 + breakoutBufferPct / 100)`,
 * then trails profit with a fee-aware floor and immediate market stop-loss.
 */
export class BullMomentumStrategy implements IStrategy {
  readonly id = 'bull_momentum';
  private readonly byPair = new Map<string, PairState>();
  private params: BullMomentumParams = DEFAULT_BULL_MOMENTUM_PARAMS;

  setParams(params: StrategyParams): void {
    if (!('fastEmaTicks' in params)) {
      return;
    }
    const emaPeriodsChanged =
      params.fastEmaTicks !== this.params.fastEmaTicks ||
      params.slowEmaTicks !== this.params.slowEmaTicks;
    this.params = params;
    if (emaPeriodsChanged) {
      for (const state of this.byPair.values()) {
        this.recomputeEmasFromSamples(state);
      }
    }
  }

  observe(ctx: StrategyContext): void {
    this.setParams(ctx.config.strategyParams);
    const mid = d(ctx.ticker.mid);
    if (!mid.isFinite() || mid.lte(0)) {
      return;
    }
    const state = this.state(ctx.ticker.pair);
    state.lastBid = d(ctx.ticker.bid);
    this.recordSample(state, ctx.now, mid);
    this.pruneSamples(state, ctx.now);
  }

  onTick(ctx: StrategyContext): StrategySignal | null {
    this.observe(ctx);
    const state = this.state(ctx.ticker.pair);
    const bid = d(ctx.ticker.bid);
    const ask = d(ctx.ticker.ask);
    if (!bid.isFinite() || !ask.isFinite() || bid.lte(0) || ask.lte(0)) {
      return null;
    }
    switch (state.phase) {
      case 'WATCHING':
        return this.seekEntry(ctx, state, ask);
      case 'HOLDING':
      case 'TRAILING_EXIT':
        return this.seekExit(ctx, state, bid);
      default:
        return null;
    }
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
    state.phase = state.trailingPeak ? 'TRAILING_EXIT' : 'HOLDING';
  }

  onPositionClosed(pair: SymbolPair): void {
    this.close(this.state(pairToSlash(pair)));
  }

  getPairStates(): Record<string, StrategyPairStateSnapshot> {
    const snapshots: Record<string, StrategyPairStateSnapshot> = {};
    for (const [pair, s] of this.byPair) {
      const levels = s.position ? exitLevels(s.position, this.params) : null;
      const high = s.samples.length > 0 ? Decimal.max(...s.samples.map((x) => x.mid)) : null;
      snapshots[pair] = {
        phase: s.phase,
        windowPeak: high ? dStr(high) : undefined,
        rollingHigh: high ? dStr(high) : undefined,
        fastEma: s.fastEma ? dStr(s.fastEma) : undefined,
        slowEma: s.slowEma ? dStr(s.slowEma) : undefined,
        trailingPeak: s.trailingPeak ? dStr(s.trailingPeak) : undefined,
        entryFillPrice: s.position?.entryFillPrice,
        positionBaseSize: s.position?.baseAmount,
        targetExitPrice: levels ? dStr(levels.target) : undefined,
        stopPrice: levels?.stop ? dStr(levels.stop) : undefined,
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
      state.trailingPeak = d(p.trailingPeak);
      state.phase = 'TRAILING_EXIT';
    }
  }

  seedHistory(ticks: Ticker[]): void {
    const sorted = [...ticks].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    for (const tick of sorted) {
      const mid = d(tick.mid);
      if (!mid.isFinite() || mid.lte(0)) {
        continue;
      }
      const state = this.state(tick.pair);
      const at = Date.parse(tick.ts);
      state.lastBid = d(tick.bid);
      this.recordSample(state, at, mid);
    }
  }

  reset(): void {
    this.byPair.clear();
  }

  private seekEntry(ctx: StrategyContext, state: PairState, ask: Decimal): StrategySignal | null {
    if (
      state.emaTickCount < this.params.slowEmaTicks ||
      !state.fastEma ||
      !state.slowEma ||
      !state.fastEma.gt(state.slowEma)
    ) {
      return null;
    }

    // Use prior samples inside the breakout window so the current tick cannot inflate its own high.
    const prior = state.samples.filter((s) => s.at < ctx.now);
    if (prior.length === 0) {
      return null;
    }
    const rollingHigh = Decimal.max(...prior.map((s) => s.mid));
    const breakoutLevel = above(rollingHigh, d(this.params.breakoutBufferPct));
    if (ask.lt(breakoutLevel)) {
      return null;
    }

    return {
      clientOrderId: randomUUID(),
      pair: parsePair(ctx.ticker.pair),
      side: 'buy',
      amountType: 'quote',
      amount: ctx.config.maxOrderQuoteSize,
      triggerSource: 'strategy',
      urgency: this.preferredUrgency(),
      reason: 'momentum_breakout_buy',
    };
  }

  private seekExit(ctx: StrategyContext, state: PairState, bid: Decimal): StrategySignal | null {
    const position = state.position;
    if (!position) {
      return null;
    }
    const levels = exitLevels(position, this.params);
    const sell = (reason: SignalReason, urgency: StrategySignal['urgency']): StrategySignal => ({
      clientOrderId: randomUUID(),
      pair: parsePair(ctx.ticker.pair),
      side: 'sell',
      amountType: 'base',
      amount: position.baseAmount,
      triggerSource: 'strategy',
      urgency,
      reason,
    });

    if (levels.stop && bid.lte(levels.stop)) {
      return sell('stop_loss', 'immediate_market');
    }
    const heldMs = ctx.now - position.openedAt;
    const maxHoldMs = this.params.maxHoldMinutes * 60_000;
    if (maxHoldMs > 0 && heldMs > maxHoldMs && bid.lt(position.entryFillPrice)) {
      return sell('time_stop', 'immediate_market');
    }

    if (state.phase === 'HOLDING') {
      if (bid.gte(levels.target)) {
        state.trailingPeak = bid;
        state.phase = 'TRAILING_EXIT';
      }
      return null;
    }

    if (bid.lt(levels.noLossFloor)) {
      state.trailingPeak = null;
      state.phase = 'HOLDING';
      return null;
    }
    const peak = Decimal.max(state.trailingPeak ?? bid, bid);
    state.trailingPeak = peak;
    const pulledBack = bid.lte(below(peak, d(this.params.trailDropPct)));
    return pulledBack || bid.lte(levels.breakevenFloor)
      ? sell('trailing_take_profit', this.preferredUrgency())
      : null;
  }

  private recordSample(state: PairState, at: number, mid: Decimal): void {
    if (state.lastSampleAt === at) {
      return;
    }
    state.lastSampleAt = at;
    state.samples.push({ at, mid });
    state.emaTickCount += 1;
    state.fastEma = nextEma(state.fastEma, mid, this.params.fastEmaTicks);
    state.slowEma = nextEma(state.slowEma, mid, this.params.slowEmaTicks);
  }

  private recomputeEmasFromSamples(state: PairState): void {
    state.emaTickCount = 0;
    state.fastEma = null;
    state.slowEma = null;
    for (const sample of state.samples) {
      state.emaTickCount += 1;
      state.fastEma = nextEma(state.fastEma, sample.mid, this.params.fastEmaTicks);
      state.slowEma = nextEma(state.slowEma, sample.mid, this.params.slowEmaTicks);
    }
  }

  private pruneSamples(state: PairState, now: number): void {
    const oldest = now - this.params.breakoutLookbackMinutes * 60_000;
    while (state.samples[0] && state.samples[0].at < oldest) {
      state.samples.shift();
    }
  }

  private preferredUrgency(): StrategySignal['urgency'] {
    return this.params.executionMode === 'maker_prefer' ? 'maker_preferred' : 'immediate_market';
  }

  private open(state: PairState, position: Position): void {
    state.position = position;
    state.phase = 'HOLDING';
    state.trailingPeak = null;
    state.workingOrderId = undefined;
  }

  private close(state: PairState): void {
    state.position = null;
    state.phase = 'WATCHING';
    state.trailingPeak = null;
    state.workingOrderId = undefined;
  }

  private state(pair: string): PairState {
    const key = pairToSlash(pair);
    let state = this.byPair.get(key);
    if (!state) {
      state = {
        phase: 'WATCHING',
        samples: [],
        lastSampleAt: null,
        emaTickCount: 0,
        fastEma: null,
        slowEma: null,
        trailingPeak: null,
        position: null,
        lastBid: null,
      };
      this.byPair.set(key, state);
    }
    return state;
  }
}

function nextEma(prev: Decimal | null, price: Decimal, period: number): Decimal {
  if (!prev) {
    return price;
  }
  const k = d(2).div(period + 1);
  return price.mul(k).plus(prev.mul(d(1).minus(k)));
}

function above(price: Decimal, pct: Decimal): Decimal {
  return price.mul(d(1).plus(pct.div(100)));
}

function below(price: Decimal, pct: Decimal): Decimal {
  return price.mul(d(1).minus(pct.div(100)));
}
