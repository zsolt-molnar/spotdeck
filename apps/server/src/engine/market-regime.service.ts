import {
  type Candle,
  type MarketRegime,
  type MarketRegimeSnapshot,
  type PresetKey,
  type StrategyName,
  type SymbolPair,
  pairToSlash,
} from '@spotdeck/shared';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import { Decimal, d, dStr } from '../utils/decimal.js';
import { logger } from '../utils/logger.js';

export const CANDLE_INTERVAL_MIN = 15;
export const REGIME_CACHE_TTL_MS = 120_000;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const FAST_EMA_BARS = 20;
const SLOW_EMA_BARS = 50;
const SLOPE_BARS = 24;
/** Older data would describe a market that may have moved on. */
const MAX_CANDLE_AGE_MS = 60 * 60 * 1000;
const METRIC_DECIMALS = 4;

/** `statusCode` becomes the HTTP status in the API error handler. */
export class MarketRegimeUnavailableError extends Error {
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = 'MarketRegimeUnavailableError';
  }
}

interface Metrics {
  change24h: Decimal;
  range24h: Decimal;
  drawdown: Decimal;
  emaSpread: Decimal;
  slope6h: Decimal;
}

interface Verdict {
  regime: MarketRegime;
  recommendedStrategy: StrategyName;
  recommendedPreset: PresetKey;
  summary: string;
}

function pctChange(from: Decimal, to: Decimal): Decimal {
  return to.minus(from).div(from).mul(100);
}

/** Seeded with the simple average of the first `period` values. */
function ema(values: Decimal[], period: number): Decimal {
  const seed = values
    .slice(0, period)
    .reduce((sum, v) => sum.plus(v), d(0))
    .div(period);
  const weight = d(2).div(period + 1);
  return values.slice(period).reduce((prev, v) => v.minus(prev).mul(weight).plus(prev), seed);
}

function computeMetrics(candles: Candle[]): Metrics {
  const closes = candles.map((c) => d(c.close));
  const first = candles[0];
  const last = closes.at(-1);
  const slopeBase = closes.at(-1 - SLOPE_BARS);
  if (!first || !last || !slopeBase || closes.length < SLOW_EMA_BARS) {
    throw new MarketRegimeUnavailableError(
      `Not enough candle history: ${closes.length} of ${SLOW_EMA_BARS} bars needed`,
    );
  }
  const high = Decimal.max(...candles.map((c) => c.high));
  const low = Decimal.min(...candles.map((c) => c.low));
  return {
    change24h: pctChange(d(first.open), last),
    range24h: pctChange(low, high),
    drawdown: high.minus(last).div(high).mul(100),
    emaSpread: pctChange(ema(closes, SLOW_EMA_BARS), ema(closes, FAST_EMA_BARS)),
    slope6h: pctChange(slopeBase, last),
  };
}

/** First match wins. Compares unrounded values. */
function decide(m: Metrics): Verdict {
  const pct = (value: Decimal) => `${value.toFixed(2)}%`;

  if (m.emaSpread.lt(0) && (m.drawdown.gte('3.5') || m.change24h.lte('-3.5'))) {
    return {
      regime: 'bearish_flush',
      recommendedStrategy: 'daily_ma_trend',
      recommendedPreset: 'sma_50_filter',
      summary: `Sell-off: ${pct(m.drawdown)} below the 24h high with EMA20 under EMA50. Stay in cash until daily close reclaims SMA50.`,
    };
  }

  if (m.emaSpread.gt(0) && m.slope6h.gt('0.4') && m.drawdown.lte('1.5')) {
    const pulledBack = m.drawdown.gt('0.75');
    return {
      regime: 'bullish',
      recommendedStrategy: 'daily_trend_breakout',
      recommendedPreset: pulledBack ? 'standard_20d' : 'slow_40d',
      summary: `Uptrend: up ${pct(m.slope6h)} in 6h and ${pct(m.drawdown)} below the 24h high. Ride daily breakouts with an ATR trailing exit.`,
    };
  }

  if (m.range24h.lt('1.2') && m.emaSpread.abs().lt('0.3')) {
    return {
      regime: 'low_vol',
      recommendedStrategy: 'daily_ma_trend',
      recommendedPreset: 'ema_20_50',
      summary: `Low volatility: only a ${pct(m.range24h)} range in 24h. Wait for a confirmed daily EMA 20/50 trend.`,
    };
  }

  const falling = m.emaSpread.lt(0) && m.change24h.lt(0);
  return {
    regime: 'choppy',
    recommendedStrategy: 'swing_pullback',
    recommendedPreset: 'deep_swing_4h',
    summary: falling
      ? `Caution, drifting down: ${pct(m.change24h)} in 24h with EMA20 under EMA50. Swing pullback stays unarmed while daily close is below EMA50.`
      : `Mixed intraday action: a ${pct(m.range24h)} range in 24h suits waiting for 4h ATR pullbacks inside a daily uptrend.`,
  };
}

/** Expects candles oldest first. Throws when they are too few or too old to judge. */
export function classifyMarketRegime(
  pair: SymbolPair,
  candles: Candle[],
  now: number,
): MarketRegimeSnapshot {
  const metrics = computeMetrics(candles);
  const newest = candles.at(-1);
  if (!newest || now - newest.start > MAX_CANDLE_AGE_MS) {
    throw new MarketRegimeUnavailableError(`Candles for ${pairToSlash(pair)} are out of date`);
  }
  const round = (value: Decimal) => dStr(value.toDecimalPlaces(METRIC_DECIMALS));
  return {
    pair,
    ...decide(metrics),
    metrics: {
      change24hPct: round(metrics.change24h),
      range24hPct: round(metrics.range24h),
      drawdownFrom24hHighPct: round(metrics.drawdown),
      ema20VsEma50Pct: round(metrics.emaSpread),
      slope6hPct: round(metrics.slope6h),
    },
    fetchedAt: new Date(now).toISOString(),
    candleCount: candles.length,
  };
}

/** Advice for the deck. It never touches the engine or its config. */
export class MarketRegimeService {
  private readonly cache = new Map<string, { at: number; snapshot: MarketRegimeSnapshot }>();
  private readonly inFlight = new Map<string, Promise<MarketRegimeSnapshot>>();

  constructor(
    private readonly provider: Pick<IExchangeProvider, 'getPublicCandles'>,
    private readonly clock: () => number = Date.now,
  ) {}

  async getSnapshot(pair: SymbolPair): Promise<MarketRegimeSnapshot> {
    const key = pairToSlash(pair);
    const cached = this.cache.get(key);
    if (cached && this.clock() - cached.at < REGIME_CACHE_TTL_MS) {
      return cached.snapshot;
    }
    const pending = this.inFlight.get(key);
    if (pending) {
      return pending;
    }
    const request = this.load(pair, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }

  private async load(pair: SymbolPair, key: string): Promise<MarketRegimeSnapshot> {
    const now = this.clock();
    let candles: Candle[];
    try {
      candles = await this.provider.getPublicCandles(
        pair,
        CANDLE_INTERVAL_MIN,
        now - WINDOW_MS,
        now,
      );
    } catch (err) {
      logger.warn({ err, pair: key }, 'Candle request failed; market regime unavailable');
      throw new MarketRegimeUnavailableError(`Could not load candles for ${key}`);
    }
    const snapshot = classifyMarketRegime(pair, candles, now);
    this.cache.set(key, { at: now, snapshot });
    return snapshot;
  }
}
