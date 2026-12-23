import fs from 'node:fs';
import path from 'node:path';
import type { Candle } from '@spotdeck/shared';
import Database from 'better-sqlite3';
import { getRepoRoot } from '../config/env.js';
import { chunkMsForInterval } from '../providers/coinbase/coinbase.candles.js';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const FOUR_HOUR_MS = 240 * MINUTE_MS;
export const DAY_MS = 1440 * MINUTE_MS;
export const CANDLE_DB_PATH = path.join(getRepoRoot(), 'data/candles.sqlite');

const MAX_CACHE_AGE_MS = 7 * DAY_MS;
/** Small share of bars may be absent on quiet intervals; more indicates an incomplete fetch. */
const MAX_MISSING_SHARE = 0.05;

export class CandleCacheError extends Error {
  constructor(message: string) {
    super(`${message}. Run \`npm run backtest:fetch\` first.`);
    this.name = 'CandleCacheError';
  }
}

export interface CandleCache {
  saveChunk(pair: string, intervalMin: number, chunkStart: number, candles: Candle[]): void;
  missingChunks(pair: string, intervalMin: number, fromMs: number, toMs: number): number[];
  /** Bars with `fromMs <= start < toMs`, oldest first. */
  read(pair: string, intervalMin: number, fromMs: number, toMs: number): Candle[];
  count(pair: string, intervalMin: number, fromMs: number, toMs: number): number;
  newest(pair: string, intervalMin: number): number | null;
  close(): void;
}

export function openCandleCache(dbPath = CANDLE_DB_PATH, readonly = false): CandleCache {
  if (readonly && !fs.existsSync(dbPath)) {
    throw new CandleCacheError('The candle cache is empty');
  }
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, { readonly });
  db.pragma('busy_timeout = 5000');
  if (!readonly) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS candles_tf (
        pair TEXT NOT NULL,
        interval_min INTEGER NOT NULL,
        start INTEGER NOT NULL,
        open TEXT NOT NULL,
        high TEXT NOT NULL,
        low TEXT NOT NULL,
        close TEXT NOT NULL,
        PRIMARY KEY (pair, interval_min, start)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS fetched_chunks_tf (
        pair TEXT NOT NULL,
        interval_min INTEGER NOT NULL,
        start INTEGER NOT NULL,
        PRIMARY KEY (pair, interval_min, start)
      ) WITHOUT ROWID;
    `);
  }

  const hasTable = (name: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (readonly && !hasTable('candles_tf')) {
    db.close();
    throw new CandleCacheError('The candle cache has no 4h/1d candles yet');
  }

  const range = 'FROM candles_tf WHERE pair = ? AND interval_min = ? AND start >= ? AND start < ?';
  const select = db.prepare(`SELECT start, open, high, low, close ${range} ORDER BY start`);
  const countRows = db.prepare(`SELECT COUNT(*) AS n ${range}`);
  const newestRow = db.prepare(
    'SELECT MAX(start) AS start FROM candles_tf WHERE pair = ? AND interval_min = ?',
  );
  const chunks = db.prepare(
    'SELECT start FROM fetched_chunks_tf WHERE pair = ? AND interval_min = ?',
  );

  return {
    saveChunk(pair, intervalMin, chunkStart, candles) {
      const insert = db.prepare(
        `INSERT OR REPLACE INTO candles_tf (pair, interval_min, start, open, high, low, close)
         VALUES (@pair, @intervalMin, @start, @open, @high, @low, @close)`,
      );
      db.transaction(() => {
        for (const candle of candles) {
          insert.run({ pair, intervalMin, ...candle });
        }
        // An empty reply may be a hiccup, so it is asked for again next time.
        if (candles.length > 0) {
          db.prepare(
            'INSERT OR IGNORE INTO fetched_chunks_tf (pair, interval_min, start) VALUES (?, ?, ?)',
          ).run(pair, intervalMin, chunkStart);
        }
      })();
    },
    missingChunks(pair, intervalMin, fromMs, toMs) {
      const chunkMs = chunkMsForInterval(intervalMin);
      const done = new Set(
        (chunks.all(pair, intervalMin) as Array<{ start: number }>).map((r) => r.start),
      );
      const missing: number[] = [];
      const first = Math.floor(fromMs / chunkMs) * chunkMs;
      const barMs = intervalMin * MINUTE_MS;
      const latestClosedEnd = Math.floor(toMs / barMs) * barMs;
      for (let start = first; start < latestClosedEnd; start += chunkMs) {
        // Only mark fully closed chunks as done so partial tail chunks re-fetch new bars next time.
        if (start + chunkMs <= latestClosedEnd) {
          if (!done.has(start)) {
            missing.push(start);
          }
        } else {
          missing.push(start);
        }
      }
      return missing;
    },
    read: (pair, intervalMin, fromMs, toMs) =>
      select.all(pair, intervalMin, fromMs, toMs) as Candle[],
    count: (pair, intervalMin, fromMs, toMs) =>
      (countRows.get(pair, intervalMin, fromMs, toMs) as { n: number }).n,
    newest: (pair, intervalMin) =>
      (newestRow.get(pair, intervalMin) as { start: number | null }).start,
    close: () => db.close(),
  };
}

export interface BacktestWindow {
  fromMs: number;
  toMs: number;
}

/**
 * The latest `days` that every pair covers for `intervalMin`. It ends at the newest cached bar
 * rather than now, so runs before and after a preset change see identical prices.
 */
export function resolveWindow(
  cache: CandleCache,
  pairs: readonly string[],
  days: number,
  intervalMin: number,
  now = Date.now(),
): BacktestWindow {
  const barMs = intervalMin * MINUTE_MS;
  const ends = pairs.map((pair) => {
    const newest = cache.newest(pair, intervalMin);
    if (newest === null) {
      throw new CandleCacheError(`No cached ${intervalMin}m candles for ${pair}`);
    }
    return newest + barMs;
  });
  const toMs = Math.min(...ends);
  if (now - toMs > MAX_CACHE_AGE_MS) {
    throw new CandleCacheError(
      `Cached ${intervalMin}m candles end at ${new Date(toMs).toISOString()} (stale)`,
    );
  }
  const fromMs = toMs - days * DAY_MS;
  const expected = Math.floor((toMs - fromMs) / barMs);
  for (const pair of pairs) {
    const actual = cache.count(pair, intervalMin, fromMs, toMs);
    const missing = Math.max(0, expected - actual);
    if (expected > 0 && missing / expected > MAX_MISSING_SHARE) {
      throw new CandleCacheError(
        `${pair} is missing ${missing} of ${expected} ${intervalMin}m candles for the last ${days} days`,
      );
    }
  }
  return { fromMs, toMs };
}

export interface FillCacheOptions {
  pair: string;
  intervalMin: number;
  fromMs: number;
  toMs: number;
  fetchChunk: (sinceMs: number, untilMs: number) => Promise<Candle[]>;
  onProgress?: (done: number, total: number) => void;
  concurrency?: number;
}

/** Fetches only what is missing. Each chunk is saved as it arrives, so a stopped run resumes. */
export async function fillCache(cache: CandleCache, options: FillCacheOptions): Promise<number> {
  const { pair, intervalMin, fromMs, toMs, fetchChunk, onProgress, concurrency = 4 } = options;
  const chunkMs = chunkMsForInterval(intervalMin);
  const barMs = intervalMin * MINUTE_MS;
  const latestClosedEnd = Math.floor(toMs / barMs) * barMs;
  const queue = cache.missingChunks(pair, intervalMin, fromMs, toMs);
  const total = queue.length;
  let done = 0;
  let saved = 0;
  const work = async () => {
    for (let start = queue.shift(); start !== undefined; start = queue.shift()) {
      const end = Math.min(start + chunkMs, latestClosedEnd);
      if (end <= start) {
        done += 1;
        onProgress?.(done, total);
        continue;
      }
      const candles = await fetchChunk(start, end);
      // Only mark the chunk permanent in `fetched_chunks_tf` when the whole chunk has closed.
      if (start + chunkMs <= latestClosedEnd) {
        cache.saveChunk(pair, intervalMin, start, candles);
      } else if (candles.length > 0) {
        cache.saveChunk(pair, intervalMin, -1, candles);
      }
      saved += candles.length;
      done += 1;
      onProgress?.(done, total);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));
  return saved;
}
