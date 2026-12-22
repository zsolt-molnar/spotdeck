import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { buildServer } from '../src/api/server.js';
import { loadEnv } from '../src/config/env.js';
import { openDb } from '../src/db/sqlite.js';
import { BotEngine } from '../src/engine/bot-engine.js';
import { EventBus } from '../src/engine/event-bus.js';
import { PaperExchangeProvider } from '../src/providers/paper/paper.provider.js';
import { ThresholdDipStrategy } from '../src/strategies/threshold-dip.strategy.js';
import { FakeFeed } from './helpers/harness.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function setup(
  dryRun = true,
  envOverrides: { UI_AUTH_TOKEN?: string; ALLOWED_ORIGINS?: string } = {},
) {
  const env = loadEnv({
    DRY_RUN: dryRun,
    REVX_API_KEY: '',
    UI_AUTH_TOKEN: envOverrides.UI_AUTH_TOKEN ?? '',
    ALLOWED_ORIGINS: envOverrides.ALLOWED_ORIGINS ?? '',
  });
  const db = openDb(':memory:');
  // A stale saved mode must never win over the environment.
  db.setRuntimeSettings({ dryRun: !dryRun });
  const feed = new FakeFeed();
  for (const pair of ['BTC/USD', 'BTC/EUR', 'ETH/USD', 'ETH/EUR', 'SOL/USD']) {
    feed.set(pair, '1000', '1001');
  }
  const bus = new EventBus();
  const paper = new PaperExchangeProvider(feed, { store: db });
  const strategies = new Map([['threshold_dip', new ThresholdDipStrategy()]]);
  const engine = new BotEngine(paper, strategies, bus, db, env);
  await engine.initialize();
  const app = await buildServer(env, engine, bus, db);
  cleanups.push(async () => {
    await app.close();
    await engine.shutdown();
    db.close();
  });
  const post = (url: string, payload: object, headers?: Record<string, string>) =>
    app.inject({ method: 'POST', url, payload, headers });
  return { app, engine, db, bus, post };
}

const buyLimit = {
  pair: 'ETH/USD',
  side: 'buy',
  amountType: 'quote',
  amount: '50',
  limitPrice: '990',
};

describe('engine API', () => {
  it('always reports the mode from DRY_RUN and refuses to switch it', async () => {
    for (const dryRun of [true, false]) {
      const { engine, post } = await setup(dryRun);
      const state = engine.getState();
      expect(state.mode).toBe(dryRun ? 'dry_run' : 'live');
      expect(state.config.dryRun).toBe(dryRun);
      expect((await post('/api/config', { dryRun: !dryRun })).statusCode).toBe(409);
      expect(engine.getState().mode).toBe(state.mode);
    }
  });

  it('requires confirmation to start or trade in live mode', async () => {
    const { engine, post } = await setup(false);
    expect((await post('/api/engine/control', { action: 'start' })).statusCode).toBe(403);
    expect((await post('/api/orders/market', buyLimit)).statusCode).toBe(403);
    expect(engine.getState().engine).toBe('stopped');
  });

  it('places and cancels a manual limit order while stopped', async () => {
    const { app, post } = await setup();
    const placed = (await post('/api/orders/limit', buyLimit)).json();
    expect(placed).toMatchObject({ status: 'open', orderType: 'limit' });
    const url = `/api/orders/${placed.exchangeOrderId}`;
    const cancelled = await app.inject({ method: 'DELETE', url });
    expect(cancelled.json()).toMatchObject({ status: 'cancelled' });
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(404);
    const refused = await post('/api/orders/limit', { ...buyLimit, amount: '500' });
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error).toContain('maxOrderQuoteSize');
    const orders = (await app.inject({ method: 'GET', url: '/api/orders' })).json();
    expect(orders).toHaveLength(1);
  });

  it('returns 400 with the field name for invalid parameters', async () => {
    const { post } = await setup();
    const res = await post('/api/config', { strategyParams: { dipPct: '0.1' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('dipPct');
    for (const [key, payload] of [
      ['makerEntryTimeoutSec', { strategyParams: { makerEntryTimeoutSec: 9 } }],
      ['makerExitTimeoutSec', { strategyParams: { makerExitTimeoutSec: 9 } }],
      ['maxSpreadPct', { maxSpreadPct: '5.1' }],
    ] as const) {
      const refused = await post('/api/config', payload);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toContain(key);
    }
  });

  it('lists and accepts only USD pairs', async () => {
    const { app, post } = await setup();
    const { pairs } = (await app.inject({ method: 'GET', url: '/api/pairs' })).json();
    expect(pairs.map((p: { pair: string }) => p.pair)).toEqual(['BTC/USD', 'ETH/USD', 'SOL/USD']);
    for (const [url, payload] of [
      ['/api/config', { watchPairs: ['BTC/USD', 'BTC/EUR'] }],
      ['/api/config', { activePair: 'ETH/EUR' }],
      ['/api/orders/limit', { ...buyLimit, pair: 'ETH/EUR' }],
      ['/api/orders/limit', { ...buyLimit, pair: undefined, base: 'ETH', quote: 'EUR' }],
    ] as const) {
      expect((await post(url, payload)).statusCode).toBe(400);
    }
  });

  it('refuses a wallet reset while running', async () => {
    const { engine, post } = await setup();
    await engine.start();
    expect((await post('/api/balances/paper-reset', {})).statusCode).toBe(409);
    await engine.stop();
    expect((await post('/api/balances/paper-reset', {})).statusCode).toBe(200);
  });

  it('enforces SHA-256 timing-safe UI_AUTH_TOKEN and Origin allowlist on REST and WS', async () => {
    const { app } = await setup(true, {
      UI_AUTH_TOKEN: 'super-secret-token-value',
      ALLOWED_ORIGINS: 'https://deck.internal',
    });

    // Missing or mismatched-length token returns 401 (never RangeError)
    expect((await app.inject({ method: 'GET', url: '/api/state' })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/state',
          headers: { 'x-ui-token': 'short' },
        })
      ).statusCode,
    ).toBe(401);

    // Valid token + localhost/configured origin allowed; evil origin rejected with 403
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/state',
          headers: { 'x-ui-token': 'super-secret-token-value', origin: 'http://localhost:5173' },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/state',
          headers: { 'x-ui-token': 'super-secret-token-value', origin: 'https://deck.internal' },
        })
      ).statusCode,
    ).toBe(200);
    const evil = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { 'x-ui-token': 'super-secret-token-value', origin: 'https://evil.example' },
    });
    expect(evil.statusCode).toBe(403);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();

    // Real WebSocket handshake check: bad origin rejected, valid origin+token receives STATE_CHANGE
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const wsBase = address.replace(/^http/, 'ws');

    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/ws`, {
          headers: { origin: 'https://evil.example', 'x-ui-token': 'super-secret-token-value' },
        });
        ws.once('open', () => reject(new Error('should not open')));
        ws.once('error', () => resolve());
        ws.once('unexpected-response', () => resolve());
      }),
    ).resolves.toBeUndefined();

    const firstMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws`, {
        headers: { origin: 'http://127.0.0.1:5173', 'x-ui-token': 'super-secret-token-value' },
      });
      ws.once('message', (data) => {
        ws.close();
        resolve(String(data));
      });
      ws.once('error', reject);
    });
    expect(JSON.parse(firstMsg)).toMatchObject({ type: 'STATE_CHANGE' });
  });

  it('rejects malformed query params on /api/ticker, /api/orders, and /api/ticks', async () => {
    const { app } = await setup();
    expect(
      (await app.inject({ method: 'GET', url: '/api/ticker?pair=../../etc' })).statusCode,
    ).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/orders?limit=abc' })).statusCode).toBe(
      400,
    );
    expect((await app.inject({ method: 'GET', url: '/api/ticks?limit=-1' })).statusCode).toBe(400);
  });

  it('returns the latest N ticks in strictly ascending timestamp order and prunes expired rows', async () => {
    const { db, app } = await setup();
    const times = [
      '2026-01-01T00:00:01.000Z',
      '2026-01-01T00:00:05.000Z',
      '2026-01-01T00:00:03.000Z',
      '2026-01-01T00:00:02.000Z',
      '2026-01-01T00:00:04.000Z',
    ];
    for (const ts of times) {
      db.insertTick({ pair: 'BTC/USD', bid: '100', ask: '101', mid: '100.5', spreadPct: '1', ts });
    }
    const res = await app.inject({ method: 'GET', url: '/api/ticks?pair=BTC/USD&limit=3' });
    expect(res.statusCode).toBe(200);
    expect((res.json() as Array<{ ts: string }>).map((t) => t.ts)).toEqual([
      '2026-01-01T00:00:03.000Z',
      '2026-01-01T00:00:04.000Z',
      '2026-01-01T00:00:05.000Z',
    ]);

    const pruned = db.pruneOldData(1, Date.parse('2026-01-05T00:00:00.000Z'));
    expect(pruned.ticksDeleted).toBe(5);
    expect(db.listTicks('BTC/USD', 10)).toEqual([]);
  });
});

describe('database migration', () => {
  it('adds the new order columns to an existing database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotdeck-db-'));
    const file = path.join(dir, 'old.sqlite');
    const old = new Database(file);
    old.exec(`
      CREATE TABLE orders_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, exchange_order_id TEXT NOT NULL,
        client_order_id TEXT NOT NULL, provider TEXT NOT NULL, pair TEXT NOT NULL,
        side TEXT NOT NULL, mode TEXT NOT NULL, status TEXT NOT NULL,
        requested_amount TEXT NOT NULL, amount_type TEXT NOT NULL, executed_base_amount TEXT,
        average_fill_price TEXT, trigger_source TEXT, created_at TEXT NOT NULL
      );
      INSERT INTO orders_log VALUES
        (1, 'e', 'c', 'paper', 'ETH/USD', 'buy', 'dry_run', 'filled', '100', 'quote', '0.1',
         '1000', 'strategy', '2026-01-01T00:00:00.000Z');
    `);
    old.close();
    openDb(file).close();
    const db = openDb(file);
    expect(db.listOrders()).toMatchObject([{ clientOrderId: 'c', orderType: 'market' }]);
    db.close();
    fs.rmSync(dir, { recursive: true });
  });
});
