import { DEFAULT_DAILY_TREND_BREAKOUT_PARAMS } from '@spotdeck/shared';
import { describe, expect, it, vi } from 'vitest';
import { ExchangeError } from '../src/core/exchange.error.js';
import { d } from '../src/utils/decimal.js';
import {
  config,
  createRig,
  enter,
  triggerBreakoutBuy,
  triggerTrailingExit,
} from './helpers/harness.js';

const ETH = 'ETH/USD';

const TEST_PARAMS = {
  ...DEFAULT_DAILY_TREND_BREAKOUT_PARAMS,
  breakoutDays: 3,
  atrPeriod: 3,
  atrExitMultiple: '1.0',
  hardStopPct: '10',
  makerEntryTimeoutSec: 40,
  makerExitTimeoutSec: 25,
};

describe('working orders', () => {
  it('enters as a maker on candle close and exits exactly the acquired base for a profit', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(d(rig.balance('ETH')).gt(2)).toBe(true);

    await triggerTrailingExit(rig, ETH, 1120, 1050);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');
    await rig.tick(ETH, '1051.00', '1051.05');

    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.balance('ETH')).toBe('2');
    const [sell, buy] = rig.db.listOrders();
    expect(sell).toMatchObject({
      side: 'sell',
      amountType: 'base',
      isMaker: true,
      feeAmount: '0',
      reason: 'atr_trailing_exit',
    });
    expect(sell?.executedBaseAmount).toBe(buy?.executedBaseAmount);
    expect(d(sell?.realizedPnlQuote ?? '0').gt(0)).toBe(true);
    expect(rig.manager.realizedToday(rig.clock.now)).toEqual({ USD: sell?.realizedPnlQuote });
    expect(rig.db.listPositions('dry_run')).toEqual([]);
  });

  it('never creates a holding from a refused buy', async () => {
    const rig = await createRig(config({ maxSpreadPct: '0.000001', strategyParams: TEST_PARAMS }));
    await triggerBreakoutBuy(rig, ETH);
    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.manager.positionCount()).toBe(0);
    expect(rig.db.listOrders()).toEqual([]);
  });

  it('saves a repeated risk rejection once per minute and survives a failed write', async () => {
    const rig = await createRig(config({ maxSpreadPct: '0.000001', strategyParams: TEST_PARAMS }));
    const saved = () =>
      rig.db.db.prepare('SELECT mode, pair, side, reasons FROM risk_rejections').all();
    const bars = await triggerBreakoutBuy(rig, ETH);
    await rig.closeCandle(ETH, '1d', bars, '1020.00', '1020.05');
    expect(saved()).toEqual([
      { mode: 'dry_run', pair: ETH, side: 'buy', reasons: expect.stringContaining('Spread') },
    ]);

    await rig.closeCandle(ETH, '1d', bars, '1020.00', '1020.05', 60_000);
    expect(saved()).toHaveLength(2);

    vi.spyOn(rig.db, 'saveRiskRejection').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(
      rig.closeCandle(ETH, '1d', bars, '1020.00', '1020.05', 60_000),
    ).resolves.toBeUndefined();
    expect(rig.phase(ETH)).toBe('WATCHING');
  });

  it('cancels an unfilled entry after the timeout', async () => {
    const rig = await createRig();
    await triggerBreakoutBuy(rig, ETH);
    expect(rig.phase(ETH)).toBe('WORKING_BUY');
    await rig.tick(ETH, '1025.00', '1025.05', 41_000);
    expect(rig.db.listOrders()[0]?.status).toBe('cancelled');
    expect(rig.balance('USD')).toBe('10000');
    expect(rig.manager.positionCount()).toBe(0);
  });

  it('cancels a resting sell before the stop-loss market sell', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');

    const calls: string[] = [];
    const cancel = rig.paper.cancelOrder.bind(rig.paper);
    const market = rig.paper.placeMarketOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'cancelOrder').mockImplementation((...args) => {
      calls.push('cancel');
      return cancel(...args);
    });
    vi.spyOn(rig.paper, 'placeMarketOrder').mockImplementation((order) => {
      calls.push(`market ${order.side}`);
      return market(order);
    });
    // Drops below 10% hardStopPct (~918) even with wide spread.
    await rig.tick(ETH, '900.00', '930.00', 1000);

    expect(calls).toEqual(['cancel', 'market sell']);
    expect(rig.db.listOrders()[0]).toMatchObject({ status: 'filled', reason: 'stop_loss' });
    expect(rig.balance('ETH')).toBe('2');
    expect(rig.phase(ETH)).toBe('WATCHING');
  });

  it('executes an ATR trailing trend exit even when below entry cost (no legacy noLossFloor veto)', async () => {
    const rig = await createRig();
    await enter(rig, ETH); // filled near 1020
    // Price drops to 960 (above 10% hard stop ~918, but well below entry and ATR trail).
    await triggerTrailingExit(rig, ETH, 1020, 960);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');
    await rig.tick(ETH, '961.00', '961.05');
    expect(rig.phase(ETH)).toBe('WATCHING');
    const [sell] = rig.db.listOrders();
    expect(sell).toMatchObject({ side: 'sell', status: 'filled', reason: 'atr_trailing_exit' });
    expect(d(sell?.realizedPnlQuote ?? '0').lt(0)).toBe(true);
  });

  it('re-pegs three times, then falls back to a market sell preserving the original exit reason', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');
    for (const price of ['1048.00', '1046.00', '1044.00']) {
      await rig.tick(ETH, price, d(price).plus('0.05').toFixed(2), 26_000);
      expect(rig.phase(ETH)).toBe('WORKING_SELL');
    }
    await rig.tick(ETH, '1042.00', '1042.05', 26_000);
    const last = rig.db.listOrders()[0];
    expect(last).toMatchObject({
      orderType: 'market',
      status: 'filled',
      isMaker: false,
      reason: 'atr_trailing_exit',
    });
    expect(d(last?.realizedPnlQuote ?? '0').gt(0)).toBe(true);
    expect(rig.db.listOrders().filter((o) => o.status === 'cancelled')).toHaveLength(4);
  });

  it('sells only the remainder after a partial fill and cancel', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    const bought = rig.db.listOrders()[0]?.executedBaseAmount ?? '0';
    await triggerTrailingExit(rig, ETH, 1120, 1050);

    const getOrder = rig.paper.getOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'getOrder').mockImplementation(async (id) => {
      const order = await getOrder(id);
      return order?.status === 'cancelled'
        ? { ...order, executedBaseAmount: '0.05', averageFillPrice: '1050.01', feeAmount: '0' }
        : order;
    });
    const market = vi.spyOn(rig.paper, 'placeMarketOrder');
    await rig.tick(ETH, '900.00', '900.05', 1000);
    expect(market.mock.calls[0]?.[0].amount).toBe(d(bought).minus('0.05').toFixed());
  });

  it('looks an order up instead of resending it when the outcome is unknown', async () => {
    const rig = await createRig();
    const place = rig.paper.placeLimitOrder.bind(rig.paper);
    const spy = vi.spyOn(rig.paper, 'placeLimitOrder').mockImplementationOnce(async (order) => {
      await place(order);
      throw new ExchangeError('timeout', { outcomeUnknown: true });
    });
    await enter(rig, ETH);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(rig.db.listOrders()).toHaveLength(1);
  });

  it('restores the wallet, holdings and working orders after a restart', async () => {
    const first = await createRig();
    await enter(first, ETH);
    await triggerTrailingExit(first, ETH, 1120, 1050);
    expect(first.phase(ETH)).toBe('WORKING_SELL');
    const held = first.strategy.getPairStates()[ETH]?.positionBaseSize;

    const second = await createRig(config({ strategyParams: TEST_PARAMS }), first.db);
    second.feed.set(ETH, '1050.00', '1050.05');
    await second.manager.recover();
    expect(second.phase(ETH)).toBe('HOLDING');
    expect(second.strategy.getPairStates()[ETH]?.positionBaseSize).toBe(held);
    expect(second.balance('ETH')).toBe(
      d(held ?? '0')
        .plus(2)
        .toFixed(),
    );
    expect(await second.paper.getActiveOrders()).toEqual([]);
  });

  it('books an entry that filled while the server was down', async () => {
    const first = await createRig();
    await triggerBreakoutBuy(first, ETH);
    expect(first.phase(ETH)).toBe('WORKING_BUY');
    const second = await createRig(config({ strategyParams: TEST_PARAMS }), first.db);
    second.feed.set(ETH, '1010.00', '1010.05');
    await second.paper.getTicker(ETH);
    await second.manager.recover();
    expect(second.phase(ETH)).toBe('HOLDING');
  });

  it('closes a position whose balance is gone instead of retrying forever', async () => {
    const rig = await createRig();
    await enter(rig, 'SOL/USD');
    await rig.paper.placeMarketOrder({
      clientOrderId: 'sold-elsewhere',
      pair: { base: 'SOL', quote: 'USD' },
      side: 'sell',
      amountType: 'base',
      amount: rig.balance('SOL'),
      triggerSource: 'strategy',
    });
    await rig.tick('SOL/USD', '900.00', '900.05');
    expect(rig.manager.positionCount()).toBe(0);
    expect(rig.phase('SOL/USD')).toBe('WATCHING');
  });

  it('tracks a partially filled BUY that times out and cancels', async () => {
    const rig = await createRig();
    await triggerBreakoutBuy(rig, ETH);
    expect(rig.phase(ETH)).toBe('WORKING_BUY');

    const getOrder = rig.paper.getOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'getOrder').mockImplementation(async (id) => {
      const order = await getOrder(id);
      return order?.status === 'cancelled'
        ? { ...order, executedBaseAmount: '0.04', averageFillPrice: '1020.00', feeAmount: '0' }
        : order;
    });

    await rig.tick(ETH, '1025.00', '1025.05', 41_000);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(rig.manager.positionCount()).toBe(1);
    expect(rig.strategy.getPairStates()[ETH]?.positionBaseSize).toBe('0.04');
  });

  it('escalates to a market sell after repeated immediate post-only exit rejections', async () => {
    const rig = await createRig();
    await enter(rig, ETH);

    const placeLimit = rig.paper.placeLimitOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'placeLimitOrder').mockImplementation(async (req) => {
      if (req.side === 'sell') {
        return {
          ...(await placeLimit({ ...req, limitPrice: '900.00' })),
          status: 'rejected',
          rejectReason: 'Post-only order would cross the book',
        };
      }
      return placeLimit(req);
    });
    const marketSpy = vi.spyOn(rig.paper, 'placeMarketOrder');

    // First rejection on candle close + 3 subsequent rejections escalate to market sell.
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    const bars = rig.bars.get(ETH) ?? [];
    await rig.closeCandle(ETH, '1d', bars, '1049.00', '1049.05');
    await rig.closeCandle(ETH, '1d', bars, '1048.00', '1048.05');
    expect(marketSpy).toHaveBeenCalledTimes(0);

    await rig.closeCandle(ETH, '1d', bars, '1047.00', '1047.05');
    expect(marketSpy).toHaveBeenCalledTimes(1);
    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.db.listOrders()[0]).toMatchObject({
      side: 'sell',
      orderType: 'market',
      status: 'filled',
      reason: 'atr_trailing_exit',
    });
  });

  it('routes orphaned unfinished strategy orders into working orders during crash recovery', async () => {
    const first = await createRig();
    await triggerBreakoutBuy(first, ETH);
    expect(first.phase(ETH)).toBe('WORKING_BUY');
    first.db.deletePosition('dry_run', ETH);

    const second = await createRig(config({ strategyParams: TEST_PARAMS }), first.db);
    second.feed.set(ETH, '1025.00', '1025.05');
    await second.manager.recover();
    expect(await second.paper.getActiveOrders()).toEqual([]);
    expect(second.db.listOrders()[0]?.status).toBe('cancelled');
  });

  it('cancels a resting sell, then closes the whole position at market', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    const bought = rig.db.listOrders()[0]?.executedBaseAmount;
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');

    const order = await rig.manager.closePosition(ETH, () => rig.paper.getTicker(ETH));
    expect(order).toMatchObject({
      side: 'sell',
      orderType: 'market',
      status: 'filled',
      reason: 'user_close',
      executedBaseAmount: bought,
    });
    expect(order.realizedPnlQuote).toBeDefined();
    expect(await rig.paper.getActiveOrders()).toEqual([]);
    expect(rig.balance('ETH')).toBe('2');
    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.db.listPositions('dry_run')).toEqual([]);
  });

  it('returns the resting sell when it filled before the close', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    rig.feed.set(ETH, '1052.00', '1052.05');
    await rig.paper.getTicker(ETH);
    const market = vi.spyOn(rig.paper, 'placeMarketOrder');
    const order = await rig.manager.closePosition(ETH, () => rig.paper.getTicker(ETH));
    expect(order).toMatchObject({ status: 'filled', reason: 'atr_trailing_exit' });
    expect(market).not.toHaveBeenCalled();
    expect(rig.balance('ETH')).toBe('2');
  });

  it('refuses to close while the working order may still fill', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await triggerTrailingExit(rig, ETH, 1120, 1050);
    vi.spyOn(rig.paper, 'cancelOrder').mockRejectedValue(new Error('offline'));
    const market = vi.spyOn(rig.paper, 'placeMarketOrder');
    await expect(
      rig.manager.closePosition(ETH, () => rig.paper.getTicker(ETH)),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(market).not.toHaveBeenCalled();
    expect(rig.manager.positionCount()).toBe(1);
    expect(rig.phase(ETH)).toBe('WORKING_SELL');
  });

  it('reports an unknown close outcome and settles it later without selling twice', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    const place = rig.paper.placeMarketOrder.bind(rig.paper);
    const market = vi.spyOn(rig.paper, 'placeMarketOrder').mockImplementationOnce(async (order) => {
      await place(order);
      throw new ExchangeError('timeout', { outcomeUnknown: true });
    });
    await expect(
      rig.manager.closePosition(ETH, () => rig.paper.getTicker(ETH)),
    ).rejects.toMatchObject({ statusCode: 504 });
    expect(rig.manager.hasUnfinishedOrders()).toBe(true);

    await rig.manager.cancelStrategyOrders();
    expect(market).toHaveBeenCalledTimes(1);
    expect(rig.manager.positionCount()).toBe(0);
    expect(rig.balance('ETH')).toBe('2');
    expect(rig.db.listOrders()[0]).toMatchObject({ status: 'filled', reason: 'user_close' });
  });

  it('cancels a working entry by its exchange id', async () => {
    const rig = await createRig();
    await triggerBreakoutBuy(rig, ETH);
    const id = rig.db.listOrders()[0]?.exchangeOrderId ?? '';
    expect(await rig.manager.cancelById(id)).toMatchObject({ status: 'cancelled' });
    expect(await rig.manager.cancelById(id)).toBeNull();
    expect(rig.balance('USD')).toBe('10000');
  });

  it('cancels a leftover manual order on startup and retries when that fails', async () => {
    const first = await createRig();
    first.feed.set(ETH, '1000.00', '1000.05');
    const placed = await first.paper.placeLimitOrder({
      clientOrderId: 'old-manual',
      pair: { base: 'ETH', quote: 'USD' },
      side: 'buy',
      amountType: 'quote',
      amount: '50',
      limitPrice: '900',
      postOnly: true,
      triggerSource: 'strategy',
    });
    first.db.saveOrder({ ...placed, triggerSource: 'manual_ui' });

    const second = await createRig(config({ strategyParams: TEST_PARAMS }), first.db);
    second.feed.set(ETH, '1000.00', '1000.05');
    const cancel = vi.spyOn(second.paper, 'cancelOrder').mockRejectedValue(new Error('offline'));
    await second.manager.recover();
    expect(second.manager.hasUnfinishedOrders()).toBe(true);

    cancel.mockRestore();
    await second.manager.cancelLegacyOrders();
    expect(second.manager.hasUnfinishedOrders()).toBe(false);
    expect(second.manager.positionCount()).toBe(0);
    expect(second.balance('USD')).toBe('10000');
    expect(second.db.listOrders()[0]).toMatchObject({
      status: 'cancelled',
      triggerSource: 'manual_ui',
    });
  });

  it('computes realizedToday using UTC midnight boundaries', async () => {
    const rig = await createRig();
    rig.db.saveOrder({
      exchangeOrderId: 'e-prev',
      clientOrderId: 'c-prev',
      provider: 'paper',
      pair: ETH,
      side: 'sell',
      mode: 'dry_run',
      orderType: 'market',
      status: 'filled',
      requestedAmount: '0.1',
      amountType: 'base',
      executedBaseAmount: '0.1',
      averageFillPrice: '1000',
      realizedPnlQuote: '-10',
      createdAt: '2026-06-01T23:59:59.000Z',
      updatedAt: '2026-06-01T23:59:59.000Z',
      triggerSource: 'strategy',
    });
    rig.db.saveOrder({
      exchangeOrderId: 'e-curr',
      clientOrderId: 'c-curr',
      provider: 'paper',
      pair: ETH,
      side: 'sell',
      mode: 'dry_run',
      orderType: 'market',
      status: 'filled',
      requestedAmount: '0.1',
      amountType: 'base',
      executedBaseAmount: '0.1',
      averageFillPrice: '1010',
      realizedPnlQuote: '5',
      createdAt: '2026-06-02T00:00:01.000Z',
      updatedAt: '2026-06-02T00:00:01.000Z',
      triggerSource: 'strategy',
    });

    expect(rig.manager.realizedToday(Date.parse('2026-06-02T00:05:00.000Z'))).toEqual({
      USD: '5',
    });
  });
});
