import {
  type Candle,
  DEFAULT_RUNTIME_CONFIG,
  DEFAULT_SWING_PULLBACK_PARAMS,
  type RuntimeConfig,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { SwingPullbackStrategy } from '../src/strategies/swing-pullback.strategy.js';
import { d } from '../src/utils/decimal.js';
import { ticker } from './helpers/harness.js';

const PAIR = 'SOL/USD';
const FOUR_H_MS = 240 * 60_000;
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

function makeConfig(overrides: Partial<typeof DEFAULT_SWING_PULLBACK_PARAMS> = {}): RuntimeConfig {
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    strategyId: 'swing_pullback',
    strategyParams: { ...DEFAULT_SWING_PULLBACK_PARAMS, ...overrides },
  };
}

function dailySeries(closes: number[]): Candle[] {
  return closes.map((c, i) => ({
    start: T0 + i * DAY_MS,
    open: String(c),
    high: String(c + 2),
    low: String(c - 2),
    close: String(c),
  }));
}

function fourHourSeries(
  specs: Array<{ open: number; high: number; low: number; close: number }>,
): Candle[] {
  return specs.map((s, i) => ({
    start: T0 + i * FOUR_H_MS,
    open: String(s.open),
    high: String(s.high),
    low: String(s.low),
    close: String(s.close),
  }));
}

describe('SwingPullbackStrategy', () => {
  const basePullback4h = () =>
    fourHourSeries([
      // 6 stable bars around 110 (range 4 -> ATR(4) = 4, swing high = 112)
      { open: 109, high: 112, low: 108, close: 110 },
      { open: 110, high: 112, low: 108, close: 110 },
      { open: 110, high: 112, low: 108, close: 110 },
      { open: 110, high: 112, low: 108, close: 110 },
      { open: 110, high: 112, low: 108, close: 110 },
      // Pullback bar dropping to low 100 (depth = 112 - 100 = 12 >= 2 * ATR)
      { open: 110, high: 110, low: 100, close: 101 },
      // Bullish reversal bar closing above open and above prev close (101)
      { open: 101, high: 106, low: 100, close: 105 },
    ]);

  it('refuses to enter when 1d close is below EMA(trendEmaDays)', () => {
    const strategy = new SwingPullbackStrategy();
    const cfg = makeConfig({ trendEmaDays: 5, atrPeriod: 4, pullbackAtrMultiple: '1.5' });
    strategy.setParams(cfg.strategyParams);

    // Falling daily closes -> latest close below EMA(5) -> WATCHING (unarmed).
    const daily = dailySeries([120, 118, 115, 110, 105, 95]);
    strategy.onCandleClose(PAIR, '1d', daily, {
      ticker: ticker(PAIR, '95', '95.1'),
      config: cfg,
      now: T0 + 6 * DAY_MS,
    });
    expect(strategy.getPairStates()[PAIR]?.phase).toBe('WATCHING');

    const bars4h = basePullback4h();
    expect(
      strategy.onCandleClose(PAIR, '4h', bars4h, {
        ticker: ticker(PAIR, '105', '105.1'),
        config: cfg,
        now: T0 + 7 * FOUR_H_MS,
      }),
    ).toBeNull();
  });

  it('arms in daily uptrend, buys 4h ATR pullback + reversal, and exits on ATR target, stop, or maxHoldHours', () => {
    const strategy = new SwingPullbackStrategy();
    const cfg = makeConfig({
      trendEmaDays: 5,
      atrPeriod: 4,
      pullbackAtrMultiple: '1.5',
      stopAtrMultiple: '1.2',
      targetAtrMultiple: '2.5',
      maxHoldHours: 72,
    });
    strategy.setParams(cfg.strategyParams);

    // Rising daily closes -> latest close > EMA(5) -> ARMED.
    const daily = dailySeries([100, 102, 105, 108, 112, 118]);
    strategy.onCandleClose(PAIR, '1d', daily, {
      ticker: ticker(PAIR, '118', '118.1'),
      config: cfg,
      now: T0 + 6 * DAY_MS,
    });
    expect(strategy.getPairStates()[PAIR]?.phase).toBe('ARMED');

    const bars4h = basePullback4h();
    // Without the reversal close (on the red pullback bar alone), no entry yet.
    expect(
      strategy.onCandleClose(PAIR, '4h', bars4h.slice(0, -1), {
        ticker: ticker(PAIR, '101', '101.1'),
        config: cfg,
        now: T0 + 6 * FOUR_H_MS,
      }),
    ).toBeNull();

    // With the bullish reversal close, emits swing_pullback_buy!
    const entry = strategy.onCandleClose(PAIR, '4h', bars4h, {
      ticker: ticker(PAIR, '105', '105.1'),
      config: cfg,
      now: T0 + 7 * FOUR_H_MS,
    });
    expect(entry).toMatchObject({ side: 'buy', reason: 'swing_pullback_buy' });

    const openedAt = T0 + 7 * FOUR_H_MS;
    strategy.onOrderFilled({
      exchangeOrderId: 'b-1',
      clientOrderId: entry?.clientOrderId ?? 'b-1',
      provider: 'paper',
      pair: PAIR,
      side: 'buy',
      mode: 'dry_run',
      orderType: 'limit',
      status: 'filled',
      requestedAmount: '100',
      amountType: 'quote',
      executedBaseAmount: '0.95',
      averageFillPrice: '105',
      feeAmount: '0',
      createdAt: new Date(openedAt).toISOString(),
      updatedAt: new Date(openedAt).toISOString(),
      triggerSource: 'strategy',
    });

    const snap = strategy.getPairStates()[PAIR];
    expect(snap?.phase).toBe('HOLDING');
    if (!snap?.stopPrice || !snap.targetExitPrice) {
      throw new Error('Expected locked stopPrice and targetExitPrice');
    }
    // Verify positive asymmetry: target distance > 2x stop distance (2.5 / 1.2).
    const stopDist = d('105').minus(snap.stopPrice);
    const targetDist = d(snap.targetExitPrice).minus('105');
    expect(targetDist.div(stopDist).toFixed(2)).toBe('2.08');

    // Target hit triggers target_take_profit.
    const tpSig = strategy.onTick({
      ticker: ticker(PAIR, d(snap.targetExitPrice).plus('0.5').toFixed(2), '200'),
      config: cfg,
      now: openedAt + 10_000,
    });
    expect(tpSig).toMatchObject({ side: 'sell', reason: 'target_take_profit' });

    // Stop hit triggers immediate_market stop_loss.
    const slSig = strategy.onTick({
      ticker: ticker(PAIR, d(snap.stopPrice).minus('0.5').toFixed(2), '105'),
      config: cfg,
      now: openedAt + 10_000,
    });
    expect(slSig).toMatchObject({
      side: 'sell',
      reason: 'stop_loss',
      urgency: 'immediate_market',
    });

    // Holding beyond maxHoldHours (72h) triggers immediate_market time_stop.
    const timeSig = strategy.onTick({
      ticker: ticker(PAIR, '105', '105.1'),
      config: cfg,
      now: openedAt + 72 * 3_600_000,
    });
    expect(timeSig).toMatchObject({
      side: 'sell',
      reason: 'time_stop',
      urgency: 'immediate_market',
    });
  });

  it('preserves entry-locked stopPrice and targetPrice on restorePosition', () => {
    const strategy = new SwingPullbackStrategy();
    strategy.restorePosition({
      pair: PAIR,
      entryFillPrice: '100',
      baseAmount: '1',
      entryQuoteSpent: '100',
      stopPrice: '94',
      targetPrice: '112.5',
      openedAt: new Date(T0).toISOString(),
    });
    expect(strategy.getPairStates()[PAIR]).toMatchObject({
      phase: 'HOLDING',
      stopPrice: '94',
      targetExitPrice: '112.5',
    });
  });
});
