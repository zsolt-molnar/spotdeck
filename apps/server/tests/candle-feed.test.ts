import type { Candle } from '@spotdeck/shared';
import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/sqlite.js';
import {
  CandleFeedService,
  TIMEFRAME_MS,
  filterClosedCandles,
} from '../src/engine/candle-feed.service.js';

const DAY_MS = TIMEFRAME_MS['1d'];
const FOUR_H_MS = TIMEFRAME_MS['4h'];
const T0 = Date.UTC(2026, 0, 1);

function makeBars(startMs: number, count: number, stepMs: number, basePrice = 100): Candle[] {
  return Array.from({ length: count }, (_, i) => ({
    start: startMs + i * stepMs,
    open: String(basePrice + i),
    high: String(basePrice + i + 2),
    low: String(basePrice + i - 1),
    close: String(basePrice + i + 1),
  }));
}

describe('CandleFeedService', () => {
  it('filters out still-forming open bars so signals never repaint intra-bar', () => {
    const now = T0 + 2 * DAY_MS + 60_000; // 1 minute into day 2
    const bars = makeBars(T0, 3, DAY_MS); // day 0 (closed), day 1 (closed), day 2 (still forming!)
    const closed = filterClosedCandles(bars, '1d', now);
    expect(closed.map((b) => b.start)).toEqual([T0, T0 + DAY_MS]);
  });

  it('hydrates 60+ days into SQLite historical_candles and emits strictly once per newly closed bar', async () => {
    const db = openDb(':memory:');
    try {
      const nowDay70 = T0 + 70 * DAY_MS + 10_000; // 10s into day 70 -> days 0..69 closed, day 70 forming
      const initialBars = makeBars(T0, 71, DAY_MS);
      const getPublicCandles = vi.fn(async () => initialBars);
      const feed = new CandleFeedService({ getPublicCandles }, db);

      // Hydrate persists 70 closed bars and excludes the forming day-70 bar.
      const seeded = await feed.hydrate(['BTC/USD'], ['1d'], nowDay70);
      expect(seeded).toHaveLength(1);
      expect(seeded[0]?.candles).toHaveLength(70);
      expect(db.listCandles('BTC/USD', '1d', 200)).toHaveLength(70);
      expect(db.newestCandleStart('BTC/USD', '1d')).toBe(T0 + 69 * DAY_MS);

      // Polling while still inside day 70 makes ZERO network calls and emits nothing.
      getPublicCandles.mockClear();
      expect(await feed.pollClosedCandles(['BTC/USD'], ['1d'], nowDay70 + 3_600_000)).toEqual([]);
      expect(getPublicCandles).not.toHaveBeenCalled();

      // Advance into day 71 -> day 70 is now closed! Emits strictly once.
      const nowDay71 = T0 + 71 * DAY_MS + 5_000;
      const day70Closed: Candle = {
        start: T0 + 70 * DAY_MS,
        open: '170',
        high: '175',
        low: '169',
        close: '174',
      };
      const day71Forming: Candle = {
        start: T0 + 71 * DAY_MS,
        open: '174',
        high: '176',
        low: '173',
        close: '175',
      };
      getPublicCandles.mockResolvedValueOnce([day70Closed, day71Forming]);

      const firstEmit = await feed.pollClosedCandles(['BTC/USD'], ['1d'], nowDay71);
      expect(firstEmit).toHaveLength(1);
      expect(firstEmit[0]?.candles.at(-1)).toEqual(day70Closed);
      expect(db.newestCandleStart('BTC/USD', '1d')).toBe(T0 + 70 * DAY_MS);

      // Second poll inside day 71 emits NOTHING (strictly once per newly closed bar).
      getPublicCandles.mockClear();
      expect(await feed.pollClosedCandles(['BTC/USD'], ['1d'], nowDay71 + 60_000)).toEqual([]);
      expect(getPublicCandles).not.toHaveBeenCalled();

      // Simulated restart with a fresh CandleFeedService on the same SQLite DB:
      // already has 71 closed bars cached -> zero warm-up delay and no stale re-emission!
      const restarted = new CandleFeedService({ getPublicCandles }, db);
      const restored = await restarted.hydrate(['BTC/USD'], ['1d'], nowDay71 + 120_000);
      expect(restored[0]?.candles).toHaveLength(71);
      expect(getPublicCandles).not.toHaveBeenCalled();
      expect(await restarted.pollClosedCandles(['BTC/USD'], ['1d'], nowDay71 + 180_000)).toEqual(
        [],
      );
    } finally {
      db.close();
    }
  });

  it('supports 4h candle caching independently of 1d for the same pair', async () => {
    const db = openDb(':memory:');
    try {
      const now = T0 + 10 * FOUR_H_MS + 1000;
      const bars4h = makeBars(T0, 10, FOUR_H_MS);
      const getPublicCandles = vi.fn(async (_pair, intervalMin: number) =>
        intervalMin === 240 ? bars4h : makeBars(T0, 2, DAY_MS),
      );
      const feed = new CandleFeedService({ getPublicCandles }, db);
      await feed.hydrate(['ETH/USD'], ['1d', '4h'], now);

      expect(db.listCandles('ETH/USD', '4h')).toHaveLength(10);
      expect(db.listCandles('ETH/USD', '1d')).toHaveLength(1); // day 1 is still forming at 40h
    } finally {
      db.close();
    }
  });
});
