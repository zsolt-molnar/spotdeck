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

export interface IExchangeProvider {
  readonly id: string;
  initialize(): Promise<void>;
  getSupportedPairs(): Promise<PairInfo[]>;
  getBalances(): Promise<Balance[]>;
  getTicker(pair: SymbolPair | string): Promise<Ticker>;
  /** Oldest first. Unusable bars are left out, so the result can be short or empty. */
  getPublicCandles(
    pair: SymbolPair,
    intervalMin: number,
    sinceMs: number,
    untilMs: number,
  ): Promise<Candle[]>;
  placeMarketOrder(order: MarketOrderRequest): Promise<OrderResult>;
  /** Resolves with `status: 'rejected'` when a post-only order would cross the book. */
  placeLimitOrder(order: LimitOrderRequest): Promise<OrderResult>;
  /**
   * True when the exchange accepted the cancel, false when the order was already closed.
   * Either way it may have filled first, so read the final state with `getOrder`.
   */
  cancelOrder(exchangeOrderId: string, pair?: SymbolPair): Promise<boolean>;
  getActiveOrders(pair?: SymbolPair): Promise<OrderResult[]>;
  getOrder(orderId: string): Promise<OrderResult | null>;
  /** Null means the exchange has no such order; lookup failures must throw. */
  findOrderByClientOrderId(clientOrderId: string, pair?: SymbolPair): Promise<OrderResult | null>;
}
