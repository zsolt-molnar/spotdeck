import { randomUUID } from 'node:crypto';
import type {
  Balance,
  LimitOrderRequest,
  MarketOrderRequest,
  OrderResult,
  PairInfo,
  RuntimeConfig,
  StrategySignal,
  Ticker,
  TradingMode,
} from '@spotdeck/shared';
import { pairToSlash, parsePair } from '@spotdeck/shared';
import { ExchangeError } from '../core/exchange.error.js';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import type { IStrategy, RestoredPosition } from '../core/strategy.interface.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import { exitLevels } from '../strategies/exit-levels.js';
import { d, dStr } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';
import { quoteReceived, quoteSpent } from '../utils/order-math.js';
import type { EventBus } from './event-bus.js';
import { type RiskManager, isBelowMinimum } from './risk-manager.js';

const MAX_EXIT_CHASES = 3;
const CANCEL_CONFIRM_ATTEMPTS = 4;
const CANCEL_CONFIRM_DELAY_MS = 250;
/** Lookups that must agree before an order is treated as never placed. */
const MISSING_ORDER_LOOKUPS = 3;
const MISSING_ORDER_AGE_MS = 30_000;
const REPEATED_REJECTION_MS = 60_000;

type OrderRequest = MarketOrderRequest | LimitOrderRequest;

interface WorkingOrder {
  /** `exchangeOrderId` is empty while the outcome of the submission is unknown. */
  order: OrderResult;
  placedAt: number;
  missedLookups: number;
}

interface Position {
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  trailingPeak?: string;
  openedAt: string;
}

export interface BalanceSnapshot {
  balances: Balance[];
  /** False when the refresh failed and these are the last known values. */
  fresh: boolean;
}

export interface WorkingOrderDeps {
  provider: IExchangeProvider;
  strategy: () => IStrategy;
  risk: RiskManager;
  bus: EventBus;
  db: SpotDeckDb;
  mode: TradingMode;
  config: () => RuntimeConfig;
  /** False once the engine is paused or stopped, including in the middle of a tick. */
  canTrade: () => boolean;
  refreshBalances: () => Promise<BalanceSnapshot>;
}

/** Strategies retry failures by themselves; a user close turns them into an HTTP error. */
type SubmitResult = { order: OrderResult } | { statusCode: number; message: string };

function httpError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

function isClosed(order: OrderResult): boolean {
  const hasExecution = d(order.executedBaseAmount ?? '0').gt(0);
  if (order.status === 'filled') {
    // A fill without its size or price cannot be booked yet, so keep polling.
    return hasExecution && order.averageFillPrice !== undefined;
  }
  if (order.status === 'cancelled') {
    // A cancelled order with partial fill still needs its fill price (or limit price) to book.
    return !hasExecution || order.averageFillPrice !== undefined || order.limitPrice !== undefined;
  }
  return order.status === 'rejected';
}

/** UTC midnight, when the daily loss counter resets. */
function startOfDay(now: number): string {
  const utc = new Date(now);
  utc.setUTCHours(0, 0, 0, 0);
  return utc.toISOString();
}

/**
 * Owns every order that can outlive the tick that placed it, and the strategy's holdings.
 * At most one strategy order works per pair. A cancelled order is always read back before
 * anything replaces it, because it may have filled first.
 */
export class WorkingOrderManager {
  private readonly working = new Map<string, WorkingOrder>();
  /** Unfinished orders from before manual trading was removed. They are only ever cancelled. */
  private readonly legacy = new Map<string, WorkingOrder>();
  private readonly positions = new Map<string, Position>();
  private readonly exitChases = new Map<string, number>();
  private readonly lastRejection = new Map<string, { key: string; at: number }>();

  constructor(private readonly deps: WorkingOrderDeps) {}

  /** Pairs that must be watched even if they left the watchlist. */
  managedPairs(): string[] {
    return [...new Set([...this.positions.keys(), ...this.working.keys()])];
  }

  hasUnfinishedOrders(): boolean {
    return this.working.size > 0 || this.legacy.size > 0;
  }

  positionCount(): number {
    return this.positions.size;
  }

  /** Snapshots open positions (with latest trailing peaks) for hot-swapping to another strategy. */
  openPositionsForTransfer(): RestoredPosition[] {
    const snapshots = this.deps.strategy().getPairStates();
    const out: RestoredPosition[] = [];
    for (const [pair, pos] of this.positions) {
      const trailingPeak = snapshots[pair]?.trailingPeak ?? pos.trailingPeak;
      pos.trailingPeak = trailingPeak;
      out.push({
        pair,
        entryFillPrice: pos.entryFillPrice,
        baseAmount: pos.baseAmount,
        entryQuoteSpent: pos.entryQuoteSpent,
        trailingPeak,
        openedAt: pos.openedAt,
      });
    }
    return out;
  }

  /** Persists all tracked positions after a strategy hot-swap. */
  syncPositions(): void {
    for (const pair of this.managedPairs()) {
      this.persist(pair);
    }
  }

  realizedToday(now = Date.now()): Record<string, string> {
    return this.deps.db.realizedPnlByQuote(this.deps.mode, startOfDay(now));
  }

  async pairInfo(pair: string): Promise<PairInfo | undefined> {
    return (await this.deps.provider.getSupportedPairs()).find((p) => p.pair === pair);
  }

  /** Reloads holdings and settles orders left over from the previous run. */
  async recover(): Promise<void> {
    const { db, mode } = this.deps;
    const strategy = this.deps.strategy();
    const unfinished = new Map(db.listUnfinishedOrders(mode).map((o) => [o.clientOrderId, o]));
    for (const p of db.listPositions(mode)) {
      if (p.baseAmount && p.entryFillPrice && p.entryQuoteSpent) {
        const position: Position = {
          entryFillPrice: p.entryFillPrice,
          baseAmount: p.baseAmount,
          entryQuoteSpent: p.entryQuoteSpent,
          trailingPeak: p.trailingPeak,
          openedAt: p.openedAt,
        };
        this.positions.set(p.pair, position);
        strategy.restorePosition?.({ pair: p.pair, ...position });
      }
      if (p.workingClientOrderId) {
        const order: OrderResult =
          unfinished.get(p.workingClientOrderId) ??
          this.unsentOrder(
            {
              clientOrderId: p.workingClientOrderId,
              pair: parsePair(p.pair),
              side: p.phase === 'WORKING_BUY' ? 'buy' : 'sell',
              amountType: 'base',
              amount: '0',
              triggerSource: 'strategy',
            },
            p.openedAt,
          );
        unfinished.delete(p.workingClientOrderId);
        this.working.set(p.pair, this.track(order));
      }
    }
    for (const order of unfinished.values()) {
      if (order.triggerSource === 'strategy') {
        if (!this.working.has(order.pair)) {
          this.working.set(order.pair, this.track(order));
        }
      } else {
        this.legacy.set(order.clientOrderId, this.track(order));
      }
    }
    if (this.positions.size > 0 || this.hasUnfinishedOrders()) {
      this.deps.bus.log('info', 'Restored positions and orders', {
        positions: this.positions.size,
        orders: this.working.size + this.legacy.size,
      });
    }
    await this.cancelStrategyOrders();
    await this.cancelLegacyOrders();
  }

  /** One tick for one pair: settle the working order, enforce stops, then ask the strategy. */
  async processPair(ticker: Ticker, allowEntries: boolean, now: number): Promise<void> {
    const strategy = this.deps.strategy();
    const { config } = this.deps;
    const pair = ticker.pair;
    const ctx = { ticker, config: config(), now };
    strategy.observe?.(ctx);

    const working = this.working.get(pair);
    if (working && (await this.manageWorkingOrder(working, ticker, allowEntries, now))) {
      return;
    }
    const signal = strategy.onTick(ctx);
    const phase = strategy.getPairStates()[pair]?.phase;
    if (phase === 'HOLDING') {
      this.exitChases.delete(pair);
    }
    if (this.positions.has(pair)) {
      this.persist(pair);
    }
    if (!signal || (signal.side === 'buy' && !allowEntries)) {
      return;
    }
    await this.submitSignal(this.withFallback(signal, ticker), ticker, now);
  }

  /** Cancels every strategy order. Failures stay tracked and are retried by the engine loop. */
  async cancelStrategyOrders(): Promise<void> {
    for (const working of [...this.working.values()]) {
      if (!(await this.cancelAndSettle(working))) {
        this.deps.bus.log('error', `${working.order.pair}: order not confirmed closed; retrying`);
      }
    }
  }

  /** Cancels leftover manual orders. Failures stay tracked and are retried by the engine loop. */
  async cancelLegacyOrders(): Promise<void> {
    for (const working of [...this.legacy.values()]) {
      const closed = await this.cancelAndSettle(working);
      this.deps.bus.log(
        closed ? 'info' : 'error',
        closed
          ? `${working.order.pair}: leftover manual order is ${working.order.status}`
          : `${working.order.pair}: leftover manual order not confirmed closed; retrying`,
      );
    }
  }

  /**
   * Sells a whole position at market because the user asked for it. A working order is confirmed
   * closed first, so the same coins are never sold twice.
   */
  async closePosition(pair: string, fetchTicker: () => Promise<Ticker>): Promise<OrderResult> {
    const working = this.working.get(pair);
    if (working && !(await this.cancelAndSettle(working))) {
      throw httpError(409, `${pair}: the working order is not confirmed closed yet; try again`);
    }
    const position = this.positions.get(pair);
    if (!position) {
      if (working?.order.side === 'sell' && d(working.order.executedBaseAmount ?? '0').gt(0)) {
        return working.order;
      }
      throw httpError(404, `No open position on ${pair}`);
    }
    const ticker = await fetchTicker();
    const result = await this.submitSignal(
      {
        clientOrderId: randomUUID(),
        pair: parsePair(pair),
        side: 'sell',
        amountType: 'base',
        amount: position.baseAmount,
        triggerSource: 'strategy',
        urgency: 'immediate_market',
        reason: 'user_close',
      },
      ticker,
      Date.now(),
      true,
    );
    if (!('order' in result)) {
      throw httpError(result.statusCode, result.message);
    }
    const { order } = result;
    if (order.status === 'rejected') {
      throw httpError(502, `Sell rejected: ${order.rejectReason ?? 'no reason given'}`);
    }
    return order;
  }

  /** Cancels an open order. Returns its final state, or null if unknown. */
  async cancelById(exchangeOrderId: string): Promise<OrderResult | null> {
    const working = [...this.working.values(), ...this.legacy.values()].find(
      (w) => w.order.exchangeOrderId === exchangeOrderId,
    );
    if (!working || !exchangeOrderId) {
      return null;
    }
    await this.cancelAndSettle(working);
    return working.order;
  }

  /** Forgets all holdings and orders. Only for a paper wallet reset. */
  reset(): void {
    const { db, mode } = this.deps;
    const strategy = this.deps.strategy();
    for (const order of db.listUnfinishedOrders(mode)) {
      this.record({ ...order, status: 'cancelled', updatedAt: new Date().toISOString() });
    }
    for (const { pair } of db.listPositions(mode)) {
      db.deletePosition(mode, pair);
    }
    this.working.clear();
    this.legacy.clear();
    this.positions.clear();
    this.exitChases.clear();
    strategy.reset?.();
  }

  /** Returns true while the pair is busy and the strategy must not be asked for a signal. */
  private async manageWorkingOrder(
    working: WorkingOrder,
    ticker: Ticker,
    allowEntries: boolean,
    now: number,
  ): Promise<boolean> {
    const pair = ticker.pair;
    const fresh = await this.poll(working);
    if (fresh) {
      await this.applyStrategy(working, fresh);
    }
    if (!this.working.has(pair)) {
      return false;
    }
    if (!fresh || working.order.orderType === 'market') {
      return true;
    }

    const params = this.deps.config().strategyParams;
    const ageSec = (now - working.placedAt) / 1000;
    if (working.order.side === 'buy') {
      if (!allowEntries || ageSec >= params.makerEntryTimeoutSec) {
        await this.cancelAndSettle(working);
      }
      return this.working.has(pair);
    }

    const held = this.positions.get(pair);
    if (!held) {
      return true;
    }
    const levels = exitLevels(held, params);
    const bid = d(ticker.bid);
    const stopHit = levels.stop !== null && bid.lte(levels.stop);
    const atFloor = bid.lte(levels.breakevenFloor);
    if (!stopHit && !atFloor && ageSec < params.makerExitTimeoutSec) {
      return true;
    }
    if (!(await this.cancelAndSettle(working))) {
      return true;
    }
    const remaining = this.positions.get(pair);
    if (!remaining || stopHit || bid.lt(levels.noLossFloor)) {
      // The strategy now emits the stop-loss, or goes back to holding instead of selling at a loss.
      return false;
    }

    const chases = this.exitChases.get(pair) ?? 0;
    const useMarket = atFloor || chases >= MAX_EXIT_CHASES;
    this.exitChases.set(pair, chases + 1);
    await this.submitSignal(
      {
        clientOrderId: randomUUID(),
        pair: parsePair(pair),
        side: 'sell',
        amountType: 'base',
        amount: remaining.baseAmount,
        triggerSource: 'strategy',
        urgency: useMarket ? 'immediate_market' : 'maker_preferred',
        reason: 'trailing_take_profit',
      },
      ticker,
      now,
    );
    return true;
  }

  /** Near breakeven or after repeated maker rejections there is no room left to wait for a maker fill. */
  private withFallback(signal: StrategySignal, ticker: Ticker): StrategySignal {
    const held = this.positions.get(ticker.pair);
    if (signal.reason !== 'trailing_take_profit' || !held) {
      return signal;
    }
    const { breakevenFloor } = exitLevels(held, this.deps.config().strategyParams);
    const chases = this.exitChases.get(ticker.pair) ?? 0;
    return d(ticker.bid).lte(breakevenFloor) || chases >= MAX_EXIT_CHASES
      ? { ...signal, urgency: 'immediate_market' }
      : signal;
  }

  /** `userRequested` also sends while the engine is paused or stopped. */
  private async submitSignal(
    signal: StrategySignal,
    ticker: Ticker,
    now: number,
    userRequested = false,
  ): Promise<SubmitResult> {
    const { risk, bus, refreshBalances, canTrade } = this.deps;
    const strategy = this.deps.strategy();
    const pair = ticker.pair;
    const { balances, fresh } = await refreshBalances();
    const info = await this.pairInfo(pair);
    const { urgency, reason, ...request } = signal;
    const order: OrderRequest =
      urgency === 'maker_preferred'
        ? { ...request, limitPrice: this.makerPrice(signal, ticker, info), postOnly: true }
        : request;
    const checked = risk.check(
      order,
      ticker,
      balances,
      {
        exposedPairs: this.managedPairs(),
        realizedTodayByQuote: this.realizedToday(now),
        pairInfo: info,
        exit:
          signal.side === 'sell'
            ? { urgent: urgency === 'immediate_market', balancesFresh: fresh }
            : undefined,
      },
      now,
    );
    if (checked.unsellable) {
      this.positions.delete(pair);
      this.exitChases.delete(pair);
      strategy.onPositionClosed?.(signal.pair);
      this.persist(pair);
      const message = `${pair}: position closed, the balance left is too small to sell`;
      bus.log('warn', message);
      return { statusCode: 409, message };
    }
    if (!checked.approved) {
      this.emitRejection(order, checked.reasons, now);
      const reasons = checked.reasons.join('; ');
      await strategy.onOrderCancelledOrRejected(signal.pair, signal.side, reasons);
      return { statusCode: 422, message: `Risk rejected: ${reasons}` };
    }
    if (!userRequested && !canTrade()) {
      return { statusCode: 409, message: 'The engine is not running' };
    }

    // Saved before sending, so a crash in between can still find the order.
    const working = this.track({ ...this.unsentOrder(checked.order), reason }, now);
    this.working.set(pair, working);
    this.persist(pair);
    let result: OrderResult;
    try {
      result = await this.send(checked.order);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ExchangeError && err.outcomeUnknown) {
        risk.recordOrder(pair, signal.side, now);
        this.record(working.order);
        await strategy.onOrderPlaced?.(working.order);
        const unknown = `${pair}: order outcome unknown, checking with the exchange`;
        bus.log('error', unknown);
        return { statusCode: 504, message: unknown };
      }
      this.working.delete(pair);
      this.persist(pair);
      await strategy.onOrderCancelledOrRejected(signal.pair, signal.side, message);
      bus.log('warn', `Order skipped on ${pair}: ${message}`);
      return { statusCode: 502, message };
    }
    if (result.status !== 'rejected') {
      risk.recordOrder(pair, signal.side, now);
    }
    await this.applyStrategy(working, result, true);
    return { order: working.order };
  }

  /** Best price that still rests: one tick inside the spread, or joining the best level. */
  private makerPrice(signal: StrategySignal, ticker: Ticker, info?: PairInfo): string {
    const bid = d(ticker.bid);
    const ask = d(ticker.ask);
    const tick = info?.priceTick;
    const hasRoom = tick !== undefined && ask.minus(bid).gt(tick);
    if (signal.side === 'buy') {
      return dStr(hasRoom ? ask.minus(tick) : bid);
    }
    return dStr(hasRoom ? bid.plus(tick) : ask);
  }

  private send(order: OrderRequest): Promise<OrderResult> {
    return 'limitPrice' in order
      ? this.deps.provider.placeLimitOrder(order)
      : this.deps.provider.placeMarketOrder(order);
  }

  /** Current exchange state, or null when it could not be determined this time. */
  private async poll(working: WorkingOrder): Promise<OrderResult | null> {
    const { provider } = this.deps;
    const { exchangeOrderId, clientOrderId, pair } = working.order;
    try {
      let id = exchangeOrderId;
      let found = id ? await provider.getOrder(id) : null;
      if (!found) {
        id =
          (await provider.findOrderByClientOrderId(clientOrderId, parsePair(pair)))
            ?.exchangeOrderId ?? '';
        found = id ? await provider.getOrder(id) : null;
      }
      if (found) {
        working.missedLookups = 0;
        return found;
      }
    } catch (err) {
      logger.warn({ err, pair }, 'Order lookup failed');
      return null;
    }
    working.missedLookups += 1;
    if (
      working.missedLookups < MISSING_ORDER_LOOKUPS ||
      Date.now() - working.placedAt < MISSING_ORDER_AGE_MS
    ) {
      return null;
    }
    this.deps.bus.log('error', `${pair}: the exchange has no record of the order; dropping it`);
    return { ...working.order, status: 'cancelled', updatedAt: new Date().toISOString() };
  }

  /** Returns true once the order is confirmed closed and booked. */
  private async cancelAndSettle(working: WorkingOrder): Promise<boolean> {
    const { provider } = this.deps;
    const isLegacy = this.legacy.has(working.order.clientOrderId);
    let cancelled = false;
    for (let attempt = 0; attempt < CANCEL_CONFIRM_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, CANCEL_CONFIRM_DELAY_MS));
      }
      const { exchangeOrderId, pair, orderType } = working.order;
      // A recovered order may only learn its id and type from the first lookup.
      if (!cancelled && exchangeOrderId && orderType === 'limit') {
        try {
          await provider.cancelOrder(exchangeOrderId, parsePair(pair));
          cancelled = true;
        } catch (err) {
          logger.warn({ err, pair }, 'Cancel failed');
        }
      }
      const fresh = await this.poll(working);
      if (!fresh) {
        continue;
      }
      await (isLegacy ? this.applyLegacy(working, fresh) : this.applyStrategy(working, fresh));
      if (isClosed(working.order)) {
        return true;
      }
    }
    return false;
  }

  /** Merges an exchange update. Returns false when nothing changed. */
  private merge(working: WorkingOrder, fresh: OrderResult): boolean {
    const known = working.order;
    const next: OrderResult = {
      ...fresh,
      // Exchange lookups do not know these, or report them in another unit.
      requestedAmount:
        known.requestedAmount === '0' ? fresh.requestedAmount : known.requestedAmount,
      amountType: known.requestedAmount === '0' ? fresh.amountType : known.amountType,
      triggerSource: known.triggerSource,
      reason: known.reason,
      createdAt: known.createdAt,
    };
    if (d(next.executedBaseAmount ?? '0').gt(0) && isClosed(next)) {
      next.averageFillPrice ??= next.limitPrice;
    }
    working.order = next;
    return (
      known.status !== next.status ||
      known.exchangeOrderId !== next.exchangeOrderId ||
      known.executedBaseAmount !== next.executedBaseAmount
    );
  }

  private async applyLegacy(working: WorkingOrder, fresh: OrderResult): Promise<void> {
    const changed = this.merge(working, fresh);
    const { order } = working;
    if (changed) {
      this.record(order);
    }
    if (isClosed(order)) {
      this.legacy.delete(order.clientOrderId);
    }
    if (changed) {
      await this.deps.refreshBalances();
    }
  }

  private async applyStrategy(
    working: WorkingOrder,
    fresh: OrderResult,
    isNew = false,
  ): Promise<void> {
    const changed = this.merge(working, fresh);
    const { order } = working;
    if (isClosed(order)) {
      await this.settle(working);
      return;
    }
    if (isNew) {
      await this.deps.strategy().onOrderPlaced?.(order);
    }
    if (changed || isNew) {
      this.record(order);
      this.persist(order.pair);
      await this.deps.refreshBalances();
    }
  }

  /** Books a closed strategy order and tells the strategy what really happened. */
  private async settle(working: WorkingOrder): Promise<void> {
    const { risk, db, bus, refreshBalances } = this.deps;
    const strategy = this.deps.strategy();
    const { order } = working;
    const { pair } = order;
    const symbol = parsePair(pair);
    const executed = d(order.executedBaseAmount ?? '0');
    const price = order.averageFillPrice ?? order.limitPrice ?? '0';
    const info = await this.pairInfo(pair);
    const reason = order.rejectReason ?? order.status;

    let notify: () => void | Promise<void>;
    if (order.side === 'buy') {
      if (executed.gt(0) && d(price).gt(0) && !isBelowMinimum(executed, price, info)) {
        const spent = dStr(quoteSpent(order));
        this.positions.set(pair, {
          entryFillPrice: price,
          baseAmount: dStr(executed),
          entryQuoteSpent: spent,
          openedAt: order.updatedAt ?? order.createdAt,
        });
        notify = () =>
          order.status === 'filled'
            ? strategy.onOrderFilled(order, this.tickerAt(pair, price))
            : strategy.onOrderCancelledOrRejected(
                symbol,
                'buy',
                reason,
                dStr(executed),
                price,
                spent,
              );
      } else {
        if (executed.gt(0)) {
          bus.log('warn', `${pair}: partial entry is too small to sell and is not tracked`);
        }
        notify = () => strategy.onOrderCancelledOrRejected(symbol, 'buy', reason);
      }
    } else {
      risk.releaseSellLock(pair);
      const held = this.positions.get(pair);
      const remaining = d(held?.baseAmount ?? '0').minus(executed);
      if (held && executed.gt(0)) {
        const costSold = d(held.entryQuoteSpent).mul(executed).div(held.baseAmount);
        order.realizedPnlQuote = dStr(quoteReceived(order).minus(costSold));
        this.positions.set(pair, {
          ...held,
          baseAmount: dStr(remaining),
          entryQuoteSpent: dStr(d(held.entryQuoteSpent).minus(costSold)),
        });
      }
      if (executed.gt(0) && isBelowMinimum(remaining, price, info)) {
        this.positions.delete(pair);
        this.exitChases.delete(pair);
        notify = () => strategy.onOrderFilled(order, this.tickerAt(pair, price));
      } else {
        if (
          order.reason === 'trailing_take_profit' &&
          order.orderType === 'limit' &&
          order.status === 'rejected'
        ) {
          this.exitChases.set(pair, (this.exitChases.get(pair) ?? 0) + 1);
        }
        notify = () =>
          strategy.onOrderCancelledOrRejected(symbol, 'sell', reason, dStr(executed), price);
      }
    }

    this.working.delete(pair);
    await notify();
    db.db.transaction(() => {
      this.record(order);
      this.persist(pair);
    })();
    await refreshBalances();
  }

  private tickerAt(pair: string, price: string): Ticker {
    return {
      pair,
      bid: price,
      ask: price,
      mid: price,
      spreadPct: '0',
      ts: new Date().toISOString(),
    };
  }

  private record(order: OrderResult): void {
    const { db, bus } = this.deps;
    db.saveOrder(order);
    bus.emit({ type: 'ORDER_EVENT', payload: order, ts: new Date().toISOString() });
    bus.log(
      'info',
      `${order.side.toUpperCase()} ${order.pair} ${order.orderType} ${order.status}`,
      {
        mode: order.mode,
        reason: order.reason ?? null,
        rejectReason: order.rejectReason ?? null,
      },
    );
  }

  private persist(pair: string): void {
    const { db, mode } = this.deps;
    const strategy = this.deps.strategy();
    const position = this.positions.get(pair);
    const working = this.working.get(pair)?.order;
    if (!position && !working) {
      db.deletePosition(mode, pair);
      return;
    }
    const snapshot = strategy.getPairStates()[pair];
    if (position && snapshot) {
      position.trailingPeak = snapshot.trailingPeak;
    }
    const trailingPeak = snapshot?.trailingPeak ?? position?.trailingPeak;
    const workingPhase = working?.side === 'buy' ? 'WORKING_BUY' : 'WORKING_SELL';
    db.savePosition({
      mode,
      pair,
      baseAsset: parsePair(pair).base,
      ...position,
      trailingPeak,
      phase: working
        ? workingPhase
        : (snapshot?.phase ?? (trailingPeak ? 'TRAILING_EXIT' : 'HOLDING')),
      workingOrderId: working?.exchangeOrderId || undefined,
      workingClientOrderId: working?.clientOrderId,
      openedAt: position?.openedAt ?? working?.createdAt ?? new Date().toISOString(),
    });
  }

  private emitRejection(order: OrderRequest, reasons: string[], now = Date.now()): void {
    const pair = pairToSlash(order.pair);
    // A blocked signal repeats every tick; report it again only when the cause changes.
    const key = `${order.side}:${reasons.join(';').replace(/[\d.]+/g, '#')}`;
    const last = this.lastRejection.get(pair);
    if (last?.key === key && now - last.at < REPEATED_REJECTION_MS) {
      return;
    }
    this.lastRejection.set(pair, { key, at: now });
    this.deps.bus.emit({
      type: 'RISK_REJECTED',
      payload: { reasons, clientOrderId: order.clientOrderId, pair, side: order.side },
      ts: new Date().toISOString(),
    });
    try {
      this.deps.db.saveRiskRejection({
        mode: this.deps.mode,
        pair,
        side: order.side,
        triggerSource: order.triggerSource,
        clientOrderId: order.clientOrderId,
        reasons,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      // Diagnostics only, so a failed write must not interrupt trading.
      logger.warn({ err, pair }, 'Could not save risk rejection');
    }
  }

  private track(order: OrderResult, placedAt = Date.parse(order.createdAt)): WorkingOrder {
    return { order, placedAt, missedLookups: 0 };
  }

  private unsentOrder(request: OrderRequest, createdAt = new Date().toISOString()): OrderResult {
    return {
      exchangeOrderId: '',
      clientOrderId: request.clientOrderId,
      provider: this.deps.provider.id,
      pair: pairToSlash(request.pair),
      side: request.side,
      mode: this.deps.mode,
      orderType: 'limitPrice' in request ? 'limit' : 'market',
      status: 'pending',
      requestedAmount: request.amount,
      amountType: request.amountType,
      limitPrice: 'limitPrice' in request ? request.limitPrice : undefined,
      createdAt,
      updatedAt: createdAt,
      triggerSource: request.triggerSource,
    };
  }
}
