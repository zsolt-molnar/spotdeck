import { parseArgs } from 'node:util';
import { DEFAULT_WATCH_PAIRS, parsePair, tradablePairSchema } from '@spotdeck/shared';
import { z } from 'zod';
import { DAY_MS, fillCache, openCandleCache } from '../src/backtest/candle-cache.js';
import {
  type SupportedBacktestInterval,
  chunkMsForInterval,
  fetchCoinbaseCandles,
} from '../src/providers/coinbase/coinbase.candles.js';

const USAGE =
  'Usage: npm run backtest:fetch -- [--interval=all|1440|240] [--days=730] [--pair=all|SOL/USD]';
/** Five requests per second, half of the public Coinbase limit. */
const REQUEST_SPACING_MS = 200;
/** Extra lookback fetched before the evaluation window so 50d EMA & 40d Donchian warm up cleanly. */
const WARMUP_DAYS = 65;

const flagsSchema = z.object({
  interval: z.enum(['all', '240', '1440']).default('all'),
  days: z.coerce.number().int().min(1).max(1825).default(730),
  pair: z.union([z.literal('all'), tradablePairSchema]).default('all'),
});

function createPacer(spacingMs: number): () => Promise<void> {
  let nextAt = 0;
  return async () => {
    const at = Math.max(Date.now(), nextAt);
    nextAt = at + spacingMs;
    await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
  };
}

try {
  const { values } = parseArgs({
    options: {
      interval: { type: 'string' },
      days: { type: 'string' },
      pair: { type: 'string' },
    },
  });
  const flags = flagsSchema.parse(values);
  const pairs = flags.pair === 'all' ? DEFAULT_WATCH_PAIRS : [flags.pair];
  const intervals: SupportedBacktestInterval[] =
    flags.interval === 'all' ? [1440, 240] : [Number(flags.interval) as SupportedBacktestInterval];
  const now = Date.now();
  const pace = createPacer(REQUEST_SPACING_MS);
  const cache = openCandleCache();
  try {
    for (const intervalMin of intervals) {
      const label = intervalMin === 1440 ? '1d' : '4h';
      const chunkMs = chunkMsForInterval(intervalMin);
      for (const pair of pairs) {
        const symbol = parsePair(pair);
        const saved = await fillCache(cache, {
          pair,
          intervalMin,
          fromMs: now - (flags.days + WARMUP_DAYS) * DAY_MS - chunkMs,
          toMs: now,
          fetchChunk: async (since, until) => {
            await pace();
            return fetchCoinbaseCandles(symbol, since, until, { intervalMin });
          },
          onProgress: (done, total) => {
            if (done % 20 === 0 || done === total) {
              process.stderr.write(`${pair} (${label}): ${done}/${total} requests\n`);
            }
          },
        });
        process.stdout.write(`${pair} (${label}): saved ${saved} candles\n`);
      }
    }
  } finally {
    cache.close();
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
  process.exitCode = 1;
}
