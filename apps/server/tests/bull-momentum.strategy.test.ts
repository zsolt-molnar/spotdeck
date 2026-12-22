import type { BullMomentumParams, OrderResult } from '@spotdeck/shared';
import { DEFAULT_BULL_MOMENTUM_PARAMS, bullMomentumParamsSchema } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { BullMomentumStrategy } from '../src/strategies/bull-momentum.strategy.js';
import { config, ticker } from './helpers/harness.js';

const PAIR = 'BTC/USD';

function setup(params: Partial<BullMomentumParams> = {}) {
  const strategy = new BullMomentumStrategy();
  const merged: BullMomentumParams = { ...DEFAULT_BULL_MOMENTUM_PARAMS, ...params };
  strategy.setParams(merged);
  const cfg = config({ strategyId: 'bull_momentum', strategyParams: merged });
  let now = Date.parse('2026-06-01T12:00:00.000Z');
  return {
    strategy,
    cfg,
    now: () => now,
    tick(bid: string, ask = bid, afterMs = 5000) {
      now += afterMs;
      return strategy.onTick({
        ticker: ticker(PAIR, bid, ask, new Date(now).toISOString()),
        config: cfg,
        now,
      });
    },
    phase: () => strategy.getPairStates()[PAIR]?.phase,
  };
}

function bought(price: string, base = '0.00125', at = '2026-06-01T12:00:00.000Z'): OrderResult {
  return {
    exchangeOrderId: 'ex-buy',
    clientOrderId: 'cl-buy',
    provider: 'paper',
    pair: PAIR,
    side: 'buy',
    mode: 'dry_run',
    orderType: 'limit',
    status: 'filled',
    requestedAmount: '100',
    amountType: 'quote',
    executedBaseAmount: base,
    averageFillPrice: price,
    feeAmount: '0',
    feeCurrency: 'USD',
    createdAt: at,
    updatedAt: at,
  };
}

describe('bull_momentum strategy', () => {
  it('requires slowEmaTicks warm-up before emitting any entry signal', () => {
    const s = setup({ fastEmaTicks: 2, slowEmaTicks: 5, breakoutBufferPct: '0.10' });
    // Even with a strong uptrend and breakout jump, ticks 1..4 must not trade.
    for (const price of ['100', '101', '102', '105']) {
      expect(s.tick(price)).toBeNull();
    }
    // 5th tick completes warm-up (slowEmaTicks = 5), fastEMA > slowEMA, ask >= 105 * 1.001.
    const signal = s.tick('106');
    expect(signal).toMatchObject({
      side: 'buy',
      amountType: 'quote',
      reason: 'momentum_breakout_buy',
      urgency: 'maker_preferred',
    });
    // Two-phase lifecycle: phase remains WATCHING until order placement/fill.
    expect(s.phase()).toBe('WATCHING');
  });

  it('does not enter when fastEMA <= slowEMA even on a sharp spike', () => {
    const s = setup({ fastEmaTicks: 2, slowEmaTicks: 5, breakoutBufferPct: '0.10' });
    // Steady downtrend keeps fastEMA below slowEMA.
    for (const price of ['1000', '980', '960', '940', '920', '900']) {
      expect(s.tick(price)).toBeNull();
    }
    // Flat/weak bounce still leaves fastEMA <= slowEMA and below rolling high.
    expect(s.tick('905')).toBeNull();
    const snap = s.strategy.getPairStates()[PAIR];
    expect(Number(snap?.fastEma)).toBeLessThanOrEqual(Number(snap?.slowEma));
  });

  it('requires ask to clear rollingHigh by breakoutBufferPct before buying', () => {
    const s = setup({ fastEmaTicks: 2, slowEmaTicks: 4, breakoutBufferPct: '0.50' });
    // Gradual 0.1% climb warms up EMAs with fastEMA > slowEMA without exceeding the 0.50% buffer.
    for (const price of ['100', '100.10', '100.20', '100.30']) {
      expect(s.tick(price)).toBeNull();
    }
    // Prior rolling high is 100.30; needs >= 100.30 * 1.005 = 100.8015.
    expect(s.tick('100.70')).toBeNull();
    // Prior rolling high is now 100.70; needs >= 100.70 * 1.005 = 101.2035.
    expect(s.tick('101.25')).toMatchObject({
      side: 'buy',
      reason: 'momentum_breakout_buy',
    });
  });

  it('trails profit above the fee floor and sells exact executedBaseAmount', () => {
    const s = setup({ takeProfitPct: '1.5', trailDropPct: '0.45', stopLossPct: '2.0' });
    s.strategy.onOrderFilled(bought('1000', '0.0998765', new Date(s.now()).toISOString()));
    expect(s.phase()).toBe('HOLDING');

    // Below fee-adjusted target (~1016): stays HOLDING.
    expect(s.tick('1015')).toBeNull();
    expect(s.phase()).toBe('HOLDING');

    // Reaches target: arms TRAILING_EXIT and tracks higher peak.
    expect(s.tick('1017')).toBeNull();
    expect(s.phase()).toBe('TRAILING_EXIT');
    expect(s.tick('1030')).toBeNull();

    // Small pullback under 0.45% does not trigger exit.
    expect(s.tick('1027')).toBeNull();

    // Pullback >= 0.45% from 1030 (<= 1025.365) emits exact base exit.
    expect(s.tick('1025')).toMatchObject({
      side: 'sell',
      amountType: 'base',
      amount: '0.0998765',
      reason: 'trailing_take_profit',
      urgency: 'maker_preferred',
    });
  });

  it('fires immediate market stop_loss from both HOLDING and TRAILING_EXIT', () => {
    for (const warmup of ['1000', '1020']) {
      const s = setup({ takeProfitPct: '1.5', trailDropPct: '0.45', stopLossPct: '2.0' });
      s.strategy.onOrderFilled(bought('1000', '0.1', new Date(s.now()).toISOString()));
      s.tick(warmup);
      expect(s.tick('980')).toMatchObject({
        side: 'sell',
        amountType: 'base',
        amount: '0.1',
        reason: 'stop_loss',
        urgency: 'immediate_market',
      });
    }
  });

  it('warms up EMAs via seedHistory so breakout can trigger on the next live tick', () => {
    const s = setup({ fastEmaTicks: 2, slowEmaTicks: 4, breakoutBufferPct: '0.20' });
    const base = s.now();
    s.strategy.seedHistory([
      ticker(PAIR, '100', '100', new Date(base - 20_000).toISOString()),
      ticker(PAIR, '101', '101', new Date(base - 15_000).toISOString()),
      ticker(PAIR, '102', '102', new Date(base - 10_000).toISOString()),
      ticker(PAIR, '103', '103', new Date(base - 5_000).toISOString()),
    ]);
    expect(s.tick('103.50')).toMatchObject({
      side: 'buy',
      reason: 'momentum_breakout_buy',
    });
  });

  it('validates fastEmaTicks < slowEmaTicks in bullMomentumParamsSchema', () => {
    expect(bullMomentumParamsSchema.safeParse({ fastEmaTicks: 20, slowEmaTicks: 20 }).success).toBe(
      false,
    );
    expect(bullMomentumParamsSchema.safeParse({ fastEmaTicks: 25, slowEmaTicks: 20 }).success).toBe(
      false,
    );
    expect(bullMomentumParamsSchema.safeParse({ fastEmaTicks: 10, slowEmaTicks: 30 }).success).toBe(
      true,
    );
  });
});
