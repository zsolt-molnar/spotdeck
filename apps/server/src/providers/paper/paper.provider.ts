import { randomUUID } from 'node:crypto';
import type {
  Balance,
  Candle,
  LimitOrderRequest,
  MarketOrderRequest,
  OrderResult,
  PairInfo,
  SymbolPair,
  Ticker,
} from '@spotdeck/shared';
import { pairToSlash, parsePair } from '@spotdeck/shared';
import type { IExchangeProvider } from '../../core/exchange.interface.js';
import { Decimal, ceilToStep, d, dStr, floorToStep } from '../../utils/decimal.js';
import { logger } from '../../utils/logger.js';

const DEFAULT_BALANCES: Balance[] = [
  { currency: 'USD', available: '10000', total: '10000' },
  { currency: 'BTC', available: '0.25', total: '0.25' },
  { currency: 'ETH', available: '2', total: '2' },
];

const DEFAULT_BASE_STEP = '0.00000001';
/** Closed orders kept so a restarted engine can still look up how they ended. */
const CLOSED_ORDERS_KEPT = 200;

export interface PaperStateStore {
  getPaperState(): string | null;
  setPaperState(json: string): void;
}

interface PaperState {
  balances: Balance[];
  orders: OrderResult[];
}

export interface PaperOptions {
  store?: PaperStateStore;
  paperTakerFeeBps?: string;
  /** Replaces the system time in replays. */
  clock?: () => number;
}

function isOpen(order: OrderResult): boolean {
  return order.status === 'open';
}

/**
 * Virtual wallet on live prices. Takers cross the spread and pay a fee; post-only limits
 * rest for free and fill only when the opposite side of the book reaches their price.
 */
export class PaperExchangeProvider implements IExchangeProvider {
  readonly id = 'paper';
  private balances: Balance[] = structuredClone(DEFAULT_BALANCES);
  private orders = new Map<string, OrderResult>();
  private readonly store?: PaperStateStore;
  private readonly feeRate: Decimal;
  private readonly clock: () => number;

  constructor(
    private readonly liveTickerSource: IExchangeProvider,
    options: PaperOptions = {},
  ) {
    this.store = options.store;
    this.feeRate = d(options.paperTakerFeeBps ?? '9').div(10_000);
    this.clock = options.clock ?? (() => Date.now());
  }

  async initialize(): Promise<void> {
    await this.liveTickerSource.initialize();
    const saved = this.store?.getPaperState();
    let restored = false;
    if (saved) {
      try {
        const state = JSON.parse(saved) as Partial<PaperState>;
        if (Array.isArray(state.balances) && Array.isArray(state.orders)) {
          this.orders = new Map(state.orders.map((o) => [o.exchangeOrderId, o]));
          this.balances = state.balances;
          restored = true;
        }
      } catch (err) {
        logger.warn({ err }, 'Saved paper state is corrupt; starting with default balances');
      }
    }
    logger.info({ restored }, 'Paper exchange ready with virtual balances');
  }

  /** Restores the starting wallet and forgets every paper order. */
  resetBalances(): Balance[] {
    this.balances = structuredClone(DEFAULT_BALANCES);
    this.orders.clear();
    this.persist();
    return this.getBalancesSync();
  }

  getBalancesSync(): Balance[] {
    return this.balances.map((b) => ({
      ...b,
      reserved: dStr(d(b.total).minus(b.available)),
    }));
  }

  async getSupportedPairs(): Promise<PairInfo[]> {
    return this.liveTickerSource.getSupportedPairs();
  }

  async getBalances(): Promise<Balance[]> {
    return this.getBalancesSync();
  }

  async getTicker(pair: SymbolPair | string): Promise<Ticker> {
    const ticker = await this.liveTickerSource.getTicker(pair);
    this.fillRestingOrders(ticker);
    return ticker;
  }

  async getPublicCandles(
    pair: SymbolPair,
    intervalMin: number,
    sinceMs: number,
    untilMs: number,
  ): Promise<Candle[]> {
    return this.liveTickerSource.getPublicCandles(pair, intervalMin, sinceMs, untilMs);
  }

  async placeMarketOrder(order: MarketOrderRequest): Promise<OrderResult> {
    const ticker = await this.getTicker(order.pair);
    return this.fillAsTaker(order, ticker, await this.baseStep(order.pair));
  }

  async placeLimitOrder(order: LimitOrderRequest): Promise<OrderResult> {
    const ticker = await this.getTicker(order.pair);
    const info = await this.pairInfo(order.pair);
    const step = info?.baseStep ?? DEFAULT_BASE_STEP;
    const round = order.side === 'buy' ? floorToStep : ceilToStep;
    const roundedLimit = round(order.limitPrice, info?.priceTick);
    const normalized: LimitOrderRequest = { ...order, limitPrice: dStr(roundedLimit) };
    const limit = roundedLimit;
    const crosses = order.side === 'buy' ? limit.gte(ticker.ask) : limit.lte(ticker.bid);
    if (crosses) {
      return order.postOnly
        ? this.reject(normalized, 'Post-only order would cross the book')
        : this.fillAsTaker(normalized, ticker, step);
    }

    const base = floorToStep(
      order.amountType === 'quote' ? d(order.amount).div(limit) : order.amount,
      step,
    );
    const [currency, locked] =
      order.side === 'buy' ? [order.pair.quote, base.mul(limit)] : [order.pair.base, base];
    const problem = this.fundsProblem(base, currency, locked);
    if (problem) {
      return this.reject(normalized, problem);
    }
    this.adjust(currency, locked.neg(), d(0));
    // The fill size is fixed now, so keep it with the order as `requestedAmount` in base.
    return this.record({
      ...this.baseResult(normalized),
      status: 'open',
      requestedAmount: dStr(base),
      amountType: 'base',
      executedBaseAmount: '0',
      isMaker: true,
    });
  }

  async cancelOrder(exchangeOrderId: string, _pair?: SymbolPair): Promise<boolean> {
    const order = this.orders.get(exchangeOrderId);
    if (!order || !isOpen(order)) {
      return false;
    }
    const { currency, amount } = this.lockedFunds(order);
    this.adjust(currency, amount, d(0));
    this.record({ ...order, status: 'cancelled', updatedAt: this.nowIso() });
    return true;
  }

  async getActiveOrders(pair?: SymbolPair): Promise<OrderResult[]> {
    const wanted = pair && pairToSlash(pair);
    return [...this.orders.values()].filter((o) => isOpen(o) && (!wanted || o.pair === wanted));
  }

  async getOrder(orderId: string): Promise<OrderResult | null> {
    const order = this.orders.get(orderId);
    if (order && isOpen(order)) {
      await this.getTicker(order.pair);
    }
    return this.orders.get(orderId) ?? null;
  }

  async findOrderByClientOrderId(clientOrderId: string): Promise<OrderResult | null> {
    return [...this.orders.values()].find((o) => o.clientOrderId === clientOrderId) ?? null;
  }

  private fillRestingOrders(ticker: Ticker): void {
    for (const order of this.orders.values()) {
      if (!isOpen(order) || order.pair !== ticker.pair || !order.limitPrice) {
        continue;
      }
      const limit = d(order.limitPrice);
      const reached = order.side === 'buy' ? limit.gte(ticker.ask) : limit.lte(ticker.bid);
      if (!reached) {
        continue;
      }
      const base = d(order.requestedAmount);
      const quote = base.mul(limit);
      const pair = parsePair(order.pair);
      if (order.side === 'buy') {
        this.adjust(pair.quote, d(0), quote.neg());
        this.adjust(pair.base, base, base);
      } else {
        this.adjust(pair.base, d(0), base.neg());
        this.adjust(pair.quote, quote, quote);
      }
      this.record({
        ...order,
        status: 'filled',
        executedBaseAmount: dStr(base),
        averageFillPrice: order.limitPrice,
        feeAmount: '0',
        feeCurrency: pair.quote,
        updatedAt: this.nowIso(),
      });
    }
  }

  private fillAsTaker(
    order: MarketOrderRequest | LimitOrderRequest,
    ticker: Ticker,
    step: string,
  ): OrderResult {
    const price = d(order.side === 'buy' ? ticker.ask : ticker.bid);
    const gross = order.amountType === 'quote' ? d(order.amount).div(price) : d(order.amount);
    // Buys receive less base and sells receive less quote; the fee is reported in quote.
    const keep = d(1).minus(this.feeRate);
    const base = floorToStep(order.side === 'buy' ? gross.mul(keep) : gross, step);
    const notional = base.mul(price);
    const rawFee =
      order.side === 'buy' ? notional.div(keep).minus(notional) : notional.mul(this.feeRate);
    const fee = rawFee.toDecimalPlaces(8, Decimal.ROUND_HALF_UP);

    const [currency, cost] =
      order.side === 'buy' ? [order.pair.quote, notional.plus(fee)] : [order.pair.base, base];
    const problem = this.fundsProblem(base, currency, cost);
    if (problem) {
      return this.reject(order, problem);
    }
    this.adjust(currency, cost.neg(), cost.neg());
    if (order.side === 'buy') {
      this.adjust(order.pair.base, base, base);
    } else {
      const proceeds = notional.minus(fee);
      this.adjust(order.pair.quote, proceeds, proceeds);
    }
    return this.record({
      ...this.baseResult(order),
      status: 'filled',
      executedBaseAmount: dStr(base),
      averageFillPrice: dStr(price),
      feeAmount: dStr(fee),
      feeCurrency: order.pair.quote,
      isMaker: false,
    });
  }

  private fundsProblem(base: Decimal, currency: string, needed: Decimal): string | null {
    if (base.lte(0)) {
      return 'Order is smaller than the minimum size step';
    }
    const available = this.balances.find((b) => b.currency === currency)?.available ?? '0';
    return needed.gt(available)
      ? `Insufficient ${currency}: need ${dStr(needed)}, have ${available}`
      : null;
  }

  private lockedFunds(order: OrderResult): { currency: string; amount: Decimal } {
    const pair = parsePair(order.pair);
    const base = d(order.requestedAmount);
    return order.side === 'buy'
      ? { currency: pair.quote, amount: base.mul(order.limitPrice ?? '0') }
      : { currency: pair.base, amount: base };
  }

  private async pairInfo(pair: SymbolPair): Promise<PairInfo | undefined> {
    return (await this.getSupportedPairs()).find((p) => p.pair === pairToSlash(pair));
  }

  private async baseStep(pair: SymbolPair): Promise<string> {
    return (await this.pairInfo(pair))?.baseStep ?? DEFAULT_BASE_STEP;
  }

  private baseResult(order: MarketOrderRequest | LimitOrderRequest): OrderResult {
    const now = this.nowIso();
    const limitPrice = 'limitPrice' in order ? order.limitPrice : undefined;
    return {
      exchangeOrderId: `paper-${randomUUID()}`,
      clientOrderId: order.clientOrderId,
      provider: this.id,
      pair: pairToSlash(order.pair),
      side: order.side,
      mode: 'dry_run',
      orderType: limitPrice === undefined ? 'market' : 'limit',
      status: 'pending',
      requestedAmount: order.amount,
      amountType: order.amountType,
      limitPrice,
      createdAt: now,
      updatedAt: now,
      triggerSource: order.triggerSource,
    };
  }

  private reject(order: MarketOrderRequest | LimitOrderRequest, reason: string): OrderResult {
    return this.record({ ...this.baseResult(order), status: 'rejected', rejectReason: reason });
  }

  private record(order: OrderResult): OrderResult {
    this.orders.set(order.exchangeOrderId, order);
    const closed = [...this.orders.values()].filter((o) => !isOpen(o));
    for (const old of closed.slice(0, Math.max(0, closed.length - CLOSED_ORDERS_KEPT))) {
      this.orders.delete(old.exchangeOrderId);
    }
    this.persist();
    return order;
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  private persist(): void {
    const state: PaperState = { balances: this.balances, orders: [...this.orders.values()] };
    this.store?.setPaperState(JSON.stringify(state));
  }

  private adjust(currency: string, available: Decimal, total: Decimal): void {
    let balance = this.balances.find((b) => b.currency === currency);
    if (!balance) {
      balance = { currency, available: '0', total: '0' };
      this.balances.push(balance);
    }
    balance.available = dStr(d(balance.available).plus(available));
    balance.total = dStr(d(balance.total).plus(total));
  }
}
