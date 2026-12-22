import type { OrderResult, StrategyParams } from '@spotdeck/shared';
import { DEFAULT_STRATEGY_PARAMS, strategyParamsSchema } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { configWarnings, loadRuntimeConfig } from '../src/engine/runtime-config.js';
import { exitLevels } from '../src/strategies/exit-levels.js';
import { ThresholdDipStrategy } from '../src/strategies/threshold-dip.strategy.js';
import { config, ticker } from './helpers/harness.js';

const PAIR = 'ETH/USD';

function setup(params: Partial<StrategyParams> = {}) {
  const strategy = new ThresholdDipStrategy();
  const cfg = config({ strategyParams: { ...DEFAULT_STRATEGY_PARAMS, ...params } });
  let now = Date.now();
  return {
    strategy,
    tick(bid: string, ask = bid, afterMs = 5000) {
      now += afterMs;
      return strategy.onTick({ ticker: ticker(PAIR, bid, ask), config: cfg, now });
    },
    phase: () => strategy.getPairStates()[PAIR]?.phase,
  };
}

function bought(price: string, base = '0.0684237'): OrderResult {
  return {
    exchangeOrderId: 'x',
    clientOrderId: 'c',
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
    createdAt: new Date().toISOString(),
  };
}

describe('threshold_dip v2', () => {
  it('does not sell the 1461.48 -> 1459.60 -> 1461.07 bounce at a loss', () => {
    const s = setup();
    s.strategy.onOrderFilled(bought('1461.48'));
    expect(s.tick('1459.60')).toBeNull();
    expect(s.tick('1461.07')).toBeNull();
    expect(s.phase()).toBe('HOLDING');
  });

  it('follows a falling knife down and buys only after a confirmed rebound', () => {
    const s = setup();
    for (let i = 0; i < 3; i++) {
      s.tick('1000');
    }
    for (const price of ['979', '970', '960', '950']) {
      expect(s.tick(price)).toBeNull();
      expect(s.phase()).toBe('ARMED_DIP');
    }
    expect(s.strategy.getPairStates()[PAIR]?.localTrough).toBe('950');
    expect(s.tick('952')).toBeNull();
    expect(s.tick('952.85')).toMatchObject({
      side: 'buy',
      amountType: 'quote',
      reason: 'dip_rebound_buy',
      urgency: 'maker_preferred',
    });
    // Nothing filled yet, so nothing is held.
    expect(s.phase()).toBe('ARMED_DIP');
  });

  it('disarms when price recovers without a trigger', () => {
    const s = setup({ reboundConfirmPct: '1.5' });
    for (const price of ['1000', '1000', '1000', '979', '991']) {
      s.tick(price);
    }
    expect(s.phase()).toBe('WATCHING');
  });

  it('forgets peaks older than the lookback window', () => {
    const s = setup({ lookbackMinutes: 1 });
    for (const price of ['1000', '1000', '1000']) {
      s.tick(price);
    }
    s.tick('985', '985', 61_000);
    s.tick('985');
    s.tick('985');
    expect(s.strategy.getPairStates()[PAIR]?.windowPeak).toBe('985');
  });

  it('trails a profit and sells exactly the acquired base on a pullback', () => {
    const s = setup();
    s.strategy.onOrderFilled(bought('1000', '0.0999999'));
    s.tick('1012');
    expect(s.phase()).toBe('TRAILING_EXIT');
    s.tick('1020');
    expect(s.tick('1018')).toBeNull();
    expect(s.tick('1017')).toMatchObject({
      side: 'sell',
      amountType: 'base',
      amount: '0.0999999',
      reason: 'trailing_take_profit',
    });
  });

  it('returns to holding when price gaps below breakeven', () => {
    const s = setup();
    s.strategy.onOrderFilled(bought('1000'));
    s.tick('1012');
    expect(s.tick('999')).toBeNull();
    expect(s.phase()).toBe('HOLDING');
  });

  it('fires the stop-loss from both holding and trailing, unless disabled', () => {
    for (const warmup of ['1000', '1012']) {
      const s = setup();
      s.strategy.onOrderFilled(bought('1000'));
      s.tick(warmup);
      expect(s.tick('975')).toMatchObject({ reason: 'stop_loss', urgency: 'immediate_market' });
    }
    const off = setup({ stopLossPct: '0' });
    off.strategy.onOrderFilled(bought('1000'));
    expect(off.tick('500')).toBeNull();
  });

  it('applies the time-stop only to losing positions', () => {
    const s = setup({ maxHoldMinutes: 1 });
    s.strategy.onOrderFilled(bought('1000'));
    expect(s.tick('1001', '1001', 61_000)).toBeNull();
    expect(s.tick('999')).toMatchObject({ reason: 'time_stop' });
  });

  it('validates parameters together and drops the old thresholds', () => {
    expect(strategyParamsSchema.safeParse({ dipPct: '0.2' }).success).toBe(false);
    expect(
      strategyParamsSchema.safeParse({ dipPct: '0.5', reboundConfirmPct: '0.5' }).success,
    ).toBe(false);
    const loaded = loadRuntimeConfig(
      { dryRun: false, thresholdDipPct: '0.2', cooldownSeconds: 45 },
      true,
    );
    expect(loaded).toMatchObject({ dryRun: true, cooldownSeconds: 45 });
    expect(loaded.strategyParams).toEqual(DEFAULT_STRATEGY_PARAMS);
    expect(loaded).not.toHaveProperty('thresholdDipPct');
  });

  it('warns about a take-profit below fees', () => {
    const strategyParams = { ...DEFAULT_STRATEGY_PARAMS, takeProfitPct: '0.05' };
    expect(configWarnings(config({ strategyParams }))).toHaveLength(1);
    expect(configWarnings(config())).toHaveLength(0);
  });

  it('keeps breakevenFloor strictly above noLossFloor even when taker fees exceed maker allowance', () => {
    const levels = exitLevels(
      { entryFillPrice: '1000', baseAmount: '0.1', entryQuoteSpent: '100.25' },
      { ...DEFAULT_STRATEGY_PARAMS, executionMode: 'maker_prefer', estimatedTakerFeeBps: '25' },
    );
    expect(levels.breakevenFloor.gt(levels.noLossFloor)).toBe(true);
  });
});
