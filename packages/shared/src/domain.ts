import type { PresetKey } from './presets.js';

export type OrderSide = 'buy' | 'sell';
export type AmountType = 'base' | 'quote';
export type OrderType = 'market' | 'limit';
export type ExecutionMode = 'maker_prefer' | 'market_only';
/** `manual_ui` only appears on orders saved before manual trading was removed. */
export type TriggerSource = 'manual_ui' | 'strategy';
export type TradingMode = 'dry_run' | 'live';
export type OrderStatus =
  | 'open'
  | 'filled'
  | 'partially_filled'
  | 'pending'
  | 'cancelled'
  | 'rejected';
export type EngineState = 'stopped' | 'running' | 'paused';
export type CandleTimeframe = '4h' | '1d';
export type StrategyName = 'daily_trend_breakout' | 'daily_ma_trend' | 'swing_pullback';
export type MaTrendMode = 'ema_cross' | 'price_vs_sma';
export type SignalUrgency = 'maker_preferred' | 'immediate_market';
export type SignalReason =
  | 'donchian_breakout_buy'
  | 'ma_trend_buy'
  | 'swing_pullback_buy'
  | 'atr_trailing_exit'
  | 'ma_trend_exit'
  | 'target_take_profit'
  | 'stop_loss'
  | 'time_stop'
  | 'user_close';
export type StrategyPhase = 'WATCHING' | 'ARMED' | 'WORKING_BUY' | 'HOLDING' | 'WORKING_SELL';

/** Canonical pair: slash form in domain (`BTC/USD`), dash on Revolut X paths (`BTC-USD`). */
export interface SymbolPair {
  base: string;
  quote: string;
}

export interface MarketOrderRequest {
  clientOrderId: string;
  pair: SymbolPair;
  side: OrderSide;
  amountType: AmountType;
  amount: string;
  triggerSource: 'strategy';
}

export interface LimitOrderRequest extends MarketOrderRequest {
  limitPrice: string;
  /** Reject instead of paying taker fees when the price would cross the book. */
  postOnly: boolean;
}

/** An order intent from a strategy. The engine picks limit or market from `urgency`. */
export interface StrategySignal extends MarketOrderRequest {
  urgency: SignalUrgency;
  reason: SignalReason;
}

export interface OrderResult {
  exchangeOrderId: string;
  clientOrderId: string;
  provider: string;
  pair: string;
  side: OrderSide;
  mode: TradingMode;
  orderType: OrderType;
  status: OrderStatus;
  requestedAmount: string;
  amountType: AmountType;
  limitPrice?: string;
  /** Base actually received (buy, net of base-denominated fees) or sold (sell). */
  executedBaseAmount?: string;
  averageFillPrice?: string;
  feeAmount?: string;
  feeCurrency?: string;
  isMaker?: boolean;
  /** Net profit in quote currency; set only on sells that close a tracked position. */
  realizedPnlQuote?: string;
  reason?: SignalReason;
  rejectReason?: string;
  createdAt: string;
  /** Last state change; for filled orders this is the fill time. */
  updatedAt?: string;
  triggerSource?: TriggerSource;
}

export interface Balance {
  currency: string;
  available: string;
  total: string;
  reserved?: string;
  staked?: string;
}

export interface Ticker {
  pair: string;
  bid: string;
  ask: string;
  mid: string;
  spreadPct: string;
  ts: string;
}

export type TickerSnapshot = Ticker;

/** One price bar. Prices are decimal strings. */
export interface Candle {
  /** Bar open time in epoch milliseconds. */
  start: number;
  open: string;
  high: string;
  low: string;
  close: string;
}

export type MarketRegime = 'bullish' | 'choppy' | 'bearish_flush' | 'low_vol';

/** Signed percentages as decimal strings. */
export interface MarketRegimeMetrics {
  change24hPct: string;
  /** 24h high above the 24h low. */
  range24hPct: string;
  /** Distance below the 24h high, never negative. */
  drawdownFrom24hHighPct: string;
  ema20VsEma50Pct: string;
  slope6hPct: string;
}

/** Advice only: nothing in the engine acts on it. */
export interface MarketRegimeSnapshot {
  pair: SymbolPair;
  regime: MarketRegime;
  recommendedStrategy: StrategyName;
  recommendedPreset: PresetKey;
  metrics: MarketRegimeMetrics;
  summary: string;
  fetchedAt: string;
  candleCount: number;
}

export interface PairInfo {
  pair: string;
  base: string;
  quote: string;
  minBaseSize?: string;
  maxBaseSize?: string;
  minQuoteSize?: string;
  /** Smallest base quantity increment. */
  baseStep?: string;
  /** Smallest quote amount increment. */
  quoteStep?: string;
  /** Smallest price increment. */
  priceTick?: string;
}

export interface CommonStrategyParams {
  executionMode: ExecutionMode;
  estimatedTakerFeeBps: string;
  makerEntryTimeoutSec: number;
  makerExitTimeoutSec: number;
}

export interface DailyTrendBreakoutParams extends CommonStrategyParams {
  breakoutDays: number;
  atrPeriod: number;
  atrExitMultiple: string;
  /** Emergency percentage stop-loss checked on ticks; `0` disables it. */
  hardStopPct: string;
}

export interface DailyMaTrendParams extends CommonStrategyParams {
  mode: MaTrendMode;
  fastPeriod: number;
  slowPeriod: number;
  confirmCloses: number;
  /** Optional ATR stop multiple (14d ATR); `0` disables it. */
  atrStopMultiple: string;
}

export interface SwingPullbackParams extends CommonStrategyParams {
  trendEmaDays: number;
  atrPeriod: number;
  pullbackAtrMultiple: string;
  stopAtrMultiple: string;
  targetAtrMultiple: string;
  /** Maximum hold duration in hours; `0` disables the time-stop. */
  maxHoldHours: number;
}

export type StrategyParams = DailyTrendBreakoutParams | DailyMaTrendParams | SwingPullbackParams;

export interface StrategyPairStateSnapshot {
  phase: StrategyPhase;
  donchianHigh?: string;
  atr?: string;
  highestClose?: string;
  fastMa?: string;
  slowMa?: string;
  trendEma?: string;
  /** Persisted high-water mark (e.g., highest close since entry for ATR trailing exit). */
  trailingPeak?: string;
  entryFillPrice?: string;
  positionBaseSize?: string;
  targetExitPrice?: string;
  stopPrice?: string;
  unrealizedPnlPct?: string;
  workingOrderId?: string;
}

export interface StrategyStatus {
  pairs: Record<string, StrategyPairStateSnapshot>;
  /** Today's realized P&L keyed by quote currency; currencies are never summed. */
  realizedTodayByQuote: Record<string, string>;
}

export interface RuntimeConfig {
  /** Mirrors the server's DRY_RUN setting; it cannot be changed at runtime. */
  dryRun: boolean;
  strategyId: StrategyName;
  /** Pair shown in the chart. It does not affect trading. */
  activePair: string;
  /** Pairs the strategy evaluates every tick and candle close (auto-trade universe). */
  watchPairs: string[];
  maxOrderQuoteSize: string;
  maxSpreadPct: string;
  /** Per-pair cooldown between entries. Exits are never delayed by it. */
  cooldownSeconds: number;
  pollIntervalMs: number;
  maxOpenPositions: number;
  /** Per quote currency; `0` disables the breaker. */
  maxDailyLossQuote: string;
  strategyParams: StrategyParams;
}

export interface BotState {
  app: 'spotdeck';
  engine: EngineState;
  mode: TradingMode;
  provider: string;
  config: RuntimeConfig;
  uptimeMs: number;
}

export function pairToSlash(pair: SymbolPair | string): string {
  if (typeof pair === 'string') {
    return pair.includes('/') ? pair : pair.replace('-', '/');
  }
  return `${pair.base}/${pair.quote}`;
}

export function pairToDash(pair: SymbolPair | string): string {
  if (typeof pair === 'string') {
    return pair.includes('-') ? pair : pair.replace('/', '-');
  }
  return `${pair.base}-${pair.quote}`;
}

export function parsePair(input: string): SymbolPair {
  const normalized = pairToSlash(input);
  const [base, quote] = normalized.split('/');
  if (!base || !quote) {
    throw new Error(`Invalid pair: ${input}`);
  }
  return { base, quote };
}
