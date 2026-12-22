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
import { pairToDash, pairToSlash } from '@spotdeck/shared';
import type { Env } from '../../config/env.js';
import { ExchangeError } from '../../core/exchange.error.js';
import type { IExchangeProvider } from '../../core/exchange.interface.js';
import { Decimal, ceilToStep, d, dStr, floorToStep } from '../../utils/decimal.js';
import { logger } from '../../utils/logger.js';
import { assertKeyModeForLive, loadPrivateKeyPem } from './revolut-x.auth.js';
import {
  RevolutXClient,
  type RevolutXClientOptions,
  fetchPublicCandles,
  parseOrderBook,
} from './revolut-x.client.js';
import type {
  RevolutXOrderBody,
  RevolutXOrderBookRaw,
  RevolutXOrderRaw,
  RevolutXOrderState,
} from './revolut-x.types.js';

/** Used only when the pair configuration cannot be loaded. */
const DEFAULT_PAIRS: PairInfo[] = ['BTC/USD', 'ETH/USD', 'SOL/USD'].map((pair) => {
  const [base = '', quote = ''] = pair.split('/');
  return { pair, base, quote, baseStep: '0.0000001', quoteStep: '0.01' };
});

const FILL_POLL_ATTEMPTS = 5;
const FILL_POLL_DELAY_MS = 200;

/** The rejection wording is undocumented, so match the phrases exchanges commonly use. */
const POST_ONLY_REJECTION =
  /post[\s_-]?only|would (immediately )?(match|execute|cross|trade|take)/i;

const STATUS_MAP: Record<RevolutXOrderState, OrderResult['status']> = {
  pending_new: 'pending',
  new: 'open',
  partially_filled: 'partially_filled',
  filled: 'filled',
  cancelled: 'cancelled',
  rejected: 'rejected',
  replaced: 'cancelled',
};

export class RevolutXProvider implements IExchangeProvider {
  readonly id = 'revolut_x';
  private client: RevolutXClient | null = null;
  private pairsCache: PairInfo[] = DEFAULT_PAIRS;
  private keyMode: number | null = null;
  /** Most price decimals seen per pair; the API does not publish a price tick. */
  private readonly priceDecimals = new Map<string, number>();

  constructor(
    private readonly env: Env,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clientOptions: Partial<
      Pick<
        RevolutXClientOptions,
        'maxRateLimitRetries' | 'rateLimitBaseDelayMs' | 'rateLimitMaxDelayMs' | 'sleepImpl'
      >
    > = {},
  ) {}

  async initialize(): Promise<void> {
    if (!this.env.REVX_API_KEY) {
      logger.warn(
        'Revolut X provider: REVX_API_KEY empty — public order-book only (rate limits likely)',
      );
      this.client = null;
      return;
    }
    const { key, mode } = loadPrivateKeyPem(
      this.env.REVX_PRIVATE_KEY_PATH,
      this.env.REVX_PRIVATE_KEY_PASSPHRASE,
    );
    this.keyMode = mode;
    assertKeyModeForLive(mode, this.env.DRY_RUN);
    this.client = new RevolutXClient({
      baseUrl: this.env.REVX_BASE_URL,
      apiKey: this.env.REVX_API_KEY,
      privateKey: key,
      fetchImpl: this.fetchImpl,
      ...this.clientOptions,
    });
    try {
      this.pairsCache = await this.client.getPairs();
    } catch (err) {
      logger.warn({ err }, 'Failed to load Revolut X pairs; using defaults');
      this.pairsCache = DEFAULT_PAIRS;
    }
    try {
      // Warm ticker cache so the first engine tick does not stampede public books.
      await this.client.getTickers();
      logger.info('Revolut X auth tickers warmed');
    } catch (err) {
      logger.warn({ err }, 'Failed to warm Revolut X tickers');
    }
  }

  async getSupportedPairs(): Promise<PairInfo[]> {
    return this.pairsCache.map((p) => ({ ...p, priceTick: this.priceTick(p.pair) }));
  }

  async getBalances(): Promise<Balance[]> {
    if (!this.client) {
      throw new ExchangeError('Authenticated Revolut X client required for balances', {
        code: 'NO_AUTH',
      });
    }
    const raw = await this.client.getBalances();
    return raw.map((b) => ({
      currency: b.currency,
      available: String(b.available),
      total: String(b.total),
      reserved: b.reserved !== undefined ? String(b.reserved) : undefined,
      staked: b.staked !== undefined ? String(b.staked) : undefined,
    }));
  }

  async getTicker(pair: SymbolPair | string): Promise<Ticker> {
    const ticker = await this.fetchTicker(pairToSlash(pair));
    const decimals = Math.max(d(ticker.bid).decimalPlaces(), d(ticker.ask).decimalPlaces());
    this.priceDecimals.set(
      ticker.pair,
      Math.max(decimals, this.priceDecimals.get(ticker.pair) ?? 0),
    );
    return ticker;
  }

  async getPublicCandles(
    pair: SymbolPair,
    intervalMin: number,
    sinceMs: number,
    untilMs: number,
  ): Promise<Candle[]> {
    if (this.client) {
      return this.client.getPublicCandles(pair, intervalMin, sinceMs, untilMs);
    }
    const options = {
      baseUrl: this.env.REVX_BASE_URL,
      fetchImpl: this.fetchImpl,
      ...this.clientOptions,
    };
    return fetchPublicCandles(options, pair, intervalMin, sinceMs, untilMs);
  }

  private priceTick(pair: string): string | undefined {
    const quoteStep = this.pairsCache.find((p) => p.pair === pair)?.quoteStep;
    const decimals = this.priceDecimals.get(pair);
    if (decimals === undefined) {
      return quoteStep;
    }
    const seen = new Decimal(10).pow(-decimals);
    return dStr(quoteStep ? Decimal.min(quoteStep, seen) : seen);
  }

  private async fetchTicker(slash: string): Promise<Ticker> {
    // Prefer signed /api/1.0/tickers when keys exist — public order-book is easily 429'd.
    if (this.client) {
      try {
        const quote = await this.client.getTickerFromAuth(slash);
        return { pair: slash, ...quote, ts: new Date().toISOString() };
      } catch (err) {
        logger.warn({ err, pair: slash }, 'Auth tickers failed; falling back to public book');
      }
      try {
        const book = await this.client.getOrderBook(slash);
        return { pair: slash, ...book, ts: new Date().toISOString() };
      } catch (err) {
        logger.warn({ err, pair: slash }, 'Public order book failed after auth ticker miss');
        throw new ExchangeError(`Unable to fetch ticker for ${slash}`, { code: 'TICKER_FAIL' });
      }
    }

    const symbol = pairToDash(slash);
    for (const apiPath of [
      `/api/2.0/public/order-book/${symbol}`,
      `/api/1.0/public/order-book/${symbol}`,
    ]) {
      try {
        const res = await this.fetchImpl(`${this.env.REVX_BASE_URL}${apiPath}`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          continue;
        }
        const raw = (await res.json()) as RevolutXOrderBookRaw;
        const book = parseOrderBook(raw, symbol);
        return {
          pair: slash,
          ...book,
          ts: new Date().toISOString(),
        };
      } catch {
        // try next path
      }
    }

    throw new ExchangeError(`Unable to fetch ticker for ${slash}`, { code: 'TICKER_FAIL' });
  }

  async placeMarketOrder(order: MarketOrderRequest): Promise<OrderResult> {
    const placed = await this.submit(order, {
      client_order_id: order.clientOrderId,
      symbol: pairToDash(order.pair),
      side: order.side,
      order_configuration: { market: this.size(order) },
    });
    return this.awaitFill(placed);
  }

  async placeLimitOrder(order: LimitOrderRequest): Promise<OrderResult> {
    const tick = this.priceTick(pairToSlash(order.pair));
    const round = order.side === 'buy' ? floorToStep : ceilToStep;
    const limitPrice = dStr(round(order.limitPrice, tick));
    const request = { ...order, limitPrice };
    const body: RevolutXOrderBody = {
      client_order_id: order.clientOrderId,
      symbol: pairToDash(order.pair),
      side: order.side,
      order_configuration: {
        limit: {
          ...this.size(order),
          price: limitPrice,
          execution_instructions: order.postOnly ? ['post_only'] : ['allow_taker'],
        },
      },
    };
    try {
      const placed = await this.submit(request, body);
      return placed.status === 'filled' ? await this.awaitFill(placed) : placed;
    } catch (err) {
      if (
        order.postOnly &&
        err instanceof ExchangeError &&
        !err.outcomeUnknown &&
        err.status !== undefined &&
        POST_ONLY_REJECTION.test(err.message)
      ) {
        return this.fromRequest(request, '', 'rejected', 'Post-only order would cross the book');
      }
      throw err;
    }
  }

  async cancelOrder(exchangeOrderId: string, _pair?: SymbolPair): Promise<boolean> {
    return this.tradingClient().cancelOrder(exchangeOrderId);
  }

  async getActiveOrders(pair?: SymbolPair): Promise<OrderResult[]> {
    if (!this.client) {
      return [];
    }
    const raw = await this.client.getActiveOrders(pair && pairToSlash(pair));
    return raw.map((o) => this.mapOrder(o));
  }

  async getOrder(orderId: string): Promise<OrderResult | null> {
    if (!this.client) {
      return null;
    }
    const raw = await this.client.getOrder(orderId);
    return raw ? this.mapOrder(raw) : null;
  }

  async findOrderByClientOrderId(
    clientOrderId: string,
    pair?: SymbolPair,
  ): Promise<OrderResult | null> {
    const raw = await this.tradingClient().findOrderByClientOrderId(
      clientOrderId,
      pair && pairToSlash(pair),
    );
    return raw ? this.mapOrder(raw) : null;
  }

  private tradingClient(): RevolutXClient {
    if (!this.client) {
      throw new ExchangeError('Authenticated Revolut X client required for orders', {
        code: 'NO_AUTH',
      });
    }
    if (this.env.DRY_RUN) {
      throw new ExchangeError('Live order call in DRY_RUN; use the paper provider', {
        code: 'DRY_RUN',
      });
    }
    assertKeyModeForLive(this.keyMode, this.env.DRY_RUN);
    return this.client;
  }

  private size(order: MarketOrderRequest): { quote_size: string } | { base_size: string } {
    const info = this.pairsCache.find((p) => p.pair === pairToSlash(order.pair));
    return order.amountType === 'quote'
      ? { quote_size: dStr(floorToStep(order.amount, info?.quoteStep)) }
      : { base_size: dStr(floorToStep(order.amount, info?.baseStep)) };
  }

  private async submit(
    order: MarketOrderRequest | LimitOrderRequest,
    body: RevolutXOrderBody,
  ): Promise<OrderResult> {
    const client = this.tradingClient();
    try {
      const placed = await client.placeOrder(body);
      const state = (placed.state ?? '').toLowerCase() as RevolutXOrderState;
      return this.fromRequest(order, placed.venue_order_id, STATUS_MAP[state] ?? 'pending');
    } catch (err) {
      // A 4xx reply other than 408 Request Timeout means the order was refused.
      // 408, 5xx (502/503/504), AbortError, and network errors may have reached the exchange.
      if (
        err instanceof ExchangeError &&
        err.status !== undefined &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408
      ) {
        throw err;
      }
      const found = await client
        .findOrderByClientOrderId(order.clientOrderId, pairToSlash(order.pair))
        .catch(() => null);
      if (found) {
        // Active/historical list endpoints omit total_fee & fee_currency; hydrate via GET /orders/{id}.
        const hydrated = await client.getOrder(found.id).catch(() => null);
        logger.warn({ clientOrderId: order.clientOrderId }, 'Recovered order after POST failure');
        return {
          ...this.mapOrder(hydrated ?? found),
          requestedAmount: order.amount,
          amountType: order.amountType,
          triggerSource: order.triggerSource,
        };
      }
      throw new ExchangeError('Order outcome unknown after a failed submission', {
        code: 'ORDER_OUTCOME_UNKNOWN',
        outcomeUnknown: true,
      });
    }
  }

  /** The POST reply has no fill data, so read the order until it is closed. */
  private async awaitFill(placed: OrderResult): Promise<OrderResult> {
    if (placed.status === 'rejected') {
      return placed;
    }
    // Never report a fill without its size and price.
    let latest: OrderResult = { ...placed, status: 'pending' };
    for (let i = 0; i < FILL_POLL_ATTEMPTS; i++) {
      try {
        const fresh = await this.getOrder(placed.exchangeOrderId);
        if (fresh) {
          latest = {
            ...fresh,
            requestedAmount: placed.requestedAmount,
            amountType: placed.amountType,
            triggerSource: placed.triggerSource,
          };
        }
      } catch (err) {
        logger.warn({ err }, 'Fill lookup failed; will retry');
      }
      const fillReady =
        latest.status === 'filled' &&
        latest.averageFillPrice !== undefined &&
        d(latest.executedBaseAmount ?? '0').gt(0);
      if (fillReady || latest.status === 'cancelled' || latest.status === 'rejected') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, FILL_POLL_DELAY_MS));
    }
    return latest;
  }

  private fromRequest(
    order: MarketOrderRequest | LimitOrderRequest,
    exchangeOrderId: string,
    status: OrderResult['status'],
    rejectReason?: string,
  ): OrderResult {
    const isLimit = 'limitPrice' in order;
    const now = new Date().toISOString();
    return {
      exchangeOrderId,
      clientOrderId: order.clientOrderId,
      provider: this.id,
      pair: pairToSlash(order.pair),
      side: order.side,
      mode: 'live',
      orderType: isLimit ? 'limit' : 'market',
      status,
      requestedAmount: order.amount,
      amountType: order.amountType,
      limitPrice: isLimit ? order.limitPrice : undefined,
      isMaker: isLimit ? order.postOnly || undefined : false,
      rejectReason,
      createdAt: now,
      updatedAt: now,
      triggerSource: order.triggerSource,
    };
  }

  private mapOrder(raw: RevolutXOrderRaw): OrderResult {
    const pair = pairToSlash(raw.symbol);
    const isLimit = (raw.type ?? '').toLowerCase() === 'limit';
    const rawSide = (raw.side ?? 'buy').toLowerCase() as OrderResult['side'];
    const rawStatus = (raw.status ?? 'pending_new').toLowerCase() as RevolutXOrderState;
    const gross = d(raw.filled_quantity ?? '0');
    const feeInBase = rawSide === 'buy' && raw.fee_currency === pair.split('/')[0];
    const executed = feeInBase ? gross.minus(raw.total_fee ?? '0') : gross;
    const createdAt = new Date(raw.created_date ?? Date.now()).toISOString();
    return {
      exchangeOrderId: raw.id,
      clientOrderId: raw.client_order_id,
      provider: this.id,
      pair,
      side: rawSide,
      mode: 'live',
      orderType: isLimit ? 'limit' : 'market',
      status: STATUS_MAP[rawStatus] ?? 'pending',
      requestedAmount: raw.quantity ?? raw.amount ?? '0',
      amountType: raw.quantity === undefined ? 'quote' : 'base',
      limitPrice: isLimit ? raw.price : undefined,
      executedBaseAmount: dStr(executed),
      averageFillPrice: raw.average_fill_price,
      feeAmount: raw.total_fee,
      feeCurrency: raw.fee_currency,
      isMaker: isLimit ? raw.execution_instructions?.includes('post_only') || undefined : false,
      rejectReason: raw.reject_reason,
      createdAt,
      updatedAt: raw.updated_date ? new Date(raw.updated_date).toISOString() : createdAt,
    };
  }
}
