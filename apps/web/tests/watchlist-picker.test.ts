import { describe, expect, it } from 'vitest';
import { type PairOption, filterPairs, parsePair } from '../src/components/WatchlistPicker';

const UNIVERSE: PairOption[] = ['ETH/USD', 'BTC/USD', 'LINK/USD'].map(parsePair);

describe('watchlist picker helpers', () => {
  it('parses base and quote, tolerating malformed pairs', () => {
    expect(parsePair('ETH/USD')).toEqual({ pair: 'ETH/USD', base: 'ETH', quote: 'USD' });
    expect(parsePair('NOPE')).toEqual({ pair: 'NOPE', base: 'NOPE', quote: '' });
  });

  it('filters by ticker, full pair, and loose spacing/casing', () => {
    for (const query of ['eth', 'eth usd', 'ETHUSD']) {
      expect(filterPairs(UNIVERSE, query).map((o) => o.pair)).toEqual(['ETH/USD']);
    }
    expect(filterPairs(UNIVERSE, 'zzz')).toEqual([]);
  });

  it('sorts alphabetically', () => {
    expect(filterPairs(UNIVERSE, '').map((o) => o.pair)).toEqual([
      'BTC/USD',
      'ETH/USD',
      'LINK/USD',
    ]);
  });
});
