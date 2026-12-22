import { describe, expect, it, vi } from 'vitest';
import { ExchangeError } from '../src/core/exchange.error.js';
import { d } from '../src/utils/decimal.js';
import { config, createRig, enter } from './helpers/harness.js';

const ETH = 'ETH/USD';

describe('working orders', () => {
  it('enters as a maker and exits exactly the acquired base for a profit', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(d(rig.balance('ETH')).gt(2)).toBe(true);

    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
    expect(rig.phase(ETH)).toBe('WORKING_SELL');
    await rig.tick(ETH, '997.50', '997.55');

    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.balance('ETH')).toBe('2');
    const [sell, buy] = rig.db.listOrders();
    expect(sell).toMatchObject({ side: 'sell', amountType: 'base', isMaker: true, feeAmount: '0' });
    expect(sell?.executedBaseAmount).toBe(buy?.executedBaseAmount);
    expect(d(sell?.realizedPnlQuote ?? '0').gt(0)).toBe(true);
    expect(rig.manager.realizedToday()).toEqual({ USD: sell?.realizedPnlQuote });
    expect(rig.db.listPositions('dry_run')).toEqual([]);
  });

  it('never creates a holding from a refused buy', async () => {
    const rig = await createRig(config({ maxSpreadPct: '0.000001' }));
    await enter(rig, ETH);
    expect(rig.phase(ETH)).toBe('ARMED_DIP');
    expect(rig.manager.positionCount()).toBe(0);
    expect(rig.db.listOrders()).toEqual([]);
  });

  it('saves a repeated risk rejection once per minute and survives a failed write', async () => {
    const rig = await createRig(config({ maxSpreadPct: '0.000001' }));
    const saved = () =>
      rig.db.db.prepare('SELECT mode, pair, side, reasons FROM risk_rejections').all();
    await enter(rig, ETH);
    await rig.tick(ETH, '978.00', '978.05');
    expect(saved()).toEqual([
      { mode: 'dry_run', pair: ETH, side: 'buy', reasons: expect.stringContaining('Spread') },
    ]);

    await rig.tick(ETH, '978.00', '978.05', 60_000);
    expect(saved()).toHaveLength(2);

    vi.spyOn(rig.db, 'saveRiskRejection').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(rig.tick(ETH, '978.00', '978.05', 60_000)).resolves.toBeUndefined();
    expect(rig.phase(ETH)).toBe('ARMED_DIP');
  });

  it('cancels an unfilled entry after the timeout', async () => {
    const rig = await createRig();
    for (const price of ['1000.00', '1000.00', '1000.00', '975.00', '979.00']) {
      await rig.tick(ETH, price, d(price).plus('0.05').toFixed(2));
    }
    expect(rig.phase(ETH)).toBe('WORKING_BUY');
    await rig.tick(ETH, '980.00', '980.05', 41_000);
    expect(rig.db.listOrders()[0]?.status).toBe('cancelled');
    expect(rig.balance('USD')).toBe('10000');
    expect(rig.manager.positionCount()).toBe(0);
  });

  it('cancels a resting sell before the stop-loss market sell', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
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
    // The spread is also far above maxSpreadPct.
    await rig.tick(ETH, '900.00', '930.00', 1000);

    expect(calls).toEqual(['cancel', 'market sell']);
    expect(rig.db.listOrders()[0]).toMatchObject({ status: 'filled', reason: 'stop_loss' });
    expect(rig.balance('ETH')).toBe('2');
    expect(rig.phase(ETH)).toBe('WATCHING');
  });

  it('holds instead of selling when price gaps below breakeven', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
    await rig.tick(ETH, '970.00', '970.05', 1000);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(rig.db.listOrders()[0]?.status).toBe('cancelled');
    expect(rig.manager.positionCount()).toBe(1);
  });

  it('re-pegs three times, then falls back to a market sell', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await rig.tick(ETH, '1000.00', '1000.05');
    for (const price of ['997.00', '996.00', '995.00', '994.00']) {
      await rig.tick(ETH, price, d(price).plus('0.05').toFixed(2), 26_000);
      expect(rig.phase(ETH)).toBe('WORKING_SELL');
    }
    await rig.tick(ETH, '993.00', '993.05', 26_000);
    const last = rig.db.listOrders()[0];
    expect(last).toMatchObject({ orderType: 'market', status: 'filled', isMaker: false });
    expect(d(last?.realizedPnlQuote ?? '0').gt(0)).toBe(true);
    expect(rig.db.listOrders().filter((o) => o.status === 'cancelled')).toHaveLength(4);
  });

  it('sells only the remainder after a partial fill and cancel', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    const bought = rig.db.listOrders()[0]?.executedBaseAmount ?? '0';
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');

    const getOrder = rig.paper.getOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'getOrder').mockImplementation(async (id) => {
      const order = await getOrder(id);
      return order?.status === 'cancelled'
        ? { ...order, executedBaseAmount: '0.05', averageFillPrice: '997.01', feeAmount: '0' }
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
    await first.tick(ETH, '1000.00', '1000.05');
    await first.tick(ETH, '997.00', '997.05');
    expect(first.phase(ETH)).toBe('WORKING_SELL');
    const held = first.strategy.getPairStates()[ETH]?.positionBaseSize;

    const second = await createRig(config(), first.db);
    second.feed.set(ETH, '997.00', '997.05');
    await second.manager.recover();
    expect(second.phase(ETH)).toBe('TRAILING_EXIT');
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
    for (const price of ['1000.00', '1000.00', '1000.00', '975.00', '979.00']) {
      await first.tick(ETH, price, d(price).plus('0.05').toFixed(2));
    }
    expect(first.phase(ETH)).toBe('WORKING_BUY');
    const second = await createRig(config(), first.db);
    second.feed.set(ETH, '970.00', '970.05');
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
    for (const price of ['1000.00', '1000.00', '1000.00', '975.00', '979.00']) {
      await rig.tick(ETH, price, d(price).plus('0.05').toFixed(2));
    }
    expect(rig.phase(ETH)).toBe('WORKING_BUY');

    const getOrder = rig.paper.getOrder.bind(rig.paper);
    vi.spyOn(rig.paper, 'getOrder').mockImplementation(async (id) => {
      const order = await getOrder(id);
      return order?.status === 'cancelled'
        ? { ...order, executedBaseAmount: '0.04', averageFillPrice: '979.00', feeAmount: '0' }
        : order;
    });

    await rig.tick(ETH, '980.00', '980.05', 41_000);
    expect(rig.phase(ETH)).toBe('HOLDING');
    expect(rig.manager.positionCount()).toBe(1);
    expect(rig.strategy.getPairStates()[ETH]?.positionBaseSize).toBe('0.04');
  });

  it('escalates to a market sell after repeated immediate post-only exit rejections', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    // Arm trailing take-profit at 1000.00
    await rig.tick(ETH, '1000.00', '1000.05');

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

    // 3 ticks of immediate post-only rejections should escalate on the 4th tick to market sell.
    await rig.tick(ETH, '997.00', '997.05');
    await rig.tick(ETH, '996.50', '996.55');
    await rig.tick(ETH, '996.00', '996.05');
    expect(marketSpy).toHaveBeenCalledTimes(0);

    await rig.tick(ETH, '995.50', '995.55');
    expect(marketSpy).toHaveBeenCalledTimes(1);
    expect(rig.phase(ETH)).toBe('WATCHING');
    expect(rig.db.listOrders()[0]).toMatchObject({
      side: 'sell',
      orderType: 'market',
      status: 'filled',
      reason: 'trailing_take_profit',
    });
  });

  it('routes orphaned unfinished strategy orders into working orders during crash recovery', async () => {
    const first = await createRig();
    for (const price of ['1000.00', '1000.00', '1000.00', '975.00', '979.00']) {
      await first.tick(ETH, price, d(price).plus('0.05').toFixed(2));
    }
    expect(first.phase(ETH)).toBe('WORKING_BUY');
    // Simulate crash where strategy_positions lost the row while orders_log kept the open strategy order.
    first.db.deletePosition('dry_run', ETH);

    const second = await createRig(config(), first.db);
    second.feed.set(ETH, '985.00', '985.05');
    await second.manager.recover();
    // Should be cancelled as a strategy working order (not left open).
    expect(await second.paper.getActiveOrders()).toEqual([]);
    expect(second.db.listOrders()[0]?.status).toBe('cancelled');
  });

  it('cancels a resting sell, then closes the whole position at market', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    const bought = rig.db.listOrders()[0]?.executedBaseAmount;
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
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
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
    rig.feed.set(ETH, '998.00', '998.05');
    await rig.paper.getTicker(ETH);
    const market = vi.spyOn(rig.paper, 'placeMarketOrder');
    const order = await rig.manager.closePosition(ETH, () => rig.paper.getTicker(ETH));
    expect(order).toMatchObject({ status: 'filled', reason: 'trailing_take_profit' });
    expect(market).not.toHaveBeenCalled();
    expect(rig.balance('ETH')).toBe('2');
  });

  it('refuses to close while the working order may still fill', async () => {
    const rig = await createRig();
    await enter(rig, ETH);
    await rig.tick(ETH, '1000.00', '1000.05');
    await rig.tick(ETH, '997.00', '997.05');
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
    for (const price of ['1000.00', '1000.00', '1000.00', '975.00', '979.00']) {
      await rig.tick(ETH, price, d(price).plus('0.05').toFixed(2));
    }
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

    const second = await createRig(config(), first.db);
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
