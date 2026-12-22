import type {
  OrderResult,
  OrderSide,
  RuntimeConfig,
  StrategyPairStateSnapshot,
  StrategyParams,
  StrategySignal,
  SymbolPair,
  Ticker,
  TickerSnapshot,
} from '@spotdeck/shared';

export interface StrategyContext {
  ticker: Ticker;
  config: RuntimeConfig;
  now: number;
}

/** A holding reloaded from the database after a restart. */
export interface RestoredPosition {
  pair: string;
  entryFillPrice: string;
  baseAmount: string;
  entryQuoteSpent: string;
  trailingPeak?: string;
  openedAt: string;
}

/**
 * Two-phase lifecycle: `onTick` only proposes a signal. A signal may be refused by
 * RiskManager or never fill, so holdings change only in the order callbacks.
 */
export interface IStrategy {
  readonly id: string;
  /** Updates parameters immediately on boot or runtime config change (even while stopped). */
  setParams?(params: StrategyParams): void;
  /** Records prices, including while an order is working and `onTick` is not called. */
  observe?(ctx: StrategyContext): void;
  onTick(ctx: StrategyContext): StrategySignal | null;
  onOrderPlaced?(order: OrderResult): void | Promise<void>;
  onOrderFilled(order: OrderResult, ticker: TickerSnapshot): void | Promise<void>;
  onOrderCancelledOrRejected(
    pair: SymbolPair,
    side: OrderSide,
    reason: string,
    partialFilledBase?: string,
    avgFillPrice?: string,
    partialQuoteSpent?: string,
  ): void | Promise<void>;
  /** The engine dropped a position that is gone or too small to sell. */
  onPositionClosed?(pair: SymbolPair): void;
  getPairStates(): Record<string, StrategyPairStateSnapshot>;
  restorePosition?(position: RestoredPosition): void;
  seedHistory?(ticks: Ticker[]): void;
  reset?(): void;
}
