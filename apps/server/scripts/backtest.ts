import { fork } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_RUNTIME_CONFIG,
  DEFAULT_WATCH_PAIRS,
  STRATEGY_PRESETS,
  type StrategyPreset,
  decimalString,
  strategyNameSchema,
  tradablePairSchema,
} from '@spotdeck/shared';
import { z } from 'zod';
import { diagnoseBacktestResult } from '../src/backtest/backtest-diagnostics.js';
import {
  IN_SAMPLE_SHARE,
  type PairReplay,
  compareOutOfSample,
  summarizeBacktest,
} from '../src/backtest/backtest-metrics.js';
import { type BacktestReport, renderBacktest } from '../src/backtest/backtest-report.js';
import {
  type BacktestWindow,
  openCandleCache,
  resolveWindow,
} from '../src/backtest/candle-cache.js';
import type { BacktestJob, BacktestReply } from './backtest-worker.js';

const USAGE = `Usage: npm run backtest -- [--strategy=all|daily_trend_breakout|daily_ma_trend|swing_pullback]
  [--preset=all|<preset id>] [--pair=all|SOL/USD] [--interval=auto|1440|240] [--days=730] [--spread-pct=0.05] [--taker-only] [--json]`;

const flagsSchema = z.object({
  strategy: z.union([z.literal('all'), strategyNameSchema]).default('all'),
  preset: z.string().default('all'),
  pair: z.union([z.literal('all'), tradablePairSchema]).default('all'),
  interval: z.enum(['auto', '240', '1440']).default('auto'),
  days: z.coerce.number().int().min(30).max(1825).default(730),
  // Slightly above the 90th percentile the bot recorded on Revolut X for BTC, ETH and SOL.
  'spread-pct': decimalString.default('0.05'),
  'taker-only': z.boolean().default(false),
  json: z.boolean().default(false),
});

function readFlags(): z.infer<typeof flagsSchema> {
  const { values } = parseArgs({
    options: {
      strategy: { type: 'string' },
      preset: { type: 'string' },
      pair: { type: 'string' },
      interval: { type: 'string' },
      days: { type: 'string' },
      'spread-pct': { type: 'string' },
      'taker-only': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const parsed = flagsSchema.safeParse(values);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => `--${i.path.join('.')}: ${i.message}`).join('\n'),
    );
  }
  return parsed.data;
}

function selectPresets(strategy: string, preset: string): StrategyPreset[] {
  const selected = STRATEGY_PRESETS.filter(
    (p) =>
      (strategy === 'all' || p.strategyId === strategy) && (preset === 'all' || p.id === preset),
  );
  if (selected.length === 0) {
    const known = STRATEGY_PRESETS.map((p) => `${p.strategyId}/${p.id}`).join(', ');
    throw new Error(`No preset matches --strategy=${strategy} --preset=${preset}. Known: ${known}`);
  }
  return selected;
}

function intervalForPreset(preset: StrategyPreset, flag: 'auto' | '240' | '1440'): 240 | 1440 {
  if (flag !== 'auto') {
    return Number(flag) as 240 | 1440;
  }
  return preset.strategyId === 'swing_pullback' ? 240 : 1440;
}

function runJob(job: BacktestJob): Promise<PairReplay> {
  return new Promise((resolve, reject) => {
    const label = `${job.presetId} ${job.pair}`;
    const child = fork(fileURLToPath(new URL('./backtest-worker.ts', import.meta.url)), {
      env: { ...process.env, LOG_LEVEL: 'silent' },
      // Worker output goes to stderr so that stdout stays valid JSON.
      stdio: ['ignore', 2, 2, 'ipc'],
    });
    child.once('message', (reply: BacktestReply) => {
      if ('error' in reply) {
        reject(new Error(`${label}: ${reply.error}`));
      } else {
        resolve(reply.replay);
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`${label}: worker exited early (${code})`)));
    child.send(job);
  });
}

async function runAll(jobs: BacktestJob[]): Promise<PairReplay[]> {
  const results: PairReplay[] = [];
  let next = 0;
  let done = 0;
  const work = async () => {
    for (let i = next++; i < jobs.length; i = next++) {
      const job = jobs[i] as BacktestJob;
      results[i] = await runJob(job);
      done += 1;
      process.stderr.write(`[${done}/${jobs.length}] ${job.presetId} ${job.pair}\n`);
    }
  };
  const workers = Math.min(jobs.length, Math.max(1, availableParallelism() - 2));
  await Promise.all(Array.from({ length: workers }, work));
  return results;
}

try {
  const flags = readFlags();
  const presets = selectPresets(flags.strategy, flags.preset);
  const pairs: readonly string[] = flags.pair === 'all' ? DEFAULT_WATCH_PAIRS : [flags.pair];
  const neededIntervals = new Set<240 | 1440>();
  for (const preset of presets) {
    const interval = intervalForPreset(preset, flags.interval);
    neededIntervals.add(interval);
    if (preset.strategyId === 'swing_pullback') {
      neededIntervals.add(1440);
    }
  }

  const cache = openCandleCache(undefined, true);
  const windows = new Map<240 | 1440, BacktestWindow>();
  try {
    for (const intervalMin of neededIntervals) {
      windows.set(intervalMin, resolveWindow(cache, pairs, flags.days, intervalMin));
    }
  } finally {
    cache.close();
  }

  // Align report window to the common end timestamp across required intervals.
  const toMs = Math.min(...[...windows.values()].map((w) => w.toMs));
  const fromMs = Math.max(...[...windows.values()].map((w) => w.fromMs));
  const window = { fromMs, toMs };

  const takerOnly = flags['taker-only'];
  const spreadPct = flags['spread-pct'];
  const replays = await runAll(
    presets.flatMap((preset) => {
      const intervalMin = intervalForPreset(preset, flags.interval);
      return pairs.map((pair) => ({
        presetId: preset.id,
        pair,
        intervalMin,
        ...window,
        spreadPct,
        takerOnly,
      }));
    }),
  );
  const report: BacktestReport = {
    window: {
      from: new Date(window.fromMs).toISOString(),
      to: new Date(window.toMs).toISOString(),
      days: flags.days,
      inSampleShare: IN_SAMPLE_SHARE,
    },
    assumptions: {
      priceSource:
        'Coinbase 1d (native) and 4h (aggregated from 1h) candles as proxy for Revolut X',
      executionModel:
        'signals evaluated on closed candles, filled at next bar open (zero lookahead)',
      intrabarStops: 'conservative order: bar low checked before bar high',
      makerFills: 'optimistic: fills at 0% if next bar reaches limit price; ignores queue position',
      pairs: 'replayed separately, so maxOpenPositions and maxDailyLossQuote apply per pair',
      percentages: 'relative to deployed capital: order size times number of pairs',
      interval: flags.interval,
      spreadPct,
      orderQuoteSize: DEFAULT_RUNTIME_CONFIG.maxOrderQuoteSize,
      takerOnly,
    },
    data: replays.slice(0, pairs.length).map(({ pair, candleCount, gapCount, missingMinutes }) => ({
      pair,
      candleCount,
      gapCount,
      missingMinutes,
    })),
    results: presets
      .map((preset, i) =>
        summarizeBacktest(replays.slice(i * pairs.length, (i + 1) * pairs.length), {
          strategyId: preset.strategyId,
          presetId: preset.id,
          takerOnly,
          orderQuoteSize: DEFAULT_RUNTIME_CONFIG.maxOrderQuoteSize,
          ...window,
        }),
      )
      .sort(compareOutOfSample)
      .map((result) => ({ ...result, flags: diagnoseBacktestResult(result) })),
  };
  if (flags.json) {
    // The summary goes to stderr so that stdout stays valid JSON.
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(renderBacktest(report));
  } else {
    process.stdout.write(renderBacktest(report));
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
  process.exitCode = 1;
}
