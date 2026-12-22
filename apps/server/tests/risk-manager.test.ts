import type { Balance, MarketOrderRequest } from '@spotdeck/shared';
import { describe, expect, it } from 'vitest';
import { RiskManager } from '../src/engine/risk-manager.js';
import { config, pairInfo, ticker } from './helpers/harness.js';

const btc = ticker('BTC/USD', '100', '100.2');
const balances: Balance[] = [
  { currency: 'USD', available: '10000', total: '10000' },
  { currency: 'EUR', available: '10000', total: '10000' },
  { currency: 'BTC', available: '0.25', total: '0.25' },
  { currency: 'ETH', available: '2', total: '2' },
];
const exit = { urgent: false, balancesFresh: true };

function order(partial: Partial<MarketOrderRequest> = {}): MarketOrderRequest {
  return {
    clientOrderId: '00000000-0000-4000-8000-000000000001',
    pair: { base: 'BTC', quote: 'USD' },
    side: 'buy',
    amountType: 'quote',
    amount: '50',
    triggerSource: 'manual_ui',
    ...partial,
  };
}

const strategySell = (amount: string) =>
  order({ side: 'sell', amountType: 'base', amount, triggerSource: 'strategy' });

describe('RiskManager', () => {
  it('approves a valid buy within limits', () => {
    const result = new RiskManager(config()).check(order(), btc, balances);
    expect(result.reasons).toEqual([]);
    expect(result.approved).toBe(true);
  });

  it.each([
    ['maxOrderQuoteSize', order({ amount: '500' }), btc],
    ['Spread', order(), ticker('BTC/USD', '100', '102')],
    ['Insufficient BTC', order({ side: 'sell', amountType: 'base', amount: '0.5' }), btc],
    ['does not match', order(), ticker('ETH/USD', '100', '100.2')],
  ])('rejects with "%s"', (reason, request, price) => {
    const result = new RiskManager(config()).check(request, price, balances);
    expect(result.approved).toBe(false);
    expect(result.reasons.join()).toContain(reason);
  });

  it('rejects a buy the quote balance cannot cover', () => {
    const poor: Balance[] = [{ currency: 'USD', available: '10', total: '10' }];
    expect(new RiskManager(config()).check(order(), btc, poor).reasons.join()).toContain(
      'Insufficient USD',
    );
  });

  it('scopes the entry cooldown to one pair and never applies it to sells', () => {
    const rm = new RiskManager(config({ cooldownSeconds: 60 }));
    rm.recordOrder('BTC/USD', 'buy', 'strategy', 1_000_000);
    const now = 1_001_000;
    expect(rm.check(order(), btc, balances, {}, now).reasons.join()).toContain('Cooldown');
    const eth = order({ pair: { base: 'ETH', quote: 'USD' } });
    expect(rm.check(eth, ticker('ETH/USD', '100', '100.2'), balances, {}, now).approved).toBe(true);
    expect(rm.check(strategySell('0.1'), btc, balances, { exit }, now).approved).toBe(true);
  });

  it('locks a duplicate sell for 3s unless the first one is confirmed closed', () => {
    const rm = new RiskManager(config());
    rm.recordOrder('BTC/USD', 'sell', 'strategy', 1_000_000);
    const check = (now: number) => rm.check(strategySell('0.1'), btc, balances, { exit }, now);
    expect(check(1_002_000).approved).toBe(false);
    expect(check(1_003_000).approved).toBe(true);
    rm.releaseSellLock('BTC/USD', 'strategy');
    expect(check(1_002_000).approved).toBe(true);
  });

  it('blocks a second position on the same base asset, unless disabled', () => {
    const request = order({ pair: { base: 'ETH', quote: 'EUR' }, triggerSource: 'strategy' });
    const price = ticker('ETH/EUR', '100', '100.2');
    const ctx = { exposedPairs: ['ETH/USD'] };
    expect(new RiskManager(config()).check(request, price, balances, ctx).approved).toBe(false);
    const relaxed = new RiskManager(config({ preventDuplicateBaseAsset: false }));
    expect(relaxed.check(request, price, balances, ctx).approved).toBe(true);
  });

  it('blocks entries at the position limit', () => {
    const rm = new RiskManager(config({ maxOpenPositions: 1 }));
    const result = rm.check(order({ triggerSource: 'strategy' }), btc, balances, {
      exposedPairs: ['SOL/USD'],
    });
    expect(result.reasons.join()).toContain('Max open positions');
  });

  it('stops buys, but not exits, after the daily loss in that quote currency', () => {
    const rm = new RiskManager(config({ maxDailyLossQuote: '50' }));
    const ctx = { realizedTodayByQuote: { USD: '-50', EUR: '0' } };
    expect(rm.check(order(), btc, balances, ctx).reasons.join()).toContain('Daily loss');
    expect(rm.check(strategySell('0.1'), btc, balances, { ...ctx, exit }).approved).toBe(true);
    const eur = order({ pair: { base: 'BTC', quote: 'EUR' } });
    expect(rm.check(eur, ticker('BTC/EUR', '100', '100.2'), balances, ctx).approved).toBe(true);
  });

  it('lets a profitable exit exceed maxOrderQuoteSize', () => {
    const rm = new RiskManager(config({ maxOrderQuoteSize: '10' }));
    expect(rm.check(strategySell('0.2'), btc, balances, { exit }).approved).toBe(true);
  });

  it('lets only urgent exits through a wide spread', () => {
    const rm = new RiskManager(config());
    const wide = ticker('BTC/USD', '100', '105');
    const check = (urgent: boolean) =>
      rm.check(strategySell('0.1'), wide, balances, { exit: { urgent, balancesFresh: true } });
    expect(check(true).approved).toBe(true);
    expect(check(false).approved).toBe(false);
  });

  it('clamps exits to the balance and truncates to the base step', () => {
    const rm = new RiskManager(config());
    const ctx = { exit, pairInfo: pairInfo('BTC/USD') };
    expect(rm.check(strategySell('0.3'), btc, balances, ctx).order.amount).toBe('0.25');
    expect(rm.check(strategySell('0.123456789'), btc, balances, ctx).order.amount).toBe(
      '0.1234567',
    );
  });

  it('flags a position as unsellable only when balances are fresh', () => {
    const rm = new RiskManager(config());
    const check = (balancesFresh: boolean) =>
      rm.check(strategySell('0.1'), btc, [], { exit: { urgent: true, balancesFresh } });
    expect(check(true).unsellable).toBe(true);
    expect(check(false).approved).toBe(true);
  });

  it('fails closed on zero, NaN, or inverted ticker books without marking unsellable', () => {
    const rm = new RiskManager(config());
    const zeroTicker = { ...btc, bid: '0', ask: '0', mid: '0', spreadPct: '0' };
    const nanTicker = { ...btc, bid: '100', ask: '101', mid: 'NaN', spreadPct: 'NaN' };
    const inverted = ticker('BTC/USD', '101', '100');

    for (const bad of [zeroTicker, nanTicker, inverted]) {
      const res = rm.check(strategySell('0.1'), bad, balances, { exit });
      expect(res.approved).toBe(false);
      expect(res.unsellable).toBe(false);
    }
    expect(rm.check(order(), inverted, balances).reasons.join()).toContain('Inverted book');
  });

  it('rejects stale or invalid ticker timestamps', () => {
    const rm = new RiskManager(config({ pollIntervalMs: 5000 }));
    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const stale = ticker('BTC/USD', '100', '100.2', '2026-06-01T11:59:00.000Z');
    const invalidTs = { ...btc, ts: 'not-a-date' };

    expect(rm.check(order(), stale, balances, {}, now).reasons.join()).toContain('Stale ticker');
    expect(rm.check(order(), invalidTs, balances, {}, now).reasons.join()).toContain(
      'Invalid ticker timestamp',
    );
  });

  it('prices market buys at ask, market sells at bid, and enforces maxBaseSize', () => {
    const rm = new RiskManager(config({ maxOrderQuoteSize: '100.1' }));
    const spreadBook = ticker('BTC/USD', '100', '100.2');
    // mid is 100.1 (would pass), but ask is 100.2 -> 1 BTC buy notional 100.2 > 100.1
    const baseBuy = order({ amountType: 'base', amount: '1' });
    expect(rm.check(baseBuy, spreadBook, balances).reasons.join()).toContain('maxOrderQuoteSize');

    // maxBaseSize enforcement
    const capped = { ...pairInfo('BTC/USD'), maxBaseSize: '0.1' };
    expect(
      rm.check(order({ amount: '50' }), spreadBook, balances, { pairInfo: capped }).reasons.join(),
    ).toContain('maxBaseSize');
  });
});
