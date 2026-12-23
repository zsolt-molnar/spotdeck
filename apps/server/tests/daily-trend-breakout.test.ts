import {
  type Candle,
  DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  DEFAULT_RUNTIME_CONFIG,
  type RuntimeConfig,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { DailyTrendBreakoutStrategy } from '../src/strategies/daily-trend-breakout.strategy.js';
import { atr, donchianHigh } from '../src/strategies/indicators.js';
import { d } from '../src/utils/decimal.js';
import { ticker } from './helpers/harness.js';

const PAIR = 'BTC/USD';
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

function dailyBars(
  specs: Array<{ open?: number; high: number; low: number; close: number }>,
): Candle[] {
  return specs.map((s, i) => ({
    start: T0 + i * DAY_MS,
    open: String(s.open ?? s.close),
    high: String(s.high),
    low: String(s.low),
    close: String(s.close),
  }));
}

function makeConfig(
  overrides: Partial<typeof DEFAULT_DAILY_TREND_BREAKOUT_PARAMS> = {},
): RuntimeConfig {
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    strategyId: 'daily_trend_breakout',
    strategyParams: { ...DEFAULT_DAILY_TREND_BREAKOUT_PARAMS, ...overrides },
  };
}

describe('DailyTrendBreakoutStrategy', () => {
  it('computes pure Decimal Donchian high (excluding current bar) and Wilder ATR accurately', () => {
    const bars = dailyBars([
      { high: 102, low: 98, close: 100 },
      { high: 105, low: 99, close: 103 }, // TR = max(6, 5, 1) = 6
      { high: 107, low: 101, close: 104 }, // TR = max(6, 4, 2) = 6
      { high: 112, low: 104, close: 110 }, // TR = max(8, 8, 0) = 8; latest bar excluded from donchianHigh
    ]);
    // Prior 3 bars have max high = 107 (current bar's high 112 must NOT be included).
    expect(donchianHigh(bars, 3)?.toFixed()).toBe('107');
    // Wilder ATR(2): seed = (6 + 6)/2 = 6; next = (6 * 1 + 8) / 2 = 7.
    expect(atr(bars, 2)?.toFixed()).toBe('7');
  });

  it('waits for warm-up, enters on daily close > prior breakoutDays high, and trails by highestClose - N*ATR', () => {
    const strategy = new DailyTrendBreakoutStrategy();
    const cfg = makeConfig({ breakoutDays: 5, atrPeriod: 4, atrExitMultiple: '2.0' });
    strategy.setParams(cfg.strategyParams);

    // 5 range bars between 98..102 (TR = 4 on every bar -> ATR = 4).
    const warmup = Array.from({ length: 5 }, () => ({ high: 102, low: 98, close: 100 }));
    const bars = dailyBars(warmup);

    // Only 5 bars (< breakoutDays + 1 = 6): must not emit.
    const ctxAt = (price: string, dayIdx: number) => ({
      ticker: ticker(PAIR, price, price, new Date(T0 + (dayIdx + 1) * DAY_MS).toISOString()),
      config: cfg,
      now: T0 + (dayIdx + 1) * DAY_MS,
    });
    expect(strategy.onCandleClose(PAIR, '1d', bars, ctxAt('100', 4))).toBeNull();

    // Bar 5 closes at 102 (equal to prior high, not strictly above): still no entry.
    bars.push(
      ...dailyBars([{ high: 102, low: 98, close: 102 }]).map((b) => ({
        ...b,
        start: T0 + 5 * DAY_MS,
      })),
    );
    expect(strategy.onCandleClose(PAIR, '1d', bars, ctxAt('102', 5))).toBeNull();

    // Bar 6 closes at 104 (> prior 5-bar high of 102): BUY breakout signal!
    bars.push({ start: T0 + 6 * DAY_MS, open: '102', high: '105', low: '101', close: '104' });
    const entry = strategy.onCandleClose(PAIR, '1d', bars, ctxAt('104', 6));
    expect(entry).toMatchObject({
      side: 'buy',
      reason: 'donchian_breakout_buy',
      urgency: 'maker_preferred',
      amountType: 'quote',
      amount: cfg.maxOrderQuoteSize,
    });

    // Simulate fill at 104.
    strategy.onOrderFilled({
      exchangeOrderId: 'ex-1',
      clientOrderId: entry?.clientOrderId ?? 'c-1',
      provider: 'paper',
      pair: PAIR,
      side: 'buy',
      mode: 'dry_run',
      orderType: 'limit',
      status: 'filled',
      requestedAmount: '100',
      amountType: 'quote',
      executedBaseAmount: '0.96153846',
      averageFillPrice: '104',
      feeAmount: '0',
      createdAt: new Date(T0 + 7 * DAY_MS).toISOString(),
      updatedAt: new Date(T0 + 7 * DAY_MS).toISOString(),
      triggerSource: 'strategy',
    });

    // Bar 7 rallies to close 120 -> highestClose becomes 120; still holding.
    bars.push({ start: T0 + 7 * DAY_MS, open: '104', high: '122', low: '104', close: '120' });
    expect(strategy.onCandleClose(PAIR, '1d', bars, ctxAt('120', 7))).toBeNull();
    expect(strategy.getPairStates()[PAIR]?.highestClose).toBe('120');

    // Bar 8 pulls back slightly to 114 -> still above 120 - 2*ATR.
    bars.push({ start: T0 + 8 * DAY_MS, open: '120', high: '120', low: '113', close: '114' });
    expect(strategy.onCandleClose(PAIR, '1d', bars, ctxAt('114', 8))).toBeNull();

    // Bar 9 drops to 100 -> strictly below highestClose (120) - 2*ATR -> ATR trailing exit!
    bars.push({ start: T0 + 9 * DAY_MS, open: '114', high: '114', low: '99', close: '100' });
    const currentAtr = atr(bars, 4);
    if (!currentAtr) {
      throw new Error('Expected ATR');
    }
    expect(d('100').lt(d('120').minus(currentAtr.mul(2)))).toBe(true);
    const exit = strategy.onCandleClose(PAIR, '1d', bars, ctxAt('100', 9));
    expect(exit).toMatchObject({
      side: 'sell',
      reason: 'atr_trailing_exit',
      amountType: 'base',
      amount: '0.96153846',
    });
  });

  it('enforces optional hardStopPct on live ticks and restores trailingPeak across restarts', () => {
    const strategy = new DailyTrendBreakoutStrategy();
    const cfg = makeConfig({ hardStopPct: '10' });
    strategy.setParams(cfg.strategyParams);
    strategy.restorePosition({
      pair: PAIR,
      entryFillPrice: '100',
      baseAmount: '1',
      entryQuoteSpent: '100',
      trailingPeak: '115',
      openedAt: new Date(T0).toISOString(),
    });
    expect(strategy.getPairStates()[PAIR]).toMatchObject({
      phase: 'HOLDING',
      highestClose: '115',
      stopPrice: '90',
    });

    // Above 90: no stop.
    expect(
      strategy.onTick({ ticker: ticker(PAIR, '91', '91.1'), config: cfg, now: T0 + 1000 }),
    ).toBeNull();

    // At 90: immediate market stop_loss.
    const stop = strategy.onTick({
      ticker: ticker(PAIR, '90', '90.1'),
      config: cfg,
      now: T0 + 2000,
    });
    expect(stop).toMatchObject({
      side: 'sell',
      reason: 'stop_loss',
      urgency: 'immediate_market',
      amount: '1',
    });
  });

  it('has zero lookahead: identical prefix candles produce identical signals regardless of future bars', () => {
    const cfg = makeConfig({ breakoutDays: 3, atrPeriod: 3, atrExitMultiple: '2.0' });
    const base = dailyBars([
      { high: 100, low: 96, close: 98 },
      { high: 101, low: 97, close: 99 },
      { high: 102, low: 98, close: 100 },
      { high: 106, low: 100, close: 105 },
    ]);
    const runPrefix = (prefix: Candle[]) => {
      const s = new DailyTrendBreakoutStrategy();
      s.setParams(cfg.strategyParams);
      const last = prefix.at(-1) as Candle;
      return s.onCandleClose(PAIR, '1d', prefix, {
        ticker: ticker(PAIR, last.close, last.close),
        config: cfg,
        now: last.start + DAY_MS,
      })?.reason;
    };
    const withFutureUp = [
      ...base,
      { start: T0 + 4 * DAY_MS, open: '105', high: '200', low: '105', close: '190' },
    ];
    const withFutureDown = [
      ...base,
      { start: T0 + 4 * DAY_MS, open: '105', high: '105', low: '50', close: '55' },
    ];
    expect(runPrefix(withFutureUp.slice(0, 4))).toBe('donchian_breakout_buy');
    expect(runPrefix(withFutureDown.slice(0, 4))).toBe('donchian_breakout_buy');
  });
});
