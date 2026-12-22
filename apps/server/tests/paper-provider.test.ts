import { randomUUID } from 'node:crypto';
import type { LimitOrderRequest } from '@spotdeck/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { PaperExchangeProvider } from '../src/providers/paper/paper.provider.js';
import { FakeFeed } from './helpers/harness.js';

const pair = { base: 'ETH', quote: 'USD' };

function limit(partial: Partial<LimitOrderRequest> = {}): LimitOrderRequest {
  return {
    clientOrderId: randomUUID(),
    pair,
    side: 'buy',
    amountType: 'quote',
    amount: '100',
    limitPrice: '1000',
    postOnly: true,
    triggerSource: 'manual_ui',
    ...partial,
  };
}

describe('PaperExchangeProvider', () => {
  let feed: FakeFeed;
  let paper: PaperExchangeProvider;
  const balance = (currency: string) =>
    paper.getBalancesSync().find((b) => b.currency === currency);

  beforeEach(() => {
    feed = new FakeFeed();
    feed.set('ETH/USD', '1000', '1001');
    paper = new PaperExchangeProvider(feed);
  });

  it('fills market orders across the spread with a 0.09% fee', async () => {
    const market = { clientOrderId: randomUUID(), pair, triggerSource: 'manual_ui' as const };
    const buy = await paper.placeMarketOrder({
      ...market,
      side: 'buy',
      amountType: 'quote',
      amount: '100',
    });
    expect(buy).toMatchObject({ averageFillPrice: '1001', isMaker: false, status: 'filled' });
    expect(Number(buy.feeAmount)).toBeCloseTo(0.09, 4);
    expect(Number(balance('USD')?.total)).toBeCloseTo(9900, 2);

    const sell = await paper.placeMarketOrder({
      ...market,
      side: 'sell',
      amountType: 'base',
      amount: '1',
    });
    expect(sell).toMatchObject({ averageFillPrice: '1000', feeAmount: '0.9' });
  });

  it('rejects post-only orders that cross the book', async () => {
    expect((await paper.placeLimitOrder(limit({ limitPrice: '1001' }))).status).toBe('rejected');
    const sell = limit({ side: 'sell', amountType: 'base', amount: '1', limitPrice: '1000' });
    expect((await paper.placeLimitOrder(sell)).status).toBe('rejected');
    expect(balance('USD')?.available).toBe('10000');
  });

  it('reserves funds, then fills at the limit price for free', async () => {
    const placed = await paper.placeLimitOrder(limit());
    expect(placed.status).toBe('open');
    expect(balance('USD')).toMatchObject({ available: '9900', total: '10000', reserved: '100' });

    feed.set('ETH/USD', '999.5', '1000.5');
    expect((await paper.getOrder(placed.exchangeOrderId))?.status).toBe('open');
    feed.set('ETH/USD', '999', '1000');
    expect(await paper.getOrder(placed.exchangeOrderId)).toMatchObject({
      status: 'filled',
      averageFillPrice: '1000',
      executedBaseAmount: '0.1',
      feeAmount: '0',
      isMaker: true,
    });
    expect(balance('USD')).toMatchObject({ available: '9900', total: '9900' });
    expect(balance('ETH')).toMatchObject({ available: '2.1', total: '2.1' });
  });

  it('releases reserved base on cancel, and only once', async () => {
    const placed = await paper.placeLimitOrder(
      limit({ side: 'sell', amountType: 'base', amount: '1', limitPrice: '1100' }),
    );
    expect(balance('ETH')).toMatchObject({ available: '1', total: '2' });
    expect(await paper.cancelOrder(placed.exchangeOrderId)).toBe(true);
    expect(await paper.cancelOrder(placed.exchangeOrderId)).toBe(false);
    expect(balance('ETH')).toMatchObject({ available: '2', total: '2' });
    expect(await paper.getActiveOrders()).toEqual([]);
  });

  it('rounds limit prices to priceTick and caps taker fees to 8 decimals', async () => {
    const buyLimit = await paper.placeLimitOrder(limit({ limitPrice: '999.999' }));
    expect(buyLimit.limitPrice).toBe('999.99');
    const sellLimit = await paper.placeLimitOrder(
      limit({ side: 'sell', amountType: 'base', amount: '0.1', limitPrice: '1002.001' }),
    );
    expect(sellLimit.limitPrice).toBe('1002.01');

    const buy = await paper.placeMarketOrder({
      clientOrderId: randomUUID(),
      pair,
      side: 'buy',
      amountType: 'quote',
      amount: '99.91',
      triggerSource: 'manual_ui',
    });
    const frac = (buy.feeAmount ?? '').split('.')[1] ?? '';
    expect(frac.length).toBeLessThanOrEqual(8);
  });

  it('drops the old EUR balance from a saved wallet unless an open order reserves it', async () => {
    const eur = { currency: 'EUR', available: '9900', total: '10000' };
    const usd = { currency: 'USD', available: '7', total: '7' };
    const restore = async (orders: object[]) => {
      const saved = JSON.stringify({ balances: [usd, eur], orders });
      const store = { getPaperState: () => saved, setPaperState: () => {} };
      const restored = new PaperExchangeProvider(feed, { store });
      await restored.initialize();
      return restored.getBalancesSync().map((b) => b.currency);
    };
    expect(await restore([])).toEqual(['USD']);
    const open = { exchangeOrderId: 'x', pair: 'ETH/EUR', status: 'open' };
    expect(await restore([open])).toEqual(['USD', 'EUR']);
  });
});
