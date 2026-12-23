import { type Candle, STRATEGY_PRESETS, type StrategyPreset } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { presetConfig, replayPair } from '../src/backtest/backtest-engine.js';
import {
  type PairReplay,
  type ReplayTrade,
  compareOutOfSample,
  summarizeBacktest,
} from '../src/backtest/backtest-metrics.js';
import { DAY_MS } from '../src/backtest/candle-cache.js';
import { d, dStr } from '../src/utils/decimal.js';

const PAIR = 'BTC/USD';
const T0 = Date.UTC(2025, 0, 1);
const standardBreakout = STRATEGY_PRESETS.find((p) => p.id === 'standard_20d') as StrategyPreset;
const breakoutPreset: StrategyPreset =
  standardBreakout.strategyId === 'daily_trend_breakout'
    ? {
        ...standardBreakout,
        strategyParams: {
          ...standardBreakout.strategyParams,
          breakoutDays: 10,
          atrExitMultiple: '2.5',
        },
      }
    : standardBreakout;

/** Builds daily candles spaced by 1d from [open, high, low, close] tuples. */
function dailyBars(
  specs: Array<[open: number, high: number, low: number, close: number]>,
  start = T0,
): Candle[] {
  return specs.map(([open, high, low, close], i) => ({
    start: start + i * DAY_MS,
    open: String(open),
    high: String(high),
    low: String(low),
    close: String(close),
  }));
}

/** 15 flat warmup bars around 100 (high 102, low 98 -> ATR(14) = 4, Donchian 10d high = 102). */
const WARMUP: Array<[number, number, number, number]> = Array.from({ length: 15 }, () => [
  100, 102, 98, 100,
]);

/** Breakout bar closing at 106 -> signals BUY at close; next bar opens at 106, dips to 105 (fills maker BUY). */
const WIN_SEQUENCE: Array<[number, number, number, number]> = [
  ...WARMUP,
  [100, 107, 100, 106], // day 15: breakout buy signal -> executes at day 16 open (106)
  [106, 120, 105, 118], // day 16: maker BUY fills at 106; closes at 118
  [118, 132, 117, 130], // day 17: new highestClose = 130
  [130, 130, 106, 108], // day 18: close 108 < 130 - 2.5*ATR -> atr_trailing_exit signal
  [108, 112, 107, 110], // day 19: maker SELL fills at 108 (high 112 >= 108) -> profit!
];

/** Breakout buy fills at 106, then market sells on hard stop or trailing loss. */
const LOSS_SEQUENCE: Array<[number, number, number, number]> = [
  ...WARMUP,
  [100, 107, 100, 106], // day 15: buy signal
  [106, 107, 105, 106], // day 16: maker BUY fills at 106
  [106, 106, 80, 82], // day 17: close 82 < 106 - 2.5*ATR -> atr_trailing_exit
  [82, 82, 75, 76], // day 18: bar never rises back above maker sell limit -> falls back to market sell!
];

const run = (candles: Candle[], takerOnly = false) =>
  replayPair(candles, {
    pair: PAIR,
    intervalMin: 1440,
    config: presetConfig(breakoutPreset, PAIR, takerOnly),
    spreadPct: '0.05',
  });

describe('replayPair (candle-driven next-bar-open)', () => {
  it('enters on next-bar open as maker and books an ATR trailing profit', async () => {
    const replay = await run(dailyBars(WIN_SEQUENCE));
    expect(replay.trades).toHaveLength(1);
    const [trade] = replay.trades as [ReplayTrade];
    expect(trade.reason).toBe('atr_trailing_exit');
    expect(trade.fills).toBe(2);
    expect(trade.makerFills).toBe(2);
    expect(trade.fees).toBe('0');
    expect(d(trade.net).gt(0)).toBe(true);
    // Entered at day 16 open, exited at day 19 open.
    expect(trade.openedAt).toBe(T0 + 16 * DAY_MS);
    expect(trade.closedAt).toBe(T0 + 19 * DAY_MS);
    expect(replay.openPositionPnlQuote).toBeNull();
  });

  it('falls back to a taker market sell when next-bar open never rebounds to maker ask', async () => {
    const { trades } = await run(dailyBars(LOSS_SEQUENCE));
    expect(trades).toHaveLength(1);
    const [trade] = trades as [ReplayTrade];
    expect(trade).toMatchObject({ reason: 'atr_trailing_exit', fills: 2, makerFills: 1 });
    expect(d(trade.fees).gt(0)).toBe(true);
    expect(d(trade.gross).minus(trade.fees).minus(trade.net).abs().lt('0.00000001')).toBe(true);
  });

  it('pays taker fees on both legs in a taker-only run', async () => {
    const { trades } = await run(dailyBars(WIN_SEQUENCE), true);
    expect(trades[0]).toMatchObject({ fills: 2, makerFills: 0 });
    expect(d(trades[0]?.fees ?? '0').gt('0.17')).toBe(true);
  });

  it('cancels an unfilled maker entry when next bar gaps straight up without dipping to limit', async () => {
    const gapUp: Array<[number, number, number, number]> = [
      ...WARMUP,
      [100, 107, 100, 106], // buy signal at close
      [106, 120, 107, 118], // low 107 > open 106 -> maker buy never reached -> cancelled
    ];
    const replay = await run(dailyBars(gapUp));
    expect(replay.trades).toEqual([]);
    expect(replay.makerEntries).toEqual([
      {
        at: T0 + 16 * DAY_MS + (breakoutPreset.strategyParams.makerEntryTimeoutSec + 1) * 1_000,
        filled: false,
      },
    ]);
  });

  it('gives deterministic output and has zero lookahead', async () => {
    const shared = WIN_SEQUENCE;
    const cut = T0 + shared.length * DAY_MS;
    const up = await run(dailyBars([...shared, [110, 150, 110, 145], [145, 180, 140, 175]]));
    const down = await run(dailyBars([...shared, [110, 110, 60, 65], [65, 65, 40, 45]]));
    const settled = (r: PairReplay) => ({
      trades: r.trades.filter((t) => t.closedAt < cut),
      curve: r.curve.filter((p) => p.at < cut),
    });
    expect(settled(up).trades).toHaveLength(1);
    expect(settled(up)).toEqual(settled(down));
    expect(await run(dailyBars(shared))).toEqual(await run(dailyBars(shared)));
  });

  it('counts missing bars instead of filling them', async () => {
    const candles = dailyBars(WARMUP).filter((_, i) => i < 5 || i > 7);
    expect(await run(candles)).toMatchObject({
      candleCount: 12,
      gapCount: 1,
      missingMinutes: 3 * 1440,
    });
  });

  it('reports an open position without booking it', async () => {
    const openOnly: Array<[number, number, number, number]> = [
      ...WARMUP,
      [100, 107, 100, 106],
      [106, 107, 104, 104], // fills at 106, closes at 104 (unrealized loss)
    ];
    const replay = await run(dailyBars(openOnly));
    expect(replay.trades).toEqual([]);
    expect(d(replay.openPositionPnlQuote ?? '0').lt(0)).toBe(true);
    expect(d(replay.curve.at(-1)?.equity ?? '0').lt(0)).toBe(true);
  });

  it('rejects unsorted candles', async () => {
    await expect(run(dailyBars(WARMUP).reverse())).rejects.toThrow('not sorted');
  });

  it('fills swing_pullback target_take_profit near target as maker and aligns time_stop to bar open', async () => {
    const HOUR_MS = 3_600_000;
    const BAR_4H = 4 * HOUR_MS;
    const swingPreset = STRATEGY_PRESETS.find((p) => p.id === 'deep_swing_4h') as StrategyPreset;
    // 55 rising daily bars so 1d close > EMA(50) arms swing_pullback.
    const daily = Array.from({ length: 55 }, (_, i) => {
      const p = 100 + i;
      return {
        start: T0 + i * DAY_MS,
        open: String(p),
        high: String(p + 2),
        low: String(p - 1),
        close: String(p + 1),
      };
    });
    const baseStart = T0 + 55 * DAY_MS;
    // 16 flat 4h bars around 155 (ATR(14) = 2, swingHigh = 156), then a 2.8x ATR pullback to 150 + bullish reversal.
    const warmup4h: Candle[] = Array.from({ length: 16 }, (_, i) => ({
      start: baseStart + i * BAR_4H,
      open: '155',
      high: '156',
      low: '154',
      close: '155',
    }));
    const pullbackAndSignal: Candle[] = [
      { start: baseStart + 16 * BAR_4H, open: '155', high: '155', low: '148', close: '149' },
      { start: baseStart + 17 * BAR_4H, open: '149', high: '154', low: '148', close: '153' },
    ];
    // Next bar (idx 18): maker BUY fills at open=153 (low=152), then bar idx 19 spikes well past target (~161) to 180 and closes at 154.
    const tpCandles: Candle[] = [
      ...warmup4h,
      ...pullbackAndSignal,
      { start: baseStart + 18 * BAR_4H, open: '153', high: '155', low: '152', close: '154' },
      { start: baseStart + 19 * BAR_4H, open: '154', high: '180', low: '153', close: '154' },
    ];
    const makerTp = await replayPair(tpCandles, {
      pair: PAIR,
      intervalMin: 240,
      dailyCandles: daily,
      config: presetConfig(swingPreset, PAIR, false),
      spreadPct: '0.05',
      evalFromMs: baseStart + 16 * BAR_4H,
    });
    const takerTp = await replayPair(tpCandles, {
      pair: PAIR,
      intervalMin: 240,
      dailyCandles: daily,
      config: presetConfig(swingPreset, PAIR, true),
      spreadPct: '0.05',
      evalFromMs: baseStart + 16 * BAR_4H,
    });
    expect(makerTp.trades).toHaveLength(1);
    expect(takerTp.trades).toHaveLength(1);
    // Maker TP must fill as 0%-fee maker near target (not dump at candle.close=154).
    expect(makerTp.trades[0]).toMatchObject({
      reason: 'target_take_profit',
      fills: 2,
      makerFills: 2,
      fees: '0',
    });
    expect(d(makerTp.trades[0]?.net ?? '0').gt('4')).toBe(true);
    // Taker TP must fill near target (not inflated to candle.high=180, which would be ~+17%).
    expect(d(takerTp.trades[0]?.net ?? '0').lt('8')).toBe(true);
    expect(d(makerTp.trades[0]?.net ?? '0').gt(takerTp.trades[0]?.net ?? '0')).toBe(true);

    // Flat 18 bars (72h) after entry, followed by a bar with open=154 and low=151: time_stop must exit at bar open (154), not low (151).
    const flatHold: Candle[] = Array.from({ length: 18 }, (_, i) => ({
      start: baseStart + (18 + i) * BAR_4H,
      open: '153',
      high: '155',
      low: '152',
      close: '154',
    }));
    const exitBar: Candle = {
      start: baseStart + 36 * BAR_4H,
      open: '154',
      high: '155',
      low: '151',
      close: '154',
    };
    const makerTs = await replayPair([...warmup4h, ...pullbackAndSignal, ...flatHold, exitBar], {
      pair: PAIR,
      intervalMin: 240,
      dailyCandles: daily,
      config: presetConfig(swingPreset, PAIR, false),
      spreadPct: '0.05',
      evalFromMs: baseStart + 16 * BAR_4H,
    });
    expect(makerTs.trades).toHaveLength(1);
    expect(makerTs.trades[0]?.reason).toBe('time_stop');
    expect(makerTs.trades[0]?.closedAt).toBe(exitBar.start);
    expect(d(makerTs.trades[0]?.net ?? '0').gt(0)).toBe(true);
  });
});

describe('summarizeBacktest', () => {
  const trade = (day: number, net: string, reason = 'atr_trailing_exit'): ReplayTrade => ({
    pair: PAIR,
    openedAt: T0 + day * DAY_MS - DAY_MS,
    closedAt: T0 + day * DAY_MS,
    reason,
    gross: dStr(d(net).plus('0.1')),
    fees: '0.1',
    net,
    fills: 2,
    makerFills: 1,
  });
  const replay = (patch: Partial<PairReplay> = {}): PairReplay => ({
    pair: PAIR,
    candleCount: 0,
    gapCount: 0,
    missingMinutes: 0,
    curve: [],
    trades: [],
    makerEntries: [],
    openPositionPnlQuote: null,
    ...patch,
  });
  const summarize = (replays: PairReplay[]) =>
    summarizeBacktest(replays, {
      strategyId: 'daily_trend_breakout',
      presetId: 'standard_20d',
      takerOnly: false,
      orderQuoteSize: '100',
      fromMs: T0,
      toMs: T0 + 10 * DAY_MS,
    });

  it('splits 70/30 by close time, with the boundary out-of-sample', () => {
    const r = summarize([replay({ trades: [trade(6.9, '3'), trade(7, '-1'), trade(10, '-1')] })]);
    expect(r.inSample.closedTrades).toBe(1);
    expect(r.outOfSample.closedTrades).toBe(2);
    expect(r.overall).toMatchObject({
      closedTrades: 3,
      netPnlQuote: '1',
      netPnlPct: '1',
      profitFactor: '1.5',
      makerFillRatioPct: '50',
    });
  });

  it('uses null for metrics that cannot be measured', () => {
    const r = summarize([replay({ trades: [trade(1, '2')] })]);
    expect(r.overall.profitFactor).toBeNull();
    expect(r.outOfSample).toMatchObject({
      closedTrades: 0,
      profitFactor: null,
      expectancyQuote: null,
      stopLossExitRatePct: null,
      buyAndHoldPct: null,
    });
  });

  it('measures drawdown and buy-and-hold across pairs on deployed capital', () => {
    const point = (day: number, mid: string, equity: string) => ({
      at: T0 + day * DAY_MS,
      mid,
      equity,
    });
    const r = summarize([
      replay({ curve: [point(0, '100', '0'), point(1, '110', '10'), point(2, '90', '-10')] }),
      replay({ pair: 'ETH/USD', curve: [point(0, '50', '0'), point(2, '60', '4')] }),
    ]);
    expect(r.deployedCapitalQuote).toBe('200');
    expect(r.overall).toMatchObject({
      maxDrawdownQuote: '16',
      maxDrawdownPct: '7.61904762',
      buyAndHoldPct: '5',
      buyAndHoldMaxDrawdownPct: '0',
    });
    expect(Object.keys(r.byPair)).toEqual([PAIR, 'ETH/USD']);
  });

  it('measures buy-and-hold and strategy drawdown relative to peak equity (never > 100% for spot)', () => {
    const point = (day: number, mid: string, equity: string) => ({
      at: T0 + day * DAY_MS,
      mid,
      equity,
    });
    // Spot asset doubles (100 -> 200) then drops 60% from peak (200 -> 80): true peak-to-trough DD is 60%, not 120%.
    const r = summarize([
      replay({ curve: [point(0, '100', '0'), point(1, '200', '100'), point(2, '80', '-20')] }),
    ]);
    expect(r.overall.buyAndHoldMaxDrawdownPct).toBe('60');
    expect(r.overall.maxDrawdownQuote).toBe('120');
    expect(r.overall.maxDrawdownPct).toBe('60');
  });

  it('ranks by out-of-sample results only', () => {
    const inSampleStar = summarize([replay({ trades: [trade(1, '50'), trade(8, '-1')] })]);
    const steady = summarize([replay({ trades: [trade(8, '2'), trade(9, '-1')] })]);
    const idle = summarize([replay({ trades: [trade(1, '5')] })]);
    expect([idle, inSampleStar, steady].sort(compareOutOfSample)).toEqual([
      steady,
      inSampleStar,
      idle,
    ]);
  });
});
