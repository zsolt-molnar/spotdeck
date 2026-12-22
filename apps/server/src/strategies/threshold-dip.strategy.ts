import { randomUUID } from 'node:crypto';
import type {
  OrderResult,
  OrderSide,
  SignalReason,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategyPhase,
  StrategySignal,
  SymbolPair,
  ThresholdDipParams,
  Ticker,
} from '@spotdeck/shared';
import { DEFAULT_THRESHOLD_DIP_PARAMS, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IStrategy, RestoredPosition, StrategyContext } from '../core/strategy.interface.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import { quoteSpent } from '../utils/order-math.js';
import { exitLevels } from './exit-levels.js';

const WARM_UP_TICKS = 3;

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  openedAt: number;
}

interface PairState {
  phase: StrategyPhase;
  samples: Array<{ at: number; mid: Decimal }>;
  localTrough: Decimal | null;
  trailingPeak: Decimal | null;
  position: Position | null;
  workingOrderId?: string;
  lastBid: Decimal | null;
}

/**
 * Buys a confirmed rebound after a dip, then trails the profit.
 * WATCHING -> ARMED_DIP -> HOLDING -> TRAILING_EXIT, tracked independently per pair.
 * Only the stop-loss and time-stop may sell below the fee-adjusted entry cost.
 */
export class ThresholdDipStrategy implements IStrategy {
  readonly id = 'threshold_dip';
  private readonly byPair = new Map<string, PairState>();
  private params: ThresholdDipParams = DEFAULT_THRESHOLD_DIP_PARAMS;

  setParams(params: StrategyParams): void {
    if ('dipPct' in params) {
      this.params = params;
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
    if (state.samples.at(-1)?.at !== ctx.now) {
      state.samples.push({ at: ctx.now, mid });
    }
    const oldest = ctx.now - this.params.lookbackMinutes * 60_000;
    while (state.samples[0] && state.samples[0].at < oldest) {
      state.samples.shift();
    }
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
      case 'ARMED_DIP':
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
        state.localTrough = null;
      }
      // A signal refused before it was placed stays armed, so the next tick can retry.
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
      snapshots[pair] = {
        phase: s.phase,
        windowPeak: s.samples.length > 0 ? dStr(this.windowPeak(s)) : undefined,
        localTrough: s.localTrough ? dStr(s.localTrough) : undefined,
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
    for (const tick of ticks) {
      this.state(tick.pair).samples.push({ at: Date.parse(tick.ts), mid: d(tick.mid) });
    }
  }

  reset(): void {
    this.byPair.clear();
  }

  private seekEntry(ctx: StrategyContext, state: PairState, ask: Decimal): StrategySignal | null {
    if (state.samples.length < WARM_UP_TICKS) {
      return null;
    }
    const dipPct = d(this.params.dipPct);
    const reboundPct = d(this.params.reboundConfirmPct);
    const peak = this.windowPeak(state);

    if (state.phase === 'WATCHING' || !state.localTrough) {
      if (ask.lte(below(peak, dipPct))) {
        state.phase = 'ARMED_DIP';
        state.localTrough = ask;
      }
      return null;
    }
    if (ask.lt(state.localTrough)) {
      state.localTrough = ask;
      return null;
    }
    const rebounded = ask.gte(below(state.localTrough, reboundPct.neg()));
    const stillCheap = ask.lte(below(peak, dipPct.minus(reboundPct)));
    if (!rebounded || !stillCheap) {
      if (ask.gt(below(peak, dipPct.div(2)))) {
        state.phase = 'WATCHING';
        state.localTrough = null;
      }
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
      reason: 'dip_rebound_buy',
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

  private preferredUrgency(): StrategySignal['urgency'] {
    return this.params.executionMode === 'maker_prefer' ? 'maker_preferred' : 'immediate_market';
  }

  private windowPeak(state: PairState): Decimal {
    return Decimal.max(...state.samples.map((s) => s.mid));
  }

  private open(state: PairState, position: Position): void {
    state.position = position;
    state.phase = 'HOLDING';
    state.localTrough = null;
    state.trailingPeak = null;
    state.workingOrderId = undefined;
  }

  private close(state: PairState): void {
    state.position = null;
    state.phase = 'WATCHING';
    state.localTrough = null;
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
        localTrough: null,
        trailingPeak: null,
        position: null,
        lastBid: null,
      };
      this.byPair.set(key, state);
    }
    return state;
  }
}

/** `price` reduced by `pct` percent. */
function below(price: Decimal, pct: Decimal): Decimal {
  return price.mul(d(1).minus(pct.div(100)));
}
