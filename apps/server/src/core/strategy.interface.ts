import type {
  Candle,
  CandleTimeframe,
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
  stopPrice?: string;
  targetPrice?: string;
  openedAt: string;
}

/**
 * Two-phase lifecycle: `onCandleClose` and `onTick` only propose signals. A signal may be refused
 * by RiskManager or never fill, so holdings change only in the order callbacks.
 */
export interface IStrategy {
  readonly id: string;
  /** Closed-candle timeframes the strategy subscribes to (e.g. `['1d']` or `['1d', '4h']`). */
  readonly requiredTimeframes?: readonly CandleTimeframe[];
  /** Updates parameters immediately on boot or runtime config change (even while stopped). */
  setParams?(params: StrategyParams): void;
  /** Records live prices, including while an order is working and `onTick` is not called. */
  observe?(ctx: StrategyContext): void;
  /**
   * Primary signal hook for candle-driven strategies. Called strictly once per newly closed candle
   * bar (`candles` are sorted oldest-first and contain only closed bars).
   */
  onCandleClose?(
    pair: string,
    timeframe: CandleTimeframe,
    candles: readonly Candle[],
    context: StrategyContext,
  ): StrategySignal | null;
  /** Hydrates indicator state from cached historical closed candles on boot without emitting signals. */
  seedCandles?(pair: string, timeframe: CandleTimeframe, candles: readonly Candle[]): void;
  /** Live tick hook for protective stop-loss checks, target/time exits, and price observation. */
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
