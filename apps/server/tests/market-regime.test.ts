import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Candle, STRATEGY_PRESETS, marketRegimeSnapshotSchema } from '@spotdeck/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import {
  MarketRegimeService,
  REGIME_CACHE_TTL_MS,
  classifyMarketRegime,
} from '../src/engine/market-regime.service.js';
import { PaperExchangeProvider } from '../src/providers/paper/paper.provider.js';
import { RevolutXProvider } from '../src/providers/revolut-x/revolut-x.provider.js';
import { Decimal } from '../src/utils/decimal.js';

const BTC = { base: 'BTC', quote: 'USD' };
const ETH = { base: 'ETH', quote: 'USD' };
const BAR_MS = 15 * 60 * 1000;
const NOW = Date.parse('2026-12-22T12:00:00.000Z');

interface Wick {
  high?: string;
  low?: string;
}

/** 76 flat bars at 100, then 20 at `end`. The wick goes on the first bar after the move. */
function series(end: string, wick: Wick = {}): Candle[] {
  return Array.from({ length: 96 }, (_, i) => {
    const close = i < 76 ? '100' : end;
    const open = i <= 76 ? '100' : end;
    return {
      start: NOW - (96 - i) * BAR_MS,
      open,
      high: (i === 76 && wick.high) || Decimal.max(open, close).toFixed(),
      low: (i === 76 && wick.low) || Decimal.min(open, close).toFixed(),
      close,
    };
  });
}

describe('classifyMarketRegime', () => {
  // EMA spreads were computed separately from the closed form of a step series.
  it.each([
    {
      name: 'bullish at the high',
      candles: series('102'),
      expected: ['bullish', 'daily_trend_breakout', 'slow_40d'],
      metrics: ['2', '2', '0', '0.6215', '2'],
    },
    {
      name: 'bullish after a small pullback',
      candles: series('102', { high: '103' }),
      expected: ['bullish', 'daily_trend_breakout', 'standard_20d'],
      metrics: ['2', '3', '0.9709', '0.6215', '2'],
    },
    {
      name: 'deep flush',
      candles: series('96', { low: '95' }),
      expected: ['bearish_flush', 'daily_ma_trend', 'sma_50_filter'],
      metrics: ['-4', '5.2632', '4', '-1.285', '-4'],
    },
    {
      name: 'flush exactly at the 3.5% limit in a narrower range',
      candles: series('96.5'),
      expected: ['bearish_flush', 'daily_ma_trend', 'sma_50_filter'],
      metrics: ['-3.5', '3.6269', '3.5', '-1.1212', '-3.5'],
    },
    {
      name: 'low volatility',
      candles: series('100', { high: '100.5', low: '99.5' }),
      expected: ['low_vol', 'daily_ma_trend', 'ema_20_50'],
      metrics: ['0', '1.005', '0.4975', '0', '0'],
    },
    {
      name: 'choppy',
      candles: series('98'),
      expected: ['choppy', 'swing_pullback', 'deep_swing_4h'],
      metrics: ['-2', '2.0408', '2', '-0.6353', '-2'],
    },
    {
      name: 'choppy in a wide range',
      candles: series('102', { high: '104' }),
      expected: ['choppy', 'swing_pullback', 'deep_swing_4h'],
      metrics: ['2', '4', '1.9231', '0.6215', '2'],
    },
  ])('$name', ({ candles, expected, metrics }) => {
    const snapshot = classifyMarketRegime(BTC, candles, NOW);
    expect([snapshot.regime, snapshot.recommendedStrategy, snapshot.recommendedPreset]).toEqual(
      expected,
    );
    const [change, range, drawdown, ema, slope] = metrics;
    expect(snapshot.metrics).toEqual({
      change24hPct: change,
      range24hPct: range,
      drawdownFrom24hHighPct: drawdown,
      ema20VsEma50Pct: ema,
      slope6hPct: slope,
    });
    expect(snapshot).toMatchObject({
      pair: BTC,
      candleCount: 96,
      fetchedAt: '2026-12-22T12:00:00.000Z',
    });
    expect(marketRegimeSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    const preset = STRATEGY_PRESETS.find((p) => p.id === snapshot.recommendedPreset);
    expect(preset?.strategyId).toBe(snapshot.recommendedStrategy);
  });

  it('warns when a choppy market is drifting down', () => {
    expect(classifyMarketRegime(BTC, series('98'), NOW).summary).toContain('Caution');
    expect(classifyMarketRegime(BTC, series('102', { high: '104' }), NOW).summary).not.toContain(
      'Caution',
    );
  });

  it('refuses to judge short or stale history', () => {
    const candles = series('102');
    expect(classifyMarketRegime(BTC, candles.slice(-50), NOW).candleCount).toBe(50);
    expect(() => classifyMarketRegime(BTC, candles.slice(-49), NOW)).toThrow('Not enough');
    expect(() => classifyMarketRegime(BTC, [], NOW)).toThrow('Not enough');
    expect(() => classifyMarketRegime(BTC, candles, NOW + 60 * 60 * 1000)).toThrow('out of date');
  });
});

describe('MarketRegimeService', () => {
  function setup() {
    const clock = { now: NOW };
    const getPublicCandles = vi.fn(async () => series('102'));
    const service = new MarketRegimeService({ getPublicCandles }, () => clock.now);
    return { clock, getPublicCandles, service };
  }

  it('asks for 24h of 15m candles and caches each pair for 120s', async () => {
    const { clock, getPublicCandles, service } = setup();
    const first = await service.getSnapshot(BTC);
    expect(getPublicCandles).toHaveBeenCalledWith(BTC, 15, NOW - 24 * 60 * 60 * 1000, NOW);

    clock.now = NOW + REGIME_CACHE_TTL_MS - 1;
    expect(await service.getSnapshot(BTC)).toBe(first);
    expect(getPublicCandles).toHaveBeenCalledTimes(1);

    await service.getSnapshot(ETH);
    expect(getPublicCandles).toHaveBeenCalledTimes(2);

    clock.now = NOW + REGIME_CACHE_TTL_MS;
    expect((await service.getSnapshot(BTC)).fetchedAt).toBe('2026-12-22T12:02:00.000Z');
    expect(getPublicCandles).toHaveBeenCalledTimes(3);
  });

  it('shares one request between simultaneous callers', async () => {
    const { getPublicCandles, service } = setup();
    const [a, b] = await Promise.all([service.getSnapshot(BTC), service.getSnapshot(BTC)]);
    expect(a).toBe(b);
    expect(getPublicCandles).toHaveBeenCalledTimes(1);
  });

  it('reports failures as 503 without caching them', async () => {
    const { getPublicCandles, service } = setup();
    getPublicCandles.mockRejectedValueOnce(new Error('socket closed'));
    await expect(service.getSnapshot(BTC)).rejects.toMatchObject({
      statusCode: 503,
      message: 'Could not load candles for BTC/USD',
    });
    getPublicCandles.mockResolvedValueOnce([]);
    await expect(service.getSnapshot(BTC)).rejects.toMatchObject({ statusCode: 503 });
    expect((await service.getSnapshot(BTC)).regime).toBe('bullish');
  });
});

describe('Revolut X public candles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotdeck-candles-'));
  const keyPath = path.join(dir, 'test-key');
  const { privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  afterAll(() => fs.rmSync(dir, { recursive: true }));

  const row = { start: 2000, open: '1.50', high: '2', low: '1', close: '1.8', volume: '3' };

  async function load(replies: Response[], apiKey = '') {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const sleeps: number[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes('/public/candles/')) {
        return new Response('{}');
      }
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return replies.shift() ?? new Response('{}');
    }) as typeof fetch;
    const env = loadEnv({
      DRY_RUN: true,
      REVX_BASE_URL: 'https://revx.test',
      REVX_API_KEY: apiKey,
      REVX_PRIVATE_KEY_PATH: keyPath,
    });
    const revolut = new RevolutXProvider(env, fetchImpl, {
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });
    const provider = new PaperExchangeProvider(revolut);
    await provider.initialize();
    const candles = await provider.getPublicCandles(BTC, 15, 1000, 9000);
    return { candles, calls, sleeps };
  }

  it.each([
    ['without keys', ''],
    ['with keys', 'k'.repeat(64)],
  ])('sends no auth headers and retries a 429 %s', async (_name, apiKey) => {
    const limited = new Response('', { status: 429, headers: { 'retry-after': '1' } });
    const { candles, calls, sleeps } = await load(
      [limited, Response.json({ data: [row] })],
      apiKey,
    );
    expect(candles).toEqual([{ start: 2000, open: '1.5', high: '2', low: '1', close: '1.8' }]);
    expect(sleeps).toEqual([1000]);
    expect(calls).toHaveLength(2);
    for (const { url, headers } of calls) {
      expect(url).toBe(
        'https://revx.test/api/1.0/public/candles/BTC-USD?interval=15&since=1000&until=9000&region=EEA',
      );
      expect([...headers.keys()]).toEqual(['accept']);
    }
  });

  it('drops unusable rows, then sorts and removes duplicates', async () => {
    const data = [
      { ...row, start: 3000 },
      row,
      { ...row, close: '1.9' },
      { ...row, start: 4000, close: '0' },
      { ...row, start: 5000, open: 'abc' },
      { ...row, start: 6000, high: '0.5' },
      { start: 7000, open: '1' },
      null,
    ];
    const { candles } = await load([Response.json({ data })]);
    expect(candles.map((c) => [c.start, c.close])).toEqual([
      [2000, '1.9'],
      [3000, '1.8'],
    ]);
  });

  it.each([{}, { data: null }, { data: {} }, null, []])(
    'returns no candles for the reply %j',
    async (body) => {
      expect((await load([Response.json(body)])).candles).toEqual([]);
    },
  );
});
