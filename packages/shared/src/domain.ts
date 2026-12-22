export type OrderSide = 'buy' | 'sell';
export type AmountType = 'base' | 'quote';
export type OrderType = 'market' | 'limit';
export type ExecutionMode = 'maker_prefer' | 'market_only';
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
export type StrategyId = 'manual_only' | 'threshold_dip';
export type SignalUrgency = 'maker_preferred' | 'immediate_market';
export type SignalReason = 'dip_rebound_buy' | 'trailing_take_profit' | 'stop_loss' | 'time_stop';
export type StrategyPhase =
  | 'WATCHING'
  | 'ARMED_DIP'
  | 'WORKING_BUY'
  | 'HOLDING'
  | 'TRAILING_EXIT'
  | 'WORKING_SELL';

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
  triggerSource: TriggerSource;
}

export interface LimitOrderRequest extends MarketOrderRequest {
  limitPrice: string;
  /** Reject instead of paying taker fees when the price would cross the book. */
  postOnly: boolean;
}

/** An order intent from a strategy. The engine picks limit or market from `urgency`. */
export interface StrategySignal extends MarketOrderRequest {
  triggerSource: 'strategy';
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

export interface StrategyParams {
  executionMode: ExecutionMode;
  lookbackMinutes: number;
  dipPct: string;
  reboundConfirmPct: string;
  takeProfitPct: string;
  trailDropPct: string;
  stopLossPct: string;
  maxHoldMinutes: number;
  estimatedTakerFeeBps: string;
  makerEntryTimeoutSec: number;
  makerExitTimeoutSec: number;
}

export interface StrategyPairStateSnapshot {
  phase: StrategyPhase;
  windowPeak?: string;
  localTrough?: string;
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
  strategyId: StrategyId;
  /** Chart / manual-trade focus pair (display). */
  activePair: string;
  /** Pairs the strategy evaluates every tick (auto-trade universe). */
  watchPairs: string[];
  maxOrderQuoteSize: string;
  maxSpreadPct: string;
  /** Per-pair cooldown between entries. Exits are never delayed by it. */
  cooldownSeconds: number;
  pollIntervalMs: number;
  maxOpenPositions: number;
  /** Per quote currency; `0` disables the breaker. */
  maxDailyLossQuote: string;
  preventDuplicateBaseAsset: boolean;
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
