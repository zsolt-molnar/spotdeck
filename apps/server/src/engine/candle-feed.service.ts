import { type Candle, type CandleTimeframe, pairToSlash, parsePair } from '@spotdeck/shared';
import type { IExchangeProvider } from '../core/exchange.interface.js';
import type { SpotDeckDb } from '../db/sqlite.js';
import { logger } from '../utils/logger.js';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const TIMEFRAME_MINUTES: Record<CandleTimeframe, number> = {
  '4h': 240,
  '1d': 1440,
};

export const TIMEFRAME_MS: Record<CandleTimeframe, number> = {
  '4h': 240 * MINUTE_MS,
  '1d': 1440 * MINUTE_MS,
};

/** Backfill lookback on startup so 50d EMA, 40d Donchian and 14-bar ATR have zero warm-up delay. */
const HYDRATION_LOOKBACK_MS: Record<CandleTimeframe, number> = {
  '4h': 35 * DAY_MS,
  '1d': 95 * DAY_MS,
};

const MAX_WINDOW_BARS: Record<CandleTimeframe, number> = {
  '4h': 300,
  '1d': 450,
};

/** Minimum spacing between retry fetches when a newly closed bar is not yet published by the API. */
const RETRY_COOLDOWN_MS = 30_000;

export interface ClosedCandleEvent {
  pair: string;
  timeframe: CandleTimeframe;
  /** Closed candles sorted oldest-first, ending with the newly closed bar. */
  candles: Candle[];
}

export function latestClosedBarStart(timeframe: CandleTimeframe, now: number): number {
  const barMs = TIMEFRAME_MS[timeframe];
  return Math.floor(now / barMs) * barMs - barMs;
}

export function filterClosedCandles(
  candles: readonly Candle[],
  timeframe: CandleTimeframe,
  now: number,
): Candle[] {
  const barMs = TIMEFRAME_MS[timeframe];
  return candles.filter((c) => c.start + barMs <= now).sort((a, b) => a.start - b.start);
}

/**
 * Fetches and caches `4h` and `1d` closed candles in SQLite (`historical_candles`).
 * Emits `ClosedCandleEvent` strictly once per newly closed candle bar (no intra-bar repainting).
 */
export class CandleFeedService {
  private readonly lastEmittedStart = new Map<string, number>();
  private readonly lastFetchAt = new Map<string, number>();

  constructor(
    private readonly provider: Pick<IExchangeProvider, 'getPublicCandles'>,
    private readonly db: Pick<SpotDeckDb, 'upsertCandles' | 'listCandles' | 'newestCandleStart'>,
  ) {}

  /**
   * Backfills missing historical closed candles into SQLite and returns cached history for seeding.
   * Sets the emission watermark to the newest closed bar so restarts never fire stale signals.
   */
  async hydrate(
    pairs: Iterable<string>,
    timeframes: readonly CandleTimeframe[],
    now = Date.now(),
  ): Promise<ClosedCandleEvent[]> {
    const seeded: ClosedCandleEvent[] = [];
    for (const rawPair of new Set(pairs)) {
      const pair = pairToSlash(rawPair);
      for (const timeframe of timeframes) {
        const key = this.key(pair, timeframe);
        const barMs = TIMEFRAME_MS[timeframe];
        const expectedLatest = latestClosedBarStart(timeframe, now);
        const lookbackSince = expectedLatest - HYDRATION_LOOKBACK_MS[timeframe];
        const existing = this.db.listCandles(pair, timeframe, MAX_WINDOW_BARS[timeframe]);
        const newest = existing.at(-1)?.start ?? null;
        const expectedBars = Math.floor(HYDRATION_LOOKBACK_MS[timeframe] / barMs);

        // Fetch full lookback when cache is sparse, or only the missing tail when already hydrated.
        const needsFullBackfill = existing.length < Math.min(60, expectedBars);
        const needsTail = newest === null || newest < expectedLatest;
        if (needsFullBackfill || needsTail) {
          const sinceMs = needsFullBackfill
            ? lookbackSince
            : Math.max(lookbackSince, (newest as number) + barMs);
          await this.fetchAndPersist(pair, timeframe, sinceMs, now);
        }

        const candles = filterClosedCandles(
          this.db.listCandles(pair, timeframe, MAX_WINDOW_BARS[timeframe]),
          timeframe,
          now,
        );
        const watermark = candles.at(-1)?.start ?? expectedLatest;
        this.lastEmittedStart.set(key, Math.max(this.lastEmittedStart.get(key) ?? -1, watermark));
        seeded.push({ pair, timeframe, candles });
      }
    }
    return seeded;
  }

  /**
   * Polls Revolut X only when a newer closed bar should exist, persisting newly closed bars and
   * returning at most one event per `(pair, timeframe)` per newly closed candle.
   */
  async pollClosedCandles(
    pairs: Iterable<string>,
    timeframes: readonly CandleTimeframe[],
    now = Date.now(),
  ): Promise<ClosedCandleEvent[]> {
    const events: ClosedCandleEvent[] = [];
    for (const rawPair of new Set(pairs)) {
      const pair = pairToSlash(rawPair);
      for (const timeframe of timeframes) {
        const key = this.key(pair, timeframe);
        const expectedLatest = latestClosedBarStart(timeframe, now);
        const lastEmitted = this.lastEmittedStart.get(key);
        if (lastEmitted !== undefined && lastEmitted >= expectedLatest) {
          continue;
        }
        const lastFetch = this.lastFetchAt.get(key);
        if (lastFetch !== undefined && now - lastFetch < RETRY_COOLDOWN_MS) {
          continue;
        }
        this.lastFetchAt.set(key, now);

        const newestStored = this.db.newestCandleStart(pair, timeframe);
        const sinceMs =
          newestStored !== null
            ? Math.max(expectedLatest - HYDRATION_LOOKBACK_MS[timeframe], newestStored)
            : expectedLatest - HYDRATION_LOOKBACK_MS[timeframe];
        await this.fetchAndPersist(pair, timeframe, sinceMs, now);

        const candles = filterClosedCandles(
          this.db.listCandles(pair, timeframe, MAX_WINDOW_BARS[timeframe]),
          timeframe,
          now,
        );
        const newest = candles.at(-1);
        if (!newest) {
          continue;
        }
        if (lastEmitted === undefined || newest.start > lastEmitted) {
          this.lastEmittedStart.set(key, newest.start);
          events.push({ pair, timeframe, candles });
        }
      }
    }
    return events;
  }

  resetWatermarks(): void {
    this.lastEmittedStart.clear();
    this.lastFetchAt.clear();
  }

  private async fetchAndPersist(
    pair: string,
    timeframe: CandleTimeframe,
    sinceMs: number,
    now: number,
  ): Promise<void> {
    try {
      const raw = await this.provider.getPublicCandles(
        parsePair(pair),
        TIMEFRAME_MINUTES[timeframe],
        sinceMs,
        now,
      );
      const closed = filterClosedCandles(raw, timeframe, now);
      if (closed.length > 0) {
        this.db.upsertCandles(pair, timeframe, closed);
      }
    } catch (err) {
      logger.warn({ err, pair, timeframe }, 'Historical candle fetch failed; using cached bars');
    }
  }

  private key(pair: string, timeframe: CandleTimeframe): string {
    return `${pair}|${timeframe}`;
  }
}
