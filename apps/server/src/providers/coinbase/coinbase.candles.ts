import { type Candle, type SymbolPair, pairToDash } from '@spotdeck/shared';
import { z } from 'zod';
import { ExchangeError } from '../../core/exchange.error.js';
import { Decimal, d, dStr } from '../../utils/decimal.js';

const BASE_URL = 'https://api.exchange.coinbase.com';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 5;
const RETRY_BASE_MS = 1_000;
const MINUTE_MS = 60_000;
/** Coinbase returns at most 300 bars per request. */
export const MAX_BARS_PER_REQUEST = 300;

export type SupportedBacktestInterval = 1 | 60 | 240 | 1440;

const price = z
  .number()
  .positive()
  .transform((v) => dStr(v));

/** `[time in seconds, low, high, open, close, volume]` */
const rowSchema = z
  .tuple([z.number().int().positive(), price, price, price, price, z.number()])
  .transform(
    ([time, low, high, open, close]): Candle => ({ start: time * 1000, open, high, low, close }),
  )
  .refine(
    (c) => [c.open, c.close].every((p) => d(p).gte(c.low) && d(p).lte(c.high)),
    'open and close must be between low and high',
  );

export interface CoinbaseOptions {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  /** Target candle interval in minutes (`1`, `60`, `240`, or `1440`). Default `1440`. */
  intervalMin?: SupportedBacktestInterval;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Chunk span aligned to Coinbase's 300-bar request cap (4h aggregates 4x 1h bars). */
export function chunkMsForInterval(intervalMin: number): number {
  const sourceIntervalMin = intervalMin === 240 ? 60 : intervalMin;
  return MAX_BARS_PER_REQUEST * sourceIntervalMin * MINUTE_MS;
}

/** Deterministically aggregates finer bars into UTC-aligned `targetBarMs` OHLC bars. */
export function aggregateCandles(candles: readonly Candle[], targetBarMs: number): Candle[] {
  const sorted = [...candles].sort((a, b) => a.start - b.start);
  const buckets = new Map<number, Candle[]>();
  for (const bar of sorted) {
    const bucketStart = Math.floor(bar.start / targetBarMs) * targetBarMs;
    const list = buckets.get(bucketStart);
    if (list) {
      list.push(bar);
    } else {
      buckets.set(bucketStart, [bar]);
    }
  }
  const out: Candle[] = [];
  for (const [start, group] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    const first = group[0] as Candle;
    const last = group.at(-1) as Candle;
    out.push({
      start,
      open: first.open,
      high: dStr(Decimal.max(...group.map((c) => c.high))),
      low: dStr(Decimal.min(...group.map((c) => c.low))),
      close: last.close,
    });
  }
  return out;
}

async function requestJson(url: string, options: CoinbaseOptions): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleepImpl ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    let failure: ExchangeError;
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'spotdeck-backtest' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.ok) {
        return await res.json();
      }
      failure = new ExchangeError(`Coinbase ${res.status}: ${(await res.text()).slice(0, 200)}`, {
        code: 'COINBASE_PUBLIC',
        status: res.status,
        retryable: res.status === 429 || res.status >= 500,
      });
    } catch (err) {
      failure = new ExchangeError(
        `Coinbase request failed: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'COINBASE_NETWORK', retryable: true },
      );
    }
    if (!failure.retryable || attempt >= MAX_RETRIES) {
      throw failure;
    }
    await sleep(RETRY_BASE_MS * 2 ** attempt);
  }
}

/**
 * Public Coinbase OHLC bars with `sinceMs <= start < untilMs`, oldest first.
 * `intervalMin = 240` (4h) is fetched as native `60m` bars and aggregated into UTC-aligned 4h bars.
 */
export async function fetchCoinbaseCandles(
  pair: SymbolPair,
  sinceMs: number,
  untilMs: number,
  options: CoinbaseOptions = {},
): Promise<Candle[]> {
  const targetInterval = options.intervalMin ?? 1440;
  const sourceInterval = targetInterval === 240 ? 60 : targetInterval;
  const sourceBarMs = sourceInterval * MINUTE_MS;

  if (untilMs - sinceMs > MAX_BARS_PER_REQUEST * sourceBarMs) {
    throw new Error(`At most ${MAX_BARS_PER_REQUEST} source bars can be requested at once`);
  }

  const query = new URLSearchParams({
    granularity: String(sourceInterval * 60),
    start: new Date(sinceMs).toISOString(),
    // `end` is inclusive on Coinbase Exchange.
    end: new Date(untilMs - sourceBarMs).toISOString(),
  });
  const url = `${BASE_URL}/products/${encodeURIComponent(pairToDash(pair))}/candles?${query}`;
  const parsed = z.array(rowSchema).safeParse(await requestJson(url, options));
  if (!parsed.success) {
    throw new ExchangeError(`Unexpected Coinbase candles: ${parsed.error.issues[0]?.message}`, {
      code: 'COINBASE_SCHEMA',
    });
  }
  const filtered = parsed.data
    .filter((c) => c.start >= sinceMs && c.start < untilMs)
    .sort((a, b) => a.start - b.start);

  if (targetInterval === 240) {
    return aggregateCandles(filtered, 240 * MINUTE_MS).filter(
      (c) => c.start >= sinceMs && c.start < untilMs,
    );
  }
  return filtered;
}
