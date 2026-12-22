import type { BearCapitulationParams, OrderResult } from '@spotdeck/shared';
import { DEFAULT_BEAR_CAPITULATION_PARAMS, bearCapitulationParamsSchema } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { BearCapitulationStrategy } from '../src/strategies/bear-capitulation.strategy.js';
import { config, ticker } from './helpers/harness.js';

const PAIR = 'SOL/USD';

function setup(params: Partial<BearCapitulationParams> = {}) {
  const strategy = new BearCapitulationStrategy();
  const merged: BearCapitulationParams = { ...DEFAULT_BEAR_CAPITULATION_PARAMS, ...params };
  strategy.setParams(merged);
  const cfg = config({ strategyId: 'bear_capitulation', strategyParams: merged });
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
    snapshot: () => strategy.getPairStates()[PAIR],
  };
}

function bought(price: string, base = '1.0526315', at = '2026-06-01T12:00:00.000Z'): OrderResult {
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

describe('bear_capitulation strategy', () => {
  it('resets stabilizeCount on every new low (falling-knife guard) before buying', () => {
    const s = setup({ flushDropPct: '4.0', stabilizeTicks: 4, reboundConfirmPct: '0.50' });
    for (let i = 0; i < 3; i++) {
      expect(s.tick('100')).toBeNull();
    }

    // 4% flush arms ARMED_DIP with stabilizeCount = 0.
    expect(s.tick('96')).toBeNull();
    expect(s.phase()).toBe('ARMED_DIP');
    expect(s.snapshot()?.stabilizeCount).toBe(0);

    // 2 non-new-low ticks build stabilization to 2, then a fresh low resets it to 0.
    expect(s.tick('96.10')).toBeNull();
    expect(s.tick('96.20')).toBeNull();
    expect(s.snapshot()?.stabilizeCount).toBe(2);

    expect(s.tick('95')).toBeNull();
    expect(s.snapshot()?.localTrough).toBe('95');
    expect(s.snapshot()?.stabilizeCount).toBe(0);

    // Rebound > 0.50% on tick 1..3 must NOT buy yet because stabilizeTicks = 4.
    expect(s.tick('95.60')).toBeNull();
    expect(s.tick('95.60')).toBeNull();
    expect(s.tick('95.60')).toBeNull();
    expect(s.snapshot()?.stabilizeCount).toBe(3);

    // 4th consecutive non-new-low tick with ask >= 95 * 1.005 (95.475) triggers buy.
    expect(s.tick('95.60')).toMatchObject({
      side: 'buy',
      amountType: 'quote',
      reason: 'capitulation_bounce_buy',
      urgency: 'maker_preferred',
    });
    expect(s.phase()).toBe('ARMED_DIP');
  });

  it('exits bounce via fee-aware trailing take-profit using exact base size', () => {
    const s = setup({ takeProfitPct: '1.4', trailDropPct: '0.30', stopLossPct: '2.2' });
    s.strategy.onOrderFilled(bought('100', '0.9981234', new Date(s.now()).toISOString()));

    // Below fee-adjusted target (~101.50): stays HOLDING.
    expect(s.tick('101.40')).toBeNull();
    expect(s.phase()).toBe('HOLDING');

    // Arms TRAILING_EXIT and climbs to 102.50.
    expect(s.tick('101.60')).toBeNull();
    expect(s.phase()).toBe('TRAILING_EXIT');
    expect(s.tick('102.50')).toBeNull();

    // 0.30% pullback from 102.50 (<= 102.1925) exits exact base amount.
    expect(s.tick('102.15')).toMatchObject({
      side: 'sell',
      amountType: 'base',
      amount: '0.9981234',
      reason: 'trailing_take_profit',
      urgency: 'maker_preferred',
    });
  });

  it('fires tight immediate market stop_loss when the bounce fails', () => {
    const s = setup({ stopLossPct: '2.2' });
    s.strategy.onOrderFilled(bought('100', '1', new Date(s.now()).toISOString()));
    expect(s.tick('98.0')).toBeNull();
    expect(s.tick('97.8')).toMatchObject({
      side: 'sell',
      amountType: 'base',
      amount: '1',
      reason: 'stop_loss',
      urgency: 'immediate_market',
    });
  });

  it('enforces mandatory maxHoldMinutes time_stop so positions never stagnate in a downtrend', () => {
    const s = setup({ maxHoldMinutes: 60, takeProfitPct: '1.4', stopLossPct: '2.2' });
    s.strategy.onOrderFilled(bought('100', '1', new Date(s.now()).toISOString()));

    // Before 60m: flat position near entry is still held.
    expect(s.tick('100.20', '100.20', 59 * 60_000)).toBeNull();
    expect(s.phase()).toBe('HOLDING');

    // At >= 60m in HOLDING (even slightly above entry, never reached target): immediate market time_stop.
    expect(s.tick('100.20', '100.20', 60_000)).toMatchObject({
      side: 'sell',
      amountType: 'base',
      amount: '1',
      reason: 'time_stop',
      urgency: 'immediate_market',
    });
  });

  it('requires maxHoldMinutes >= 1 in bearCapitulationParamsSchema', () => {
    expect(bearCapitulationParamsSchema.safeParse({ maxHoldMinutes: 0 }).success).toBe(false);
    expect(bearCapitulationParamsSchema.safeParse({ maxHoldMinutes: 60 }).success).toBe(true);
    expect(
      bearCapitulationParamsSchema.safeParse({ flushDropPct: '1.0', reboundConfirmPct: '1.0' })
        .success,
    ).toBe(false);
  });
});
