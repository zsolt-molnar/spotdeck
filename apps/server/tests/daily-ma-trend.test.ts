import {
  type Candle,
  DEFAULT_DAILY_MA_TREND_PARAMS,
  DEFAULT_RUNTIME_CONFIG,
  type RuntimeConfig,
} from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { DailyMaTrendStrategy } from '../src/strategies/daily-ma-trend.strategy.js';
import { emaSeries, smaSeries } from '../src/strategies/indicators.js';
import { d } from '../src/utils/decimal.js';
import { ticker } from './helpers/harness.js';

const PAIR = 'ETH/USD';
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

function closesToBars(closes: number[], spread = 2): Candle[] {
  return closes.map((c, i) => ({
    start: T0 + i * DAY_MS,
    open: String(c),
    high: String(c + spread),
    low: String(c - spread),
    close: String(c),
  }));
}

function makeConfig(overrides: Partial<typeof DEFAULT_DAILY_MA_TREND_PARAMS> = {}): RuntimeConfig {
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    strategyId: 'daily_ma_trend',
    strategyParams: { ...DEFAULT_DAILY_MA_TREND_PARAMS, ...overrides },
  };
}

describe('DailyMaTrendStrategy', () => {
  it('computes causal EMA and SMA series accurately in Decimal', () => {
    const vals = [10, 20, 30, 40, 50].map((v) => d(v));
    expect(smaSeries(vals, 3).map((v) => v?.toFixed() ?? null)).toEqual([
      null,
      null,
      '20',
      '30',
      '40',
    ]);
    // EMA(3): seed = 20, alpha = 2/(3+1) = 0.5 -> [null, null, 20, 30, 40].
    expect(emaSeries(vals, 3).map((v) => v?.toFixed() ?? null)).toEqual([
      null,
      null,
      '20',
      '30',
      '40',
    ]);
  });

  it('buys on confirmed EMA crossover and exits on bearish crossover', () => {
    const strategy = new DailyMaTrendStrategy();
    const cfg = makeConfig({ mode: 'ema_cross', fastPeriod: 3, slowPeriod: 5, confirmCloses: 2 });
    strategy.setParams(cfg.strategyParams);

    // Downtrend first so fast EMA <= slow EMA, then rally to trigger crossover, then drop.
    const closes = [120, 118, 115, 112, 108, 104, 100, 115, 125, 130, 110, 95, 85];
    const bars = closesToBars(closes);

    let buyBar = -1;
    let sellBar = -1;
    for (let i = 0; i < bars.length; i++) {
      const prefix = bars.slice(0, i + 1);
      const last = prefix.at(-1) as Candle;
      const sig = strategy.onCandleClose(PAIR, '1d', prefix, {
        ticker: ticker(PAIR, last.close, last.close),
        config: cfg,
        now: last.start + DAY_MS,
      });
      if (sig?.side === 'buy') {
        buyBar = i;
        expect(sig.reason).toBe('ma_trend_buy');
        strategy.onOrderFilled({
          exchangeOrderId: 'b1',
          clientOrderId: sig.clientOrderId,
          provider: 'paper',
          pair: PAIR,
          side: 'buy',
          mode: 'dry_run',
          orderType: 'limit',
          status: 'filled',
          requestedAmount: '100',
          amountType: 'quote',
          executedBaseAmount: '0.8',
          averageFillPrice: last.close,
          feeAmount: '0',
          createdAt: new Date(last.start + DAY_MS).toISOString(),
          updatedAt: new Date(last.start + DAY_MS).toISOString(),
          triggerSource: 'strategy',
        });
      } else if (sig?.side === 'sell') {
        sellBar = i;
        expect(sig.reason).toBe('ma_trend_exit');
        strategy.onOrderFilled({
          exchangeOrderId: 's1',
          clientOrderId: sig.clientOrderId,
          provider: 'paper',
          pair: PAIR,
          side: 'sell',
          mode: 'dry_run',
          orderType: 'limit',
          status: 'filled',
          requestedAmount: '0.8',
          amountType: 'base',
          executedBaseAmount: '0.8',
          averageFillPrice: last.close,
          feeAmount: '0',
          createdAt: new Date(last.start + DAY_MS).toISOString(),
          updatedAt: new Date(last.start + DAY_MS).toISOString(),
          triggerSource: 'strategy',
        });
      }
    }

    // With confirmCloses: 2, entry fires on the 2nd consecutive bullish close after crossing.
    expect(buyBar).toBeGreaterThan(6);
    expect(sellBar).toBeGreaterThan(buyBar);
  });

  it('supports price_vs_sma mode and prevents immediate whipsaw re-entry after ATR stop-out', () => {
    const strategy = new DailyMaTrendStrategy();
    const cfg = makeConfig({
      mode: 'price_vs_sma',
      slowPeriod: 5,
      confirmCloses: 1,
      atrStopMultiple: '1.5',
    });
    strategy.setParams(cfg.strategyParams);

    // 15 bars flat at 100 (TR = 4 -> ATR(14) = 4), then close above SMA(5) at 110.
    const bars = closesToBars([...Array(15).fill(100), 110], 2);
    const entry = strategy.onCandleClose(PAIR, '1d', bars, {
      ticker: ticker(PAIR, '110', '110.1'),
      config: cfg,
      now: T0 + 16 * DAY_MS,
    });
    expect(entry).toMatchObject({ side: 'buy', reason: 'ma_trend_buy' });

    strategy.onOrderFilled({
      exchangeOrderId: 'b1',
      clientOrderId: entry?.clientOrderId ?? 'b1',
      provider: 'paper',
      pair: PAIR,
      side: 'buy',
      mode: 'dry_run',
      orderType: 'limit',
      status: 'filled',
      requestedAmount: '100',
      amountType: 'quote',
      executedBaseAmount: '1',
      averageFillPrice: '110',
      feeAmount: '0',
      createdAt: new Date(T0 + 16 * DAY_MS).toISOString(),
      updatedAt: new Date(T0 + 16 * DAY_MS).toISOString(),
      triggerSource: 'strategy',
    });

    // ATR stop locked near 110 - 1.5 * ATR. Dropping bid below stop triggers immediate market stop.
    const stopPrice = strategy.getPairStates()[PAIR]?.stopPrice ?? '';
    expect(stopPrice).not.toBe('');
    const stopSig = strategy.onTick({
      ticker: ticker(PAIR, d(stopPrice).minus('1').toFixed(2), d(stopPrice).toFixed(2)),
      config: cfg,
      now: T0 + 16 * DAY_MS + 10_000,
    });
    expect(stopSig).toMatchObject({
      side: 'sell',
      reason: 'stop_loss',
      urgency: 'immediate_market',
    });

    strategy.onOrderFilled({
      exchangeOrderId: 's-stop',
      clientOrderId: stopSig?.clientOrderId ?? 's-stop',
      provider: 'paper',
      pair: PAIR,
      side: 'sell',
      mode: 'dry_run',
      orderType: 'market',
      status: 'filled',
      requestedAmount: '1',
      amountType: 'base',
      executedBaseAmount: '1',
      averageFillPrice: stopPrice,
      reason: 'stop_loss',
      createdAt: new Date(T0 + 16 * DAY_MS + 10_000).toISOString(),
      updatedAt: new Date(T0 + 16 * DAY_MS + 10_000).toISOString(),
      triggerSource: 'strategy',
    });

    // Next day still above SMA(5): must NOT whipsaw re-enter in the same bull leg.
    bars.push({ start: T0 + 16 * DAY_MS, open: '108', high: '112', low: '107', close: '111' });
    expect(
      strategy.onCandleClose(PAIR, '1d', bars, {
        ticker: ticker(PAIR, '111', '111.1'),
        config: cfg,
        now: T0 + 17 * DAY_MS,
      }),
    ).toBeNull();

    // Once price closes below SMA(5), lock resets; next close above SMA(5) can enter again.
    bars.push({ start: T0 + 17 * DAY_MS, open: '111', high: '111', low: '90', close: '92' });
    expect(
      strategy.onCandleClose(PAIR, '1d', bars, {
        ticker: ticker(PAIR, '92', '92.1'),
        config: cfg,
        now: T0 + 18 * DAY_MS,
      }),
    ).toBeNull();

    bars.push({ start: T0 + 18 * DAY_MS, open: '92', high: '118', low: '92', close: '115' });
    expect(
      strategy.onCandleClose(PAIR, '1d', bars, {
        ticker: ticker(PAIR, '115', '115.1'),
        config: cfg,
        now: T0 + 19 * DAY_MS,
      }),
    ).toMatchObject({ side: 'buy', reason: 'ma_trend_buy' });
  });
});
