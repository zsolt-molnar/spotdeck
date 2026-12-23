import { STRATEGY_PRESETS } from '@spotdeck/shared';
import { presetConfig, replayPair } from '../src/backtest/backtest-engine.js';
import type { PairReplay } from '../src/backtest/backtest-metrics.js';
import { DAY_MS, openCandleCache } from '../src/backtest/candle-cache.js';

const WARMUP_DAYS = 65;

/** Sent by `backtest.ts`, which starts one process per preset and pair. */
export interface BacktestJob {
  presetId: string;
  pair: string;
  intervalMin: 240 | 1440;
  fromMs: number;
  toMs: number;
  spreadPct: string;
  takerOnly: boolean;
}

export type BacktestReply = { replay: PairReplay } | { error: string };

async function run(job: BacktestJob): Promise<PairReplay> {
  const preset = STRATEGY_PRESETS.find((p) => p.id === job.presetId);
  if (!preset) {
    throw new Error(`Unknown preset: ${job.presetId}`);
  }
  const cache = openCandleCache(undefined, true);
  try {
    const warmupFromMs = job.fromMs - WARMUP_DAYS * DAY_MS;
    const primary = cache.read(job.pair, job.intervalMin, warmupFromMs, job.toMs);
    const dailyCandles =
      preset.strategyId === 'swing_pullback' && job.intervalMin === 240
        ? cache.read(job.pair, 1440, warmupFromMs, job.toMs)
        : undefined;
    return await replayPair(primary, {
      pair: job.pair,
      config: presetConfig(preset, job.pair, job.takerOnly),
      spreadPct: job.spreadPct,
      intervalMin: job.intervalMin,
      dailyCandles,
      evalFromMs: job.fromMs,
    });
  } finally {
    cache.close();
  }
}

process.once('message', (job: BacktestJob) => {
  run(job)
    .then((replay): BacktestReply => ({ replay }))
    .catch(
      (err: unknown): BacktestReply => ({
        error: err instanceof Error ? err.message : String(err),
      }),
    )
    .then((reply) => process.send?.(reply, () => process.disconnect()));
});
