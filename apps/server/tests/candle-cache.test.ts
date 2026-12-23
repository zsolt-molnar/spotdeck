import type { Candle } from '@spotdeck/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  DAY_MS,
  MINUTE_MS,
  fillCache,
  openCandleCache,
  resolveWindow,
} from '../src/backtest/candle-cache.js';
import {
  aggregateCandles,
  chunkMsForInterval,
  fetchCoinbaseCandles,
} from '../src/providers/coinbase/coinbase.candles.js';

const BTC = { base: 'BTC', quote: 'USD' };
const DAY_CHUNK_MS = chunkMsForInterval(1440);
const FOUR_H_MS = 240 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
/** On the 1d chunk grid. */
const T0 = Math.ceil(Date.UTC(2024, 0, 1) / DAY_CHUNK_MS) * DAY_CHUNK_MS;

function flat(sinceMs: number, untilMs: number, intervalMin: number): Candle[] {
  const stepMs = intervalMin * MINUTE_MS;
  const candles: Candle[] = [];
  for (let start = sinceMs; start < untilMs; start += stepMs) {
    candles.push({ start, open: '1', high: '1', low: '1', close: '1' });
  }
  return candles;
}

describe('fetchCoinbaseCandles', () => {
  const load = (replies: Response[], intervalMin: 1 | 60 | 240 | 1440 = 1) => {
    const stepMs = intervalMin * MINUTE_MS;
    const fetchImpl = vi.fn<typeof fetch>(async () => replies.shift() as Response);
    const sleepImpl = vi.fn(async () => undefined);
    const candles = fetchCoinbaseCandles(BTC, T0, T0 + 5 * stepMs, {
      intervalMin,
      fetchImpl,
      sleepImpl,
    });
    return { candles, fetchImpl, sleepImpl };
  };
  const s = T0 / 1000;

  it('maps columns to string prices, oldest first, inside the range', async () => {
    const { candles, fetchImpl } = load([
      Response.json([
        [s + 300, 1, 1, 1, 1, 1],
        [s + 60, 59259.08, 59368.24, 59342.01, 59287.49, 5.5],
        [s, 0.1, 0.4, 0.2, 0.3, 1],
      ]),
    ]);
    expect(await candles).toEqual([
      { start: T0, open: '0.2', high: '0.4', low: '0.1', close: '0.3' },
      {
        start: T0 + MINUTE_MS,
        open: '59342.01',
        high: '59368.24',
        low: '59259.08',
        close: '59287.49',
      },
    ]);
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.pathname).toBe('/products/BTC-USD/candles');
    expect(url.searchParams.get('granularity')).toBe('60');
    expect(url.searchParams.get('end')).toBe(new Date(T0 + 4 * MINUTE_MS).toISOString());
  });

  it('aggregates 1h Coinbase candles deterministically into UTC-aligned 4h bars', async () => {
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const hourly: Candle[] = [
      { start: baseMs + 0 * HOUR_MS, open: '100', high: '105', low: '98', close: '102' },
      { start: baseMs + 1 * HOUR_MS, open: '102', high: '109', low: '101', close: '106' },
      { start: baseMs + 2 * HOUR_MS, open: '106', high: '107', low: '97', close: '99' },
      { start: baseMs + 3 * HOUR_MS, open: '99', high: '104', low: '99', close: '103' },
    ];
    expect(aggregateCandles(hourly, FOUR_H_MS)).toEqual([
      { start: baseMs, open: '100', high: '109', low: '97', close: '103' },
    ]);

    const s0 = baseMs / 1000;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json([
        [s0 + 3 * 3600, 99, 104, 99, 103, 1],
        [s0 + 2 * 3600, 97, 107, 106, 99, 1],
        [s0 + 1 * 3600, 101, 109, 102, 106, 1],
        [s0 + 0 * 3600, 98, 105, 100, 102, 1],
      ]),
    );
    const bars4h = await fetchCoinbaseCandles(BTC, baseMs, baseMs + FOUR_H_MS, {
      intervalMin: 240,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    expect(bars4h).toEqual([{ start: baseMs, open: '100', high: '109', low: '97', close: '103' }]);
    const url = new URL(String(fetchImpl.mock.calls[0]?.[0]));
    expect(url.searchParams.get('granularity')).toBe('3600');
  });

  it('retries rate limits and server errors', async () => {
    const { candles, sleepImpl } = load([
      new Response('slow down', { status: 429 }),
      new Response('oops', { status: 503 }),
      Response.json([]),
    ]);
    expect(await candles).toEqual([]);
    expect(sleepImpl.mock.calls).toEqual([[1000], [2000]]);
  });

  it('does not retry a bad request', async () => {
    const { candles, sleepImpl } = load([new Response('no such product', { status: 404 })]);
    await expect(candles).rejects.toThrow('Coinbase 404');
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['a zero price', [[s, 0, 1, 1, 1, 1]]],
    ['a close above the high', [[s, 1, 2, 1, 3, 1]]],
    ['an error object', { message: 'maintenance' }],
  ])('refuses %s', async (_name, body) => {
    await expect(load([Response.json(body)]).candles).rejects.toThrow('Unexpected Coinbase');
  });
});

describe('fillCache', () => {
  it('pages through whole chunks keyed by intervalMin and fetches nothing twice', async () => {
    const cache = openCandleCache(':memory:');
    const fetchChunk = vi.fn(async (since: number, until: number) => flat(since, until, 1440));
    const options = {
      pair: 'BTC/USD',
      intervalMin: 1440,
      fromMs: T0,
      toMs: T0 + 2 * DAY_CHUNK_MS,
      fetchChunk,
    };
    expect(await fillCache(cache, options)).toBe(600);
    expect(fetchChunk.mock.calls.map(([since]) => since)).toEqual([T0, T0 + DAY_CHUNK_MS]);
    expect(await fillCache(cache, { ...options, toMs: T0 + 3 * DAY_CHUNK_MS })).toBe(300);
    expect(fetchChunk).toHaveBeenCalledTimes(3);
  });

  it('resumes after a failure and asks again for empty chunks', async () => {
    const cache = openCandleCache(':memory:');
    const options = {
      pair: 'BTC/USD',
      intervalMin: 1440,
      fromMs: T0,
      toMs: T0 + 3 * DAY_CHUNK_MS,
      concurrency: 1,
    };
    const failing = async (since: number, until: number) => {
      if (since === T0 + 2 * DAY_CHUNK_MS) {
        throw new Error('offline');
      }
      return since === T0 ? flat(since, until, 1440) : [];
    };
    await expect(fillCache(cache, { ...options, fetchChunk: failing })).rejects.toThrow('offline');
    expect(cache.missingChunks('BTC/USD', 1440, options.fromMs, options.toMs)).toEqual([
      T0 + DAY_CHUNK_MS,
      T0 + 2 * DAY_CHUNK_MS,
    ]);
  });
});

describe('resolveWindow', () => {
  const end = T0 + 20 * DAY_MS;
  const filled = () => {
    const cache = openCandleCache(':memory:');
    cache.saveChunk('BTC/USD', 1440, T0, flat(T0, end, 1440));
    return cache;
  };

  it('ends at the newest bar, not at the current time', () => {
    const cache = filled();
    const expected = { fromMs: end - 7 * DAY_MS, toMs: end };
    expect(resolveWindow(cache, ['BTC/USD'], 7, 1440, end + 1000)).toEqual(expected);
    expect(resolveWindow(cache, ['BTC/USD'], 7, 1440, end + DAY_MS)).toEqual(expected);
  });

  it.each([
    ['a pair without candles', ['ETH/USD'], 7, 0, 'No cached'],
    ['stale candles', ['BTC/USD'], 7, 8 * DAY_MS, 'stale'],
    ['too little history', ['BTC/USD'], 30, 0, 'is missing'],
  ])('refuses %s and names the fetch command', (_name, pairs, days, age, message) => {
    const attempt = () => resolveWindow(filled(), pairs, days, 1440, end + age);
    expect(attempt).toThrow(message);
    expect(attempt).toThrow('npm run backtest:fetch');
  });

  it('refuses a missing cache file', () => {
    expect(() => openCandleCache('/nonexistent/candles.sqlite', true)).toThrow('backtest:fetch');
  });
});
