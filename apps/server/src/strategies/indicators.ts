import type { Candle } from '@spotdeck/shared';
import { Decimal, d } from '../utils/decimal.js';

/** Simple moving average of the last `period` values. */
export function sma(values: readonly Decimal[], period: number): Decimal | null {
  if (period < 1 || values.length < period) {
    return null;
  }
  let sum = d(0);
  for (let i = values.length - period; i < values.length; i++) {
    sum = sum.plus(values[i] as Decimal);
  }
  return sum.div(period);
}

/** Causal SMA series: index `i` uses only `values[i - period + 1 .. i]`. */
export function smaSeries(values: readonly Decimal[], period: number): Array<Decimal | null> {
  if (period < 1) {
    return values.map(() => null);
  }
  const out: Array<Decimal | null> = new Array(values.length).fill(null);
  let sum = d(0);
  for (let i = 0; i < values.length; i++) {
    sum = sum.plus(values[i] as Decimal);
    if (i >= period) {
      sum = sum.minus(values[i - period] as Decimal);
    }
    if (i >= period - 1) {
      out[i] = sum.div(period);
    }
  }
  return out;
}

/**
 * Causal EMA series seeded with the SMA of the first `period` values.
 * Index `i` depends strictly on `values[0..i]` (zero lookahead).
 */
export function emaSeries(values: readonly Decimal[], period: number): Array<Decimal | null> {
  if (period < 1 || values.length < period) {
    return values.map(() => null);
  }
  const out: Array<Decimal | null> = new Array(values.length).fill(null);
  let seed = d(0);
  for (let i = 0; i < period; i++) {
    seed = seed.plus(values[i] as Decimal);
  }
  let current = seed.div(period);
  out[period - 1] = current;
  const alpha = d(2).div(period + 1);
  for (let i = period; i < values.length; i++) {
    current = (values[i] as Decimal).minus(current).mul(alpha).plus(current);
    out[i] = current;
  }
  return out;
}

/** Latest EMA over `values`, or null if fewer than `period` samples exist. */
export function ema(values: readonly Decimal[], period: number): Decimal | null {
  if (period < 1 || values.length < period) {
    return null;
  }
  return emaSeries(values, period).at(-1) ?? null;
}

/** True Range for one closed bar: `max(high - low, |high - prevClose|, |low - prevClose|)`. */
export function trueRange(current: Candle, previousClose: Decimal | null): Decimal {
  const high = d(current.high);
  const low = d(current.low);
  const range = high.minus(low);
  if (previousClose === null) {
    return range;
  }
  return Decimal.max(range, high.minus(previousClose).abs(), low.minus(previousClose).abs());
}

/**
 * Wilder's RMA Average True Range over closed candles, oldest first.
 * Requires at least `period + 1` candles so every True Range has a prior close (zero lookahead).
 */
export function atr(candles: readonly Candle[], period: number): Decimal | null {
  if (period < 1 || candles.length < period + 1) {
    return null;
  }
  let sum = d(0);
  for (let i = 1; i <= period; i++) {
    const prev = candles[i - 1] as Candle;
    const curr = candles[i] as Candle;
    sum = sum.plus(trueRange(curr, d(prev.close)));
  }
  let value = sum.div(period);
  const prevWeight = d(period - 1);
  for (let i = period + 1; i < candles.length; i++) {
    const prev = candles[i - 1] as Candle;
    const curr = candles[i] as Candle;
    const tr = trueRange(curr, d(prev.close));
    value = value.mul(prevWeight).plus(tr).div(period);
  }
  return value;
}

/**
 * Highest `high` over the strictly prior `lookback` closed bars (excluding the latest bar).
 * Requires at least `lookback + 1` candles so the latest bar never compares against itself.
 */
export function donchianHigh(candles: readonly Candle[], lookback: number): Decimal | null {
  if (lookback < 1 || candles.length < lookback + 1) {
    return null;
  }
  const start = candles.length - 1 - lookback;
  const end = candles.length - 1;
  let high = d((candles[start] as Candle).high);
  for (let i = start + 1; i < end; i++) {
    const barHigh = d((candles[i] as Candle).high);
    if (barHigh.gt(high)) {
      high = barHigh;
    }
  }
  return high;
}
